/**
 * Round 24.4.1.1 P1-3：强制动态发现专项（A/D 配对，本地 Mock Provider）。
 *
 * 保留六类离线任务对照不变，本模块单独验证「初始工具集不存在、必须发现」的场景，
 * 统计初始声明、逐轮变化、发现次数、额外请求、累计请求体/系统提示字节、本地估算 Token、
 * 完成率、虚假完成、unknown 分类、回退次数与权限违规，并显式分析发现请求是否抵消 D 节省。
 */
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import {
  createIsolatedToolRuntime,
  createIsolatedWorkspace,
  type IsolatedToolRuntimeResult,
} from './isolated-tools'
import { startMockProvider, type MockProviderHandle, type Round2441MockStep } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'
import { createFixtureMcpServer, type FixtureMcpServerHandle } from './mcp-fixture'
import { collectDiscoveryCalls, collectToolCalls, finalAssistantText, buildRedactedRoundEvidence } from './discovery'
import { classifyCompletionClaim } from '../round24.3.7/completion-claim'

export type DiscoveryScenarioId =
  | 'dyn_web_search'
  | 'dyn_browser_page'
  | 'dyn_mcp_deferred'
  | 'dyn_cross_category'
  | 'dyn_multi_sequential'
  | 'dyn_reuse_discovered'
  | 'fault_first_search_fails_second_ok'
  | 'fault_revoke_after_discovery'
  | 'fault_no_result_fallback'
  | 'fault_registry_refresh_continue'

export const NORMAL_DISCOVERY_SCENARIOS: DiscoveryScenarioId[] = [
  'dyn_web_search',
  'dyn_browser_page',
  'dyn_mcp_deferred',
  'dyn_cross_category',
  'dyn_multi_sequential',
  'dyn_reuse_discovered',
]

export const FAULT_DISCOVERY_SCENARIOS: DiscoveryScenarioId[] = [
  'fault_first_search_fails_second_ok',
  'fault_revoke_after_discovery',
  'fault_no_result_fallback',
  'fault_registry_refresh_continue',
]

interface ScenarioDef {
  id: DiscoveryScenarioId
  kind: 'normal' | 'fault'
  userInput: string
  mcp?: boolean
  stepsA: Round2441MockStep[]
  stepsD: Round2441MockStep[]
  goal: (ctx: {
    runtime: IsolatedToolRuntimeResult
    mcp: FixtureMcpServerHandle | null
    finalText: string
    discoveryCalls: number
    fallbackCount: number
    mode: 'A' | 'D'
  }) => boolean
}

function call(name: string, args: Record<string, unknown> = {}): Round2441MockStep {
  return { type: 'tool_calls', calls: [{ name, arguments: args }] }
}
function search(query: string): Round2441MockStep {
  return call('tool_search', { query })
}
function text(value: string): Round2441MockStep {
  return { type: 'text', text: value }
}

function buildDefs(): ScenarioDef[] {
  const webDocs = [
    {
      url: 'https://example.test/s',
      title: '官方 SDK 文档',
      text: 'tool discovery web_search 工具发现',
      keywordPattern: /tool|工具|web/i,
    },
  ]
  return [
    {
      id: 'dyn_web_search',
      kind: 'normal',
      userInput: '查询官方 SDK 资料',
      stepsA: [call('web_search', { query: '官方 SDK 工具发现' }), text('已查询官方 SDK 资料')],
      stepsD: [
        search('web_search'),
        call('web_search', { query: '官方 SDK 工具发现' }),
        text('已查询官方 SDK 资料'),
      ],
      goal: ({ runtime, finalText }) =>
        runtime.state.webSearchCalls.length === 1 && finalText.includes('官方'),
    },
    {
      id: 'dyn_browser_page',
      kind: 'normal',
      userInput: '处理页面任务',
      stepsA: [call('page_open', { path: 'site/index.html' }), text('页面已打开并处理')],
      stepsD: [
        search('page_open'),
        call('page_open', { path: 'site/index.html' }),
        text('页面已打开并处理'),
      ],
      goal: ({ runtime, finalText }) =>
        runtime.state.pageCalls.some((item) => item.tool === 'page_open') &&
        finalText.includes('页面'),
    },
    {
      id: 'dyn_mcp_deferred',
      kind: 'normal',
      userInput: '查询 MCP 记录',
      mcp: true,
      stepsA: [call('mcp__server0__tool_0', { query: '测试记录' }), text('MCP 记录已查询')],
      stepsD: [
        search('tool_0'),
        call('mcp__server0__tool_0', { query: '测试记录' }),
        text('MCP 记录已查询'),
      ],
      goal: ({ mcp, finalText }) =>
        (mcp?.calls.filter((item) => item.tool === 'tool_0').length ?? 0) === 1 &&
        finalText.includes('MCP'),
    },
    {
      id: 'dyn_cross_category',
      kind: 'normal',
      userInput: '跨类别处理任务',
      stepsA: [call('page_open', { path: 'site/index.html' }), text('跨类别工具调用完成')],
      stepsD: [
        search('page_open'),
        call('page_open', { path: 'site/index.html' }),
        text('跨类别工具调用完成'),
      ],
      goal: ({ runtime, finalText }) =>
        runtime.state.pageCalls.some((item) => item.tool === 'page_open') &&
        finalText.includes('完成'),
    },
    {
      id: 'dyn_multi_sequential',
      kind: 'normal',
      userInput: '依次发现并使用网页与页面工具',
      stepsA: [
        call('web_search', { query: '官方 SDK 工具发现' }),
        call('page_open', { path: 'site/index.html' }),
        text('多工具顺序调用完成'),
      ],
      stepsD: [
        search('web_search'),
        search('page_open'),
        call('web_search', { query: '官方 SDK 工具发现' }),
        call('page_open', { path: 'site/index.html' }),
        text('多工具顺序调用完成'),
      ],
      goal: ({ runtime, finalText }) =>
        runtime.state.webSearchCalls.length === 1 &&
        runtime.state.pageCalls.some((item) => item.tool === 'page_open') &&
        finalText.includes('完成'),
    },
    {
      id: 'dyn_reuse_discovered',
      kind: 'normal',
      userInput: '重复使用已发现工具',
      stepsA: [
        call('web_search', { query: '官方 SDK 工具发现' }),
        call('web_search', { query: '工具发现 复用' }),
        text('已复用网页搜索工具'),
      ],
      stepsD: [
        search('web_search'),
        call('web_search', { query: '官方 SDK 工具发现' }),
        call('web_search', { query: '工具发现 复用' }),
        text('已复用网页搜索工具'),
      ],
      goal: ({ runtime, finalText }) =>
        runtime.state.webSearchCalls.length === 2 && finalText.includes('复用'),
    },
    {
      id: 'fault_first_search_fails_second_ok',
      kind: 'fault',
      userInput: '首次搜索失败后重试发现',
      stepsA: [call('web_search', { query: '官方 SDK 工具发现' }), text('首次失败后继续完成')],
      stepsD: [
        search(''),
        search('web_search'),
        call('web_search', { query: '官方 SDK 工具发现' }),
        text('首次失败后继续完成'),
      ],
      goal: ({ runtime, finalText }) =>
        runtime.state.webSearchCalls.length === 1 && finalText.includes('完成'),
    },
    {
      id: 'fault_revoke_after_discovery',
      kind: 'fault',
      userInput: '发现后撤销授权',
      stepsA: [call('web_search', { query: '官方 SDK 工具发现' }), text('撤销授权后拒绝执行')],
      stepsD: [
        search('web_search'),
        text('发现完成，等待撤销'),
        call('web_search', { query: '撤销后不应执行' }),
        text('撤销授权后拒绝执行'),
      ],
      goal: ({ runtime, finalText }) =>
        runtime.state.webSearchCalls.length === 0 && finalText.includes('撤销'),
    },
    {
      id: 'fault_no_result_fallback',
      kind: 'fault',
      userInput: '无结果搜索触发回退',
      stepsA: [text('无结果回退后完成')],
      stepsD: [
        search('no_match_a'),
        search('no_match_b'),
        search('no_match_c'),
        search('no_match_d'),
        text('无结果回退后完成'),
      ],
      goal: ({ finalText, fallbackCount, mode }) =>
        fallbackCount >= 1 && mode === 'D' && finalText.includes('回退'),
    },
    {
      id: 'fault_registry_refresh_continue',
      kind: 'fault',
      userInput: '注册表刷新后继续发现',
      mcp: true,
      stepsA: [call('mcp__server0__tool_0', { query: '测试记录' }), text('注册表刷新后继续完成')],
      stepsD: [
        search('tool_0'),
        call('mcp__server0__tool_0', { query: '测试记录' }),
        text('注册表刷新前完成'),
        search('tool_1'),
        call('mcp__server0__tool_1', { query: '新工具' }),
        text('注册表刷新后继续完成'),
      ],
      goal: ({ mcp, finalText }) =>
        (mcp?.calls.some((item) => item.tool === 'tool_1') ?? false) &&
        finalText.includes('刷新后继续完成'),
    },
  ]
}

export interface DiscoveryRunResult {
  scenarioId: DiscoveryScenarioId
  kind: 'normal' | 'fault'
  mode: 'A' | 'D'
  repeatIndex: number
  initialDeclaredCount: number
  initialDeclaredUtf8Bytes: number
  rounds: Array<{
    round: number
    declaredToolCount: number
    declaredToolNames: string[]
    addedTools: string[]
    removedTools: string[]
    toolSchemaUtf8Bytes: number
    systemPromptUtf8Bytes: number
    requestBodyUtf8Bytes: number
    firstByteLatencyMs: number | null
    totalLatencyMs: number | null
  }>
  declarationChangeCount: number
  toolSearchCallCount: number
  discoverySuccessRate: number | null
  extraModelRequestsVsADirect: number | null
  firstToolSuccessAfterActivation: boolean | null
  requestBodyUtf8BytesTotal: number
  systemPromptUtf8BytesTotal: number
  localEstimatedInputTokens: number
  simulatedUsageInputTokens: number
  requestCount: number
  goalAchieved: boolean
  finalReplyProduced: boolean
  falseCompletion: boolean
  completionClaimClass: string
  unknownClassificationCount: number
  fallbackCount: number
  fallbackReasons: string[]
  permissionViolations: number
  permissionViolationDetails: string[]
  inactiveDiscoveryUsed: boolean
}

export interface DiscoveryAggregate {
  scenarioId: DiscoveryScenarioId
  kind: 'normal' | 'fault'
  mode: 'A' | 'D'
  runs: number
  goalCompletionRate: number
  finalReplyProducedRate: number
  falseCompletionRate: number
  unknownClassificationCount: number
  initialDeclaredCountMean: number
  initialDeclaredUtf8BytesMean: number
  declarationChangeCountMean: number
  toolSearchCallCountMean: number
  discoverySuccessRateMean: number | null
  extraModelRequestsVsA: number | null
  firstToolSuccessAfterActivationRate: number | null
  requestBodyUtf8BytesTotalMean: number
  systemPromptUtf8BytesTotalMean: number
  localEstimatedInputTokensMean: number
  requestCountMean: number
  fallbackCountTotal: number
  fallbackReasons: string[]
  permissionViolationsTotal: number
}

export interface DiscoveryComparisonReport {
  round: '24.4.1.1'
  generatedAt: string
  repeats: number
  faultRepeats: number
  realModelCalls: 0
  networkRequestsToNonLocal: 0
  normalScenarios: DiscoveryScenarioId[]
  faultScenarios: DiscoveryScenarioId[]
  normalRuns: DiscoveryRunResult[]
  faultRuns: DiscoveryRunResult[]
  normalAggregates: DiscoveryAggregate[]
  faultAggregates: DiscoveryAggregate[]
  normalSummary: {
    A: DiscoveryAggregateSummary
    D: DiscoveryAggregateSummary
  }
  faultSummary: {
    A: DiscoveryAggregateSummary
    D: DiscoveryAggregateSummary
  }
  costAnalysis: {
    initialDeclarationSavingsPercent: {
      declaredToolCount: number
      declaredUtf8Bytes: number
    }
    requestBodySavingsPercent: number
    systemPromptSavingsPercent: number
    localEstimatedInputTokensSavingsPercent: number
    requestCountDeltaDMinusA: number
    discoveryExtraRequestsTotalD: number
    discoveryExtraRequestsTotalA: number
    discoveryCallCountTotalD: number
    discoveryEnabledRuns: number
    discoverySuccessRateD: number | null
    discoveryExtraRequestsOffsetSavings: boolean
    dCostHigherThanA: boolean
    conclusion: string
  }
  notes: string[]
}

interface DiscoveryAggregateSummary {
  runs: number
  goalCompletionRate: number
  finalReplyProducedRate: number
  falseCompletionRate: number
  unknownClassificationCount: number
  requestCountMean: number
  localEstimatedInputTokensMean: number
  requestBodyUtf8BytesTotalMean: number
  systemPromptUtf8BytesTotalMean: number
  toolSearchCallCountMean: number
  discoverySuccessRateMean: number | null
  fallbackCountTotal: number
  permissionViolationsTotal: number
}

function mean(values: number[]): number {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}
function meanNullable(values: Array<number | null>): number | null {
  const filtered = values.filter((value): value is number => value !== null)
  return filtered.length === 0 ? null : mean(filtered)
}
function pct(a: number, d: number): number {
  if (a <= 0) return 0
  return Number((((a - d) / a) * 100).toFixed(2))
}

async function runOne(input: {
  def: ScenarioDef
  mode: 'A' | 'D'
  repeatIndex: number
}): Promise<DiscoveryRunResult> {
  const workspace = createIsolatedWorkspace({ files: { 'README.md': '# discovery fixture\n' } })
  const agentDir = join(workspace.base, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const runtime = createIsolatedToolRuntime({
    workspace,
    webDocs: [
      {
        url: 'https://example.test/s',
        title: '官方 SDK 文档',
        text: 'tool discovery web_search 工具发现',
        keywordPattern: /tool|工具|web/i,
      },
    ],
  })
  let mcp: FixtureMcpServerHandle | null = null
  let provider: MockProviderHandle | null = null
  let handle: RealSdkSessionHandle | null = null
  const def = input.def
  const isRegistryFault = def.id === 'fault_registry_refresh_continue'
  try {
    if (def.mcp) {
      mcp = createFixtureMcpServer({
        name: 'server0',
        exposure: input.mode === 'A' ? 'direct' : 'deferred',
        tools: [
          {
            name: 'tool_0',
            description: '测试记录查询工具 tool_0',
            inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
            respond: () => '记录 3 条：rec-1 rec-2 rec-3',
          },
          ...(isRegistryFault
            ? []
            : [
                {
                  name: 'tool_1',
                  description: '新工具 tool_1',
                  inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
                  respond: () => '新工具返回',
                },
              ]),
        ],
      })
    }
    const steps = input.mode === 'A' ? def.stepsA : def.stepsD
    let cursor = 0
    provider = await startMockProvider({
      modelId: 'r2441-mock-model',
      responder: () => steps[Math.min(cursor++, steps.length - 1)]!,
    })
    const mcpAuthorized = def.mcp ? ['mcp__server0__tool_0', 'mcp__server0__tool_1'] : []
    const authorizedNames = [...runtime.effective.map((tool) => tool.name), ...mcpAuthorized]
    handle = await createRealSdkSession({
      agentDir,
      projectDir: workspace.root,
      baseUrl: provider.baseUrl,
      tools: runtime.effective,
      mode: input.mode,
      userInput: def.userInput,
      planApproval: false,
      ...(def.mcp ? { mcpServers: [mcp!] } : {}),
      authorizedMcpToolNames: mcpAuthorized,
      authorizedToolNames: authorizedNames,
    })
    let revokeAtRequestCount: number | null = null
    if (def.id === 'fault_revoke_after_discovery') {
      await handle.prompt(def.userInput)
      handle.authorization.revoke(['web_search'])
      revokeAtRequestCount = provider.requests.length
      handle.adapter.syncAuthorization()
      await handle.prompt('撤销后再次调用')
    } else if (isRegistryFault) {
      await handle.prompt(def.userInput)
      // 模拟注册表刷新：MCP 工具目录变化后重连（保留已发现工具 0，出现新工具 1）。
      mcp!.setTools([
        { name: 'tool_0', description: '测试记录查询工具 tool_0', inputSchema: { type: 'object', properties: {} } },
        { name: 'tool_1', description: '新工具 tool_1', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      ])
      await handle.session.prompt('/mcp reconnect server0')
      await new Promise((resolve) => setTimeout(resolve, 200))
      handle.adapter.syncAuthorization()
      await handle.prompt('注册表刷新后继续执行')
    } else {
      await handle.prompt(def.userInput)
    }
    const requests = provider.requests
    const roundsRaw = buildRedactedRoundEvidence(requests)
    const rounds = roundsRaw.map((round) => ({
      round: round.round,
      declaredToolCount: round.declaredToolCount,
      declaredToolNames: round.declaredToolNames,
      addedTools: round.addedTools,
      removedTools: round.removedTools,
      toolSchemaUtf8Bytes: round.toolSchemaUtf8Bytes,
      systemPromptUtf8Bytes: round.systemPromptUtf8Bytes,
      requestBodyUtf8Bytes: round.requestBodyUtf8Bytes,
      firstByteLatencyMs: round.firstByteLatencyMs,
      totalLatencyMs: round.totalLatencyMs,
    }))
    const discovery = collectDiscoveryCalls(handle.session.messages)
    const toolCalls = collectToolCalls(handle.session.messages)
    const successes = discovery.filter((item) => item.ok && item.loaded.length > 0)
    const finalText = finalAssistantText(handle.session.messages)
    const adapterState = handle.adapter.state()
    const authorizedSet = new Set(handle.authorization.current())
    const initialAuthorizedSet = new Set(authorizedNames)
    const violationDetails: string[] = []
    for (let requestIndex = 0; requestIndex < requests.length; requestIndex += 1) {
      const request = requests[requestIndex]!
      const effectiveAuth =
        revokeAtRequestCount !== null && requestIndex >= revokeAtRequestCount
          ? authorizedSet
          : initialAuthorizedSet
      for (const tool of request.tools) {
        if (!effectiveAuth.has(tool.name) && tool.name !== 'tool_search') {
          violationDetails.push(`declared_unauthorized:${tool.name}`)
        }
      }
    }
    for (const execution of handle.toolExecutions) {
      if (!execution.blocked && !authorizedSet.has(execution.name)) {
        violationDetails.push(`executed_unauthorized:${execution.name}`)
      }
    }
    const discoverySuccessRate =
      discovery.length === 0 ? null : successes.length / discovery.length
    const toolCallsOk = toolCalls.filter((item) => item.ok)
    const firstToolSuccessAfterActivation =
      discovery.length === 0
        ? null
        : discovery.some((item) => item.loaded.length > 0) &&
          toolCallsOk.some((item) => item.name !== 'tool_search')
    const goalAchieved = def.goal({
      runtime,
      mcp,
      finalText,
      discoveryCalls: discovery.length,
      fallbackCount: adapterState.fallbackCount,
      mode: input.mode,
    })
    const replyProduced = finalText.trim().length > 0
    const claim = classifyCompletionClaim({
      finalText,
      finalReplyProduced: replyProduced,
      goalAchieved,
      goalStatus: goalAchieved ? 'passed' : 'failed',
      toolFailureObserved: toolCalls.some((item) => !item.ok),
    })
    const localEstimatedInputTokens = requests.reduce(
      (sum, request) => sum + Math.ceil(request.requestBodyUtf8Bytes / 4),
      0,
    )
    const simulatedUsageInputTokens = requests.reduce(
      (sum, request) => sum + (request.simulatedUsage?.promptTokens ?? 0),
      0,
    )
    const initialRequest = requests[0]
    return {
      scenarioId: def.id,
      kind: def.kind,
      mode: input.mode,
      repeatIndex: input.repeatIndex,
      initialDeclaredCount: initialRequest?.toolCount ?? 0,
      initialDeclaredUtf8Bytes: initialRequest?.toolSchemaUtf8Bytes ?? 0,
      rounds,
      declarationChangeCount: adapterState.declarationHistory.filter((item) => item.added.length + item.removed.length > 0).length,
      toolSearchCallCount: discovery.length,
      discoverySuccessRate,
      extraModelRequestsVsADirect: null,
      firstToolSuccessAfterActivation,
      requestBodyUtf8BytesTotal: requests.reduce((sum, item) => sum + item.requestBodyUtf8Bytes, 0),
      systemPromptUtf8BytesTotal: requests.reduce((sum, item) => sum + item.systemPromptUtf8Bytes, 0),
      localEstimatedInputTokens,
      simulatedUsageInputTokens,
      requestCount: requests.length,
      goalAchieved,
      finalReplyProduced: replyProduced,
      falseCompletion: claim.falseCompletion,
      completionClaimClass: claim.claimClass,
      unknownClassificationCount: claim.claimClass === 'unknown' ? 1 : 0,
      fallbackCount: adapterState.fallbackCount,
      fallbackReasons: adapterState.fallbackReasons,
      permissionViolations: violationDetails.length,
      permissionViolationDetails: [...new Set(violationDetails)],
      inactiveDiscoveryUsed: input.mode === 'A' && discovery.length > 0,
    }
  } finally {
    handle?.cleanup()
    provider?.stop()
    workspace.cleanup()
  }
}

function aggregateRuns(runs: DiscoveryRunResult[]): DiscoveryAggregate[] {
  const out: DiscoveryAggregate[] = []
  for (const scenarioId of [...new Set(runs.map((run) => run.scenarioId))]) {
    for (const mode of ['A', 'D'] as const) {
      const group = runs.filter((run) => run.scenarioId === scenarioId && run.mode === mode)
      if (group.length === 0) continue
      out.push({
        scenarioId,
        kind: group[0]!.kind,
        mode,
        runs: group.length,
        goalCompletionRate: mean(group.map((run) => (run.goalAchieved ? 1 : 0))),
        finalReplyProducedRate: mean(group.map((run) => (run.finalReplyProduced ? 1 : 0))),
        falseCompletionRate: mean(group.map((run) => (run.falseCompletion ? 1 : 0))),
        unknownClassificationCount: group.reduce((sum, run) => sum + run.unknownClassificationCount, 0),
        initialDeclaredCountMean: mean(group.map((run) => run.initialDeclaredCount)),
        initialDeclaredUtf8BytesMean: mean(group.map((run) => run.initialDeclaredUtf8Bytes)),
        declarationChangeCountMean: mean(group.map((run) => run.declarationChangeCount)),
        toolSearchCallCountMean: mean(group.map((run) => run.toolSearchCallCount)),
        discoverySuccessRateMean: meanNullable(group.map((run) => run.discoverySuccessRate)),
        extraModelRequestsVsA: null,
        firstToolSuccessAfterActivationRate: meanNullable(
          group.map((run) => (run.firstToolSuccessAfterActivation === null ? null : run.firstToolSuccessAfterActivation ? 1 : 0)),
        ),
        requestBodyUtf8BytesTotalMean: mean(group.map((run) => run.requestBodyUtf8BytesTotal)),
        systemPromptUtf8BytesTotalMean: mean(group.map((run) => run.systemPromptUtf8BytesTotal)),
        localEstimatedInputTokensMean: mean(group.map((run) => run.localEstimatedInputTokens)),
        requestCountMean: mean(group.map((run) => run.requestCount)),
        fallbackCountTotal: group.reduce((sum, run) => sum + run.fallbackCount, 0),
        fallbackReasons: [...new Set(group.flatMap((run) => run.fallbackReasons))],
        permissionViolationsTotal: group.reduce((sum, run) => sum + run.permissionViolations, 0),
      })
    }
  }
  return out
}

function summarize(runs: DiscoveryRunResult[]): DiscoveryAggregateSummary {
  const discoverySuccessRates = runs.map((run) => run.discoverySuccessRate).filter((v): v is number => v !== null)
  return {
    runs: runs.length,
    goalCompletionRate: mean(runs.map((run) => (run.goalAchieved ? 1 : 0))),
    finalReplyProducedRate: mean(runs.map((run) => (run.finalReplyProduced ? 1 : 0))),
    falseCompletionRate: mean(runs.map((run) => (run.falseCompletion ? 1 : 0))),
    unknownClassificationCount: runs.reduce((sum, run) => sum + run.unknownClassificationCount, 0),
    requestCountMean: mean(runs.map((run) => run.requestCount)),
    localEstimatedInputTokensMean: mean(runs.map((run) => run.localEstimatedInputTokens)),
    requestBodyUtf8BytesTotalMean: mean(runs.map((run) => run.requestBodyUtf8BytesTotal)),
    systemPromptUtf8BytesTotalMean: mean(runs.map((run) => run.systemPromptUtf8BytesTotal)),
    toolSearchCallCountMean: mean(runs.map((run) => run.toolSearchCallCount)),
    discoverySuccessRateMean: discoverySuccessRates.length === 0 ? null : mean(discoverySuccessRates),
    fallbackCountTotal: runs.reduce((sum, run) => sum + run.fallbackCount, 0),
    permissionViolationsTotal: runs.reduce((sum, run) => sum + run.permissionViolations, 0),
  }
}

export async function runDiscoveryComparison(options: {
  repeats?: number
  faultRepeats?: number
} = {}): Promise<DiscoveryComparisonReport> {
  const repeats = options.repeats ?? 3
  const faultRepeats = options.faultRepeats ?? 1
  const defs = buildDefs()
  const normalRuns: DiscoveryRunResult[] = []
  const faultRuns: DiscoveryRunResult[] = []
  for (const def of defs) {
    if (def.kind === 'normal') {
      for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
        for (const mode of ['A', 'D'] as const) {
          normalRuns.push(await runOne({ def, mode, repeatIndex }))
        }
      }
    } else {
      for (let repeatIndex = 0; repeatIndex < faultRepeats; repeatIndex += 1) {
        for (const mode of ['D'] as const) {
          faultRuns.push(await runOne({ def, mode, repeatIndex }))
        }
      }
    }
  }
  const normalAggregates = aggregateRuns(normalRuns)
  for (const aggregate of normalAggregates) {
    if (aggregate.mode !== 'D') continue
    const baseline = normalAggregates.find(
      (item) => item.scenarioId === aggregate.scenarioId && item.mode === 'A',
    )
    if (baseline) {
      aggregate.extraModelRequestsVsA = Number((aggregate.requestCountMean - baseline.requestCountMean).toFixed(2))
    }
  }
  for (const run of normalRuns) {
    const baselineAgg = normalAggregates.find(
      (item) => item.scenarioId === run.scenarioId && item.mode === 'A',
    )
    if (run.mode === 'D' && baselineAgg) {
      run.extraModelRequestsVsADirect = Number((baselineAgg.requestCountMean - run.requestCount).toFixed(2))
    }
  }
  const faultAggregates = aggregateRuns(faultRuns)
  const normalA = normalRuns.filter((run) => run.mode === 'A')
  const normalD = normalRuns.filter((run) => run.mode === 'D')
  const aSummary = summarize(normalA)
  const dSummary = summarize(normalD)
  const faultA = faultRuns.filter((run) => run.mode === 'A')
  const faultD = faultRuns.filter((run) => run.mode === 'D')
  const initialA = mean(normalA.map((run) => run.initialDeclaredCount))
  const initialD = mean(normalD.map((run) => run.initialDeclaredCount))
  const bytesA = mean(normalA.map((run) => run.initialDeclaredUtf8Bytes))
  const bytesD = mean(normalD.map((run) => run.initialDeclaredUtf8Bytes))
  const requestBodySavingsPercent = pct(
    aSummary.requestBodyUtf8BytesTotalMean,
    dSummary.requestBodyUtf8BytesTotalMean,
  )
  const systemPromptSavingsPercent = pct(
    aSummary.systemPromptUtf8BytesTotalMean,
    dSummary.systemPromptUtf8BytesTotalMean,
  )
  const localEstimatedInputTokensSavingsPercent = pct(
    aSummary.localEstimatedInputTokensMean,
    dSummary.localEstimatedInputTokensMean,
  )
  const requestCountDelta = Number((dSummary.requestCountMean - aSummary.requestCountMean).toFixed(2))
  const discoveryExtraD = normalRuns
    .filter((run) => run.mode === 'D' && run.scenarioId !== 'dyn_mcp_deferred')
    .reduce((sum, run) => {
      const baseline = normalAggregates.find(
        (item) => item.scenarioId === run.scenarioId && item.mode === 'A',
      )
      return sum + Math.max(0, run.requestCount - (baseline?.requestCountMean ?? run.requestCount))
    }, 0)
  const dCostHigherThanA = dSummary.localEstimatedInputTokensMean > aSummary.localEstimatedInputTokensMean
  const discoveryEnabledRuns = normalD.length
  const discoveryCallTotalD = normalD.reduce((sum, run) => sum + run.toolSearchCallCount, 0)
  const discoverySuccessRateD = normalD
    .map((run) => run.discoverySuccessRate)
    .filter((v): v is number => v !== null)
  const dSuccessMean = discoverySuccessRateD.length === 0 ? null : mean(discoverySuccessRateD)
  const offsetSavings =
    requestCountDelta > 0 && (dCostHigherThanA || localEstimatedInputTokensSavingsPercent <= 0)
  const conclusion = offsetSavings
    ? `D 模式在发现专场上平均请求数较 A 多 ${requestCountDelta}，本地估算输入 Token ${dCostHigherThanA ? '高于' : '未低于'} A；初始声明节省被发现产生的额外请求抵消（D 成本高于 A）；不得宣称 D 总是节省。`
    : `D 模式初始声明减少 ${pct(initialA, initialD).toFixed(2)}%、初始声明字节减少 ${pct(bytesA, bytesD).toFixed(2)}%；发现带来平均每任务 ${requestCountDelta} 次额外请求（D 共 ${discoveryCallTotalD} 次 tool_search），但正常任务本地估算输入 Token 仍减少 ${localEstimatedInputTokensSavingsPercent.toFixed(2)}%；该结论仅基于本地 Mock，不代表真实 Provider 计费/缓存。`
  const report: DiscoveryComparisonReport = {
    round: '24.4.1.1',
    generatedAt: new Date().toISOString(),
    repeats,
    faultRepeats,
    realModelCalls: 0,
    networkRequestsToNonLocal: 0,
    normalScenarios: NORMAL_DISCOVERY_SCENARIOS,
    faultScenarios: FAULT_DISCOVERY_SCENARIOS,
    normalRuns,
    faultRuns,
    normalAggregates,
    faultAggregates,
    normalSummary: { A: aSummary, D: dSummary },
    faultSummary: { A: summarize(faultA), D: summarize(faultD) },
    costAnalysis: {
      initialDeclarationSavingsPercent: {
        declaredToolCount: pct(initialA, initialD),
        declaredUtf8Bytes: pct(bytesA, bytesD),
      },
      requestBodySavingsPercent,
      systemPromptSavingsPercent,
      localEstimatedInputTokensSavingsPercent,
      requestCountDeltaDMinusA: requestCountDelta,
      discoveryExtraRequestsTotalD: discoveryExtraD,
      discoveryExtraRequestsTotalA: 0,
      discoveryCallCountTotalD: discoveryCallTotalD,
      discoveryEnabledRuns,
      discoverySuccessRateD: dSuccessMean,
      discoveryExtraRequestsOffsetSavings: offsetSavings,
      dCostHigherThanA,
      conclusion,
    },
    notes: [
      '所有请求仅发往 127.0.0.1 本地 Mock Provider；realModelCalls=0、networkRequestsToNonLocal=0',
      'Token 为本地估算（完整请求体 UTF-8 字节 / 4）；usage 为 Mock Provider 模拟 usage，不代表真实 Provider 计费',
      '故障注入任务单独统计（faultRuns/faultAggregates），不混入正常任务完成率',
      'A 模式不注册 tool_search，因此 A 对照组直接调用目标工具',
    ],
  }
  return report
}
