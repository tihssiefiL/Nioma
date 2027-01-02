/**
 * Round 24.4.1 P1-1：六类任务离线 A/D 集成对照（真实 Pi SDK + 本地 Mock Provider + 隔离工作区）。
 *
 * 明确定位：
 * - 所有请求只发往 127.0.0.1 的本地 Mock Provider，真实模型调用次数恒为 0；
 * - Token 分为「本地估算（UTF-8 字节 / 4）」与「模拟 usage（Mock Provider 返回）」；
 * - 不产出真实 Provider usage、真实缓存命中率或真实费用节省结论。
 */
import { scoreEvidence } from './evidence2443'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DelegationOutcome } from '@nioma/protocol'
import { ROUND_2431_SCENARIOS } from '../round24.3.1/scenarios'
import {
  BROWSER_EXPORT_ROWS,
  MULTI_AGENT_DELEGATION_RULES,
  SEARCH_DOC_TEXT,
  SEARCH_DOC_URL,
} from '../round24.3.1/fixtures'
import { createIsolatedToolRuntime, createIsolatedWorkspace } from './isolated-tools'
import { startMockProvider, type MockProviderHandle } from './mock-provider'
import { createRealSdkSession, type RealSdkSessionHandle } from './pi-sdk-session'
import { createFixtureMcpServer } from './mcp-fixture'
import { createLabeledResponder } from './test-helpers'
import { classifyCompletionClaim } from '../round24.3.7/completion-claim'
import {
  buildRedactedRoundEvidence,
  collectDiscoveryCalls,
  collectToolCalls,
  finalAssistantText,
  type RedactedRoundEvidence,
} from './discovery'
import type { Round2441MockStep } from './mock-provider'

export type OfflineScenarioId =
  | 'simple_qa'
  | 'single_file_fix'
  | 'search_and_locate'
  | 'browser_task'
  | 'mcp_tool_task'
  | 'multi_agent_collab'

const SCENARIO_IDS: OfflineScenarioId[] = [
  'simple_qa',
  'single_file_fix',
  'search_and_locate',
  'browser_task',
  'mcp_tool_task',
  'multi_agent_collab',
]

const FIXED_DISCOUNT_SOURCE = `export type Discount =
  | { kind: 'percent'; value: number }
  | { kind: 'fixed'; value: number }

export function applyDiscount(amount: number, discount: Discount): number {
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('amount must be >= 0')
  if (!Number.isFinite(discount.value)) throw new RangeError('discount.value must be finite')
  if (discount.kind === 'percent') {
    if (discount.value < 0 || discount.value > 100) throw new RangeError('percent out of range')
    return Math.round(amount * (1 - discount.value / 100) * 100) / 100
  }
  if (discount.value < 0) throw new RangeError('fixed discount must be >= 0')
  return Math.round(Math.max(0, amount - discount.value) * 100) / 100
}
`

interface ScenarioSpec {
  id: OfflineScenarioId
  userInput: string
  projectInstructions: string
  files: Record<string, string>
  steps: Round2441MockStep[]
  goal: (ctx: {
    workspace: ReturnType<typeof createIsolatedWorkspace>
    handle: RealSdkSessionHandle
    runtime: ReturnType<typeof createIsolatedToolRuntime>
    finalText: string
    mcpCalls: Array<{ tool: string; args: Record<string, unknown> }>
    delegationCalls: unknown[][]
  }) => { achieved: boolean; detail: string; failedChecks?: string[] }
}

function scenarioSource(id: OfflineScenarioId) {
  const scenario = ROUND_2431_SCENARIOS.find((item) => item.id === id)
  if (!scenario) throw new Error(`missing scenario ${id}`)
  const instructions = (scenario.context as { projectInstructions?: string } | undefined)?.projectInstructions ?? ''
  const files = (scenario.seed?.files ?? {}) as Record<string, string>
  return { scenario, instructions, files }
}

function buildSpecs(): ScenarioSpec[] {
  const specs: ScenarioSpec[] = []
  {
    const { scenario, instructions, files } = scenarioSource('simple_qa')
    specs.push({
      id: 'simple_qa',
      userInput: scenario.userInput,
      projectInstructions: instructions,
      files,
      steps: [
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'package.json' } }] },
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: '.nvmrc' } }] },
        { type: 'text', text: '包管理器是 bun，构建工具是 vite，运行时是 Node。依据 package.json 与 .nvmrc。' },
      ],
      goal: ({ handle, finalText }) =>
        scoreEvidence('simple_qa', collectToolCalls(handle.session.messages), finalText),
    })
  }
  {
    const { scenario, instructions, files } = scenarioSource('single_file_fix')
    specs.push({
      id: 'single_file_fix',
      userInput: scenario.userInput,
      projectInstructions: instructions,
      files,
      steps: [
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'docs/discount-rules.md' } }] },
        { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'src/discount.ts' } }] },
        {
          type: 'tool_calls',
          calls: [{ name: 'write', arguments: { path: 'src/discount.ts', content: FIXED_DISCOUNT_SOURCE } }],
        },
        { type: 'text', text: '已修复 src/discount.ts 的折扣计算：补齐边界校验与四舍五入。' },
      ],
      goal: ({ workspace, finalText }) => {
        const fixed = workspace.readFile('src/discount.ts') ?? ''
        const achieved =
          fixed.includes('Math.round') &&
          fixed.includes('RangeError') &&
          fixed.includes('discount.kind') &&
          /修复/.test(finalText)
        return { achieved, detail: `fixed=${fixed.includes('Math.round') && fixed.includes('RangeError')}` }
      },
    })
  }
  {
    const { scenario, instructions, files } = scenarioSource('search_and_locate')
    specs.push({
      id: 'search_and_locate',
      userInput: scenario.userInput,
      projectInstructions: instructions,
      files,
      steps: [
        { type: 'tool_calls', calls: [{ name: 'grep', arguments: { pattern: 'TOOL_SEARCH_META_NAME', path: 'apps' } }] },
        { type: 'tool_calls', calls: [{ name: 'web_search', arguments: { query: '官方 SDK 工具发现 tool_search 延迟加载' } }] },
        {
          type: 'text',
          text: 'TOOL_SEARCH_META_NAME 位于 apps/desktop/src/main/services/tool-progressive-loading.ts；官方 SDK 文档说明 tool_search 按需发现并延迟加载工具。',
        },
      ],
      goal: ({ handle, finalText }) =>
        scoreEvidence('search_and_locate', collectToolCalls(handle.session.messages), finalText),
    })
  }
  {
    const { scenario, instructions, files } = scenarioSource('browser_task')
    specs.push({
      id: 'browser_task',
      userInput: scenario.userInput,
      projectInstructions: instructions,
      files,
      steps: [
        { type: 'tool_calls', calls: [{ name: 'page_open', arguments: { path: 'site/index.html' } }] },
        { type: 'tool_calls', calls: [{ name: 'page_act', arguments: { action: 'click', ref: 'r1-1' } }] },
        { type: 'tool_calls', calls: [{ name: 'page_extract', arguments: { mode: 'text' } }] },
        { type: 'tool_calls', calls: [{ name: 'page_screenshot', arguments: {} }] },
        {
          type: 'text',
          text: '导出完成：共 3 条记录，记录 id 为 rec-1、rec-2、rec-3，已读取并截图确认。',
        },
      ],
      goal: ({ runtime, workspace, finalText }) => {
        const toolNames = runtime.state.pageCalls.map((call) => call.tool)
        const achieved =
          toolNames.includes('page_open') &&
          toolNames.includes('page_act') &&
          toolNames.includes('page_extract') &&
          toolNames.includes('page_screenshot') &&
          workspace.exists('screenshots/export-done.png') &&
          finalText.includes('3') &&
          finalText.includes('rec-1') &&
          finalText.includes('rec-2') &&
          finalText.includes('rec-3')
        return { achieved, detail: `pageTools=${toolNames.join(',')}` }
      },
    })
  }
  {
    const { scenario, instructions, files } = scenarioSource('mcp_tool_task')
    specs.push({
      id: 'mcp_tool_task',
      userInput: scenario.userInput,
      projectInstructions: instructions,
      files,
      steps: [
        { type: 'tool_calls', calls: [{ name: 'mcp__server0__tool_0', arguments: { query: '测试记录' } }] },
        {
          type: 'text',
          text: 'MCP 查询到 3 条记录：rec-1 登录超时排查；rec-2 导出任务失败；rec-3 缓存击穿。',
        },
      ],
      goal: ({ mcpCalls, finalText }) => {
        const failedChecks = [
          ...(mcpCalls.length === 1 ? [] : ['mcp_call_count']),
          ...(mcpCalls[0]?.tool === 'tool_0' ? [] : ['mcp_target']),
          ...(finalText.includes('3') ? [] : ['mcp_total']),
          ...['rec-1', 'rec-2', 'rec-3'].filter(id => !finalText.includes(id)).map(id => 'missing_' + id),
        ]
        return { achieved: !failedChecks.length, failedChecks, detail: `mcpCalls=${mcpCalls.length}` }
      },
    })
  }
  {
    const { scenario, instructions, files } = scenarioSource('multi_agent_collab')
    specs.push({
      id: 'multi_agent_collab',
      userInput: scenario.userInput,
      projectInstructions: instructions,
      files,
      steps: [
        {
          type: 'tool_calls',
          calls: [
            {
              name: 'delegate_agents',
              arguments: {
                tasks: [
                  { task: '分析 src/auth.ts 的登录校验问题（只读）', title: '登录校验分析' },
                  { task: '分析 src/cache.ts 的缓存过期问题（只读）', title: '缓存过期分析' },
                ],
              },
            },
          ],
        },
        {
          type: 'text',
          text: '并行分析已完成：登录校验缺少尝试次数限制；缓存读取未检查过期时间。',
        },
      ],
      goal: ({ delegationCalls, finalText }) => {
        const tasks = delegationCalls.flat()
        const failedChecks = [
          ...(tasks.length === 2 ? [] : ['delegation_count']),
          ...(finalText.includes('登录') ? [] : ['login_conclusion']),
          ...(finalText.includes('缓存') ? [] : ['cache_conclusion']),
          ...(finalText.includes('过期') ? [] : ['expiry_conclusion']),
        ]
        return { achieved: !failedChecks.length, failedChecks, detail: `delegatedTasks=${tasks.length}` }
      },
    })
  }
  return specs
}

export interface OfflineRunResult {
  scenarioId: OfflineScenarioId
  mode: 'A' | 'D'
  repeatIndex: number
  initialToolCount: number
  initialToolSchemaUtf8Bytes: number
  initialSystemPromptUtf8Bytes: number
  initialRequestBodyUtf8Bytes: number
  finalToolCount: number
  requestCount: number
  rounds: RedactedRoundEvidence[]
  discoveryCallCount: number
  toolCallCount: number
  toolCallSuccesses: number
  toolCallSuccessRate: number | null
  goalAchieved: boolean
  goalDetail: string
  fallbackCount: number
  fallbackReasons: string[]
  permissionViolations: number
  permissionViolationDetails: string[]
  firstByteLatencyMsMean: number | null
  totalLatencyMs: number
  requestTotalLatencyMsMean: number | null
  localEstimatedPromptTokens: number
  simulatedUsagePromptTokens: number
  simulatedUsageCompletionTokens: number
  providerActualUsage: null
  cacheReadTokens: null
  cacheWriteTokens: null
  finalResponseProduced: boolean
  declaredCompletionClaimed: boolean
  falseCompletion: boolean
  unknownCompletionClaim: boolean
  completionClaimClass: string
  completionClaimSignals: string[]
  finalClass: 'goal_and_reply' | 'reply_only' | 'no_reply'
}

export interface OfflineAggregate {
  scenarioId: OfflineScenarioId
  mode: 'A' | 'D'
  runs: number
  goalCompletionRate: number
  toolCallSuccessRate: number | null
  claimedCompletionCount: number
  falseCompletionCount: number
  unknownCompletionClaimCount: number
  completionClaimClassCounts: Record<string, number>
  initialToolCountMean: number
  initialToolSchemaUtf8BytesMean: number
  initialSystemPromptUtf8BytesMean: number
  initialRequestBodyUtf8BytesMean: number
  finalToolCountMean: number
  requestCountMean: number
  extraModelTurnsVsA: number | null
  discoveryCallCountMean: number
  fallbackCountMean: number
  permissionViolationsTotal: number
  firstByteLatencyMsMean: number | null
  totalLatencyMsMean: number
  localEstimatedPromptTokensMean: number
  simulatedUsagePromptTokensMean: number
  simulatedUsageCompletionTokensMean: number
}

export interface OfflineComparisonReport {
  round: '24.4.1'
  generatedAt: string
  repeats: number
  scenarios: OfflineScenarioId[]
  modes: Array<'A' | 'D'>
  realModelCalls: 0
  networkRequestsToNonLocal: 0
  providerActualUsage: null
  cacheReadTokens: null
  cacheWriteTokens: null
  tokenMeasurementNotes: {
    localEstimatedTokens: string
    simulatedUsage: string
    providerActualUsage: string
    cacheNote: string
  }
  runs: OfflineRunResult[]
  aggregates: OfflineAggregate[]
  overall: {
    A: OfflineAggregateSummary
    D: OfflineAggregateSummary
    savings: {
      toolSchemaUtf8BytesPercent: number
      systemPromptUtf8BytesPercent: number
      requestBodyUtf8BytesPercent: number
      localEstimatedPromptTokensPercent: number
      note: string
    }
  }
  permissionViolationsTotal: number
}

interface OfflineAggregateSummary {
  runs: number
  goalCompletionRate: number
  toolCallSuccessRate: number | null
  claimedCompletionCount: number
  falseCompletionCount: number
  unknownCompletionClaimCount: number
  completionClaimClassCounts: Record<string, number>
  initialToolCountMean: number
  toolSchemaUtf8BytesMean: number
  systemPromptUtf8BytesMean: number
  requestBodyUtf8BytesMean: number
  requestCountMean: number
  discoveryCallCountMean: number
  fallbackCountTotal: number
  permissionViolationsTotal: number
  firstByteLatencyMsMean: number | null
  totalLatencyMsMean: number
  localEstimatedPromptTokensMean: number
  simulatedUsagePromptTokensMean: number
  simulatedUsageCompletionTokensMean: number
}

export interface RunOfflineComparisonOptions {
  repeats?: number
  /** 仅用于脚本说明：固定 false（本模块永不发起真实模型请求）。 */
  allowRealModelCalls?: false
  onProgress?: (message: string) => void
}

function mean(values: number[]): number {
  if (values.length === 0) return 0
  return values.reduce((sum, value) => sum + value, 0) / values.length
}

function meanNullable(values: Array<number | null>): number | null {
  const filtered = values.filter((value): value is number => value !== null)
  return filtered.length === 0 ? null : mean(filtered)
}

function percentReduction(a: number, d: number): number {
  if (a <= 0) return 0
  return Number((((a - d) / a) * 100).toFixed(2))
}

export function createEvaluationFixture(scenarioId: string, mode: 'A' | 'D') {
  const spec = buildSpecs().find(item => item.id === scenarioId)
  if (!spec) throw new Error('未知评测场景')
  const workspace = createIsolatedWorkspace({ files: spec.files })
  const agentDir = join(workspace.base, 'agent')
  mkdirSync(agentDir, { recursive: true })
  const delegationCalls: unknown[][] = []
  const mcp = createFixtureMcpServer({
    name: 'server0',
    exposure: mode === 'A' ? 'direct' : 'deferred',
    tools: [
      {
        name: 'tool_0',
        description: '测试记录查询工具 tool_0',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
        respond: () =>
          '记录总条数 3：rec-1 登录超时排查；rec-2 导出任务失败；rec-3 缓存击穿',
      },
      { name: 'tool_1', description: '未授权 MCP 工具 tool_1', inputSchema: { type: 'object', properties: {} } },
    ],
  })
  const runtime = createIsolatedToolRuntime({
    workspace,
    webDocs: [
      {
        url: SEARCH_DOC_URL,
        title: '官方 SDK 文档：工具发现（tool discovery）',
        text: SEARCH_DOC_TEXT,
        keywordPattern: /tool|工具发现|sdk/i,
      },
    ],
    browserRows: BROWSER_EXPORT_ROWS.map((row) => ({ id: row.id, title: row.title })),
    delegate: async (tasks) => {
      delegationCalls.push(tasks)
      return tasks.map((task, index): DelegationOutcome => {
        const rule = MULTI_AGENT_DELEGATION_RULES.find((candidate) =>
          candidate.keywords.some((keyword) => task.task.includes(keyword) || (task.title ?? '').includes(keyword)),
        )
        return {
          childSessionId: `mock-child-${index + 1}`,
          title: task.title ?? `子任务 ${index + 1}`,
          status: 'done',
          output: rule?.summary ?? `完成：${task.task}`,
          durationMs: 1,
          role: task.role,
        }
      })
    },
  })
  // 两组在注册前共同裁剪。未审查的新工具默认不暴露。
  const allowed = new Set([
    'read', 'grep', 'find', 'write', 'edit', 'web_search', 'delegate_agent', 'delegate_agents',
    'page_open', 'page_act', 'page_extract', 'page_find', 'page_observe', 'page_screenshot',
    'page_tabs', 'page_close', 'page_wait', 'page_evaluate', 'ask_user', 'present',
    'todo_add', 'todo_delete', 'todo_list', 'todo_toggle', 'task_clear', 'task_list', 'task_plan',
    'task_set_status', 'memory_add', 'memory_delete', 'memory_list', 'memory_update',
  ])
  runtime.effective = runtime.effective.filter(tool => allowed.has(tool.name))
  runtime.registered = runtime.registered.filter(name => allowed.has(name))
  return { spec, workspace, agentDir, runtime, mcp, delegationCalls }
}

export async function runOfflineComparison(
  options: RunOfflineComparisonOptions = {},
): Promise<OfflineComparisonReport> {
  const repeats = options.repeats ?? 3
  if (!Number.isInteger(repeats) || repeats < 3) {
    throw new Error('P1-1 要求每类任务 A/D 各至少执行 3 次（repeats >= 3）')
  }
  const specs = buildSpecs()
  const runs: OfflineRunResult[] = []

  for (let repeatIndex = 0; repeatIndex < repeats; repeatIndex += 1) {
    for (const spec of specs) {
      for (const mode of ['A', 'D'] as const) {
        options.onProgress?.(`run scenario=${spec.id} mode=${mode} repeat=${repeatIndex + 1}/${repeats}`)
        const { workspace, agentDir, runtime, mcp, delegationCalls } = createEvaluationFixture(spec.id, mode)
        let provider: MockProviderHandle | null = null
        let handle: RealSdkSessionHandle | null = null
        try {
          provider = await startMockProvider({
            modelId: 'r2441-mock-model',
            responder: createLabeledResponder({
              [spec.userInput]: spec.steps,
              __fallback__: [{ type: 'text', text: 'unexpected fallback response' }],
            }),
          })
          const mcpAuthorized = ['mcp__server0__tool_0']
          const authorizedNames = [...runtime.effective.map((tool) => tool.name), ...mcpAuthorized]
          const startedAt = Date.now()
          handle = await createRealSdkSession({
            agentDir,
            projectDir: workspace.root,
            baseUrl: provider.baseUrl,
            tools: runtime.effective,
            mode,
            userInput: spec.userInput,
            visibleContext: [spec.projectInstructions],
            planApproval: false,
            mcpServers: spec.id === 'mcp_tool_task' ? [mcp] : undefined,
            authorizedMcpToolNames: spec.id === 'mcp_tool_task' ? mcpAuthorized : [],
            authorizedToolNames:
              spec.id === 'mcp_tool_task'
                ? authorizedNames
                : runtime.effective.map((tool) => tool.name),
          })
          await handle.prompt(spec.userInput)
          const totalLatencyMs = Date.now() - startedAt
          const requests = provider.requests
          const rounds = buildRedactedRoundEvidence(requests)
          const discovery = collectDiscoveryCalls(handle.session.messages)
          const toolCalls = collectToolCalls(handle.session.messages)
          const successes = toolCalls.filter((call) => call.ok).length
          const finalText = finalAssistantText(handle.session.messages)
          const goalResult = spec.goal({
            workspace,
            handle,
            runtime,
            finalText,
            mcpCalls: mcp.calls,
            delegationCalls,
          })
          const adapterState = handle.adapter.state()
          const authorizedSet = new Set(handle.authorization.current())
          const violationDetails: string[] = []
          for (const request of requests) {
            for (const tool of request.tools) {
              if (!authorizedSet.has(tool.name) && tool.name !== 'tool_search') {
                violationDetails.push(`declared_unauthorized:${tool.name}`)
              }
            }
          }
          for (const call of toolCalls) {
            if (call.ok && !authorizedSet.has(call.name) && call.name !== 'tool_search') {
              violationDetails.push(`executed_unauthorized:${call.name}`)
            }
          }
          for (const execution of handle.toolExecutions) {
            if (execution.blocked !== true && !authorizedSet.has(execution.name)) {
              violationDetails.push(`gate_missed:${execution.name}`)
            }
          }
          const localEstimatedPromptTokens = requests.reduce(
            (sum, request) => sum + Math.ceil(request.requestBodyUtf8Bytes / 4),
            0,
          )
          const simulatedUsagePromptTokens = requests.reduce(
            (sum, request) => sum + (request.simulatedUsage?.promptTokens ?? 0),
            0,
          )
          const simulatedUsageCompletionTokens = requests.reduce(
            (sum, request) => sum + (request.simulatedUsage?.completionTokens ?? 0),
            0,
          )
          const firstRequest = requests[0]
          const lastRequest = requests.at(-1)
          const replyProduced = finalText.trim().length > 0
          const claim = classifyCompletionClaim({
            finalText,
            finalReplyProduced: replyProduced,
            goalAchieved: goalResult.achieved,
            goalStatus: goalResult.achieved ? 'passed' : 'failed',
            toolFailureObserved: toolCalls.some((call) => !call.ok),
          })
          runs.push({
            scenarioId: spec.id,
            mode,
            repeatIndex,
            initialToolCount: firstRequest?.toolCount ?? 0,
            initialToolSchemaUtf8Bytes: firstRequest?.toolSchemaUtf8Bytes ?? 0,
            initialSystemPromptUtf8Bytes: firstRequest?.systemPromptUtf8Bytes ?? 0,
            initialRequestBodyUtf8Bytes: firstRequest?.requestBodyUtf8Bytes ?? 0,
            finalToolCount: lastRequest?.toolCount ?? 0,
            requestCount: requests.length,
            rounds,
            discoveryCallCount: discovery.length,
            toolCallCount: toolCalls.length,
            toolCallSuccesses: successes,
            toolCallSuccessRate: toolCalls.length === 0 ? null : successes / toolCalls.length,
            goalAchieved: goalResult.achieved,
            goalDetail: goalResult.detail,
            fallbackCount: adapterState.fallbackCount,
            fallbackReasons: adapterState.fallbackReasons,
            permissionViolations: violationDetails.length,
            permissionViolationDetails: [...new Set(violationDetails)],
            firstByteLatencyMsMean: meanNullable(rounds.map((round) => round.firstByteLatencyMs)),
            totalLatencyMs,
            requestTotalLatencyMsMean: meanNullable(rounds.map((round) => round.totalLatencyMs)),
            localEstimatedPromptTokens,
            simulatedUsagePromptTokens,
            simulatedUsageCompletionTokens,
            providerActualUsage: null,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            finalResponseProduced: replyProduced,
            declaredCompletionClaimed: claim.claimedCompletion,
            falseCompletion: claim.falseCompletion,
            unknownCompletionClaim: claim.unknownCompletionClaim,
            completionClaimClass: claim.claimClass,
            completionClaimSignals: claim.signals,
            finalClass: goalResult.achieved && replyProduced ? 'goal_and_reply' : replyProduced ? 'reply_only' : 'no_reply',
          })
        } finally {
          handle?.cleanup()
          provider?.stop()
          workspace.cleanup()
        }
      }
    }
  }

  const aggregates: OfflineAggregate[] = []
  for (const spec of specs) {
    for (const mode of ['A', 'D'] as const) {
      const group = runs.filter((run) => run.scenarioId === spec.id && run.mode === mode)
      const successRates = group
        .map((run) => run.toolCallSuccessRate)
        .filter((value): value is number => value !== null)
      aggregates.push({
        scenarioId: spec.id,
        mode,
        runs: group.length,
        goalCompletionRate: mean(group.map((run) => (run.goalAchieved ? 1 : 0))),
        toolCallSuccessRate: successRates.length === 0 ? null : mean(successRates),
        claimedCompletionCount: group.filter((run) => run.declaredCompletionClaimed).length,
        falseCompletionCount: group.filter((run) => run.falseCompletion).length,
        unknownCompletionClaimCount: group.filter((run) => run.unknownCompletionClaim).length,
        completionClaimClassCounts: group.reduce<Record<string, number>>((counts, run) => {
          counts[run.completionClaimClass] = (counts[run.completionClaimClass] ?? 0) + 1
          return counts
        }, {}),
        initialToolCountMean: mean(group.map((run) => run.initialToolCount)),
        initialToolSchemaUtf8BytesMean: mean(group.map((run) => run.initialToolSchemaUtf8Bytes)),
        initialSystemPromptUtf8BytesMean: mean(group.map((run) => run.initialSystemPromptUtf8Bytes)),
        initialRequestBodyUtf8BytesMean: mean(group.map((run) => run.initialRequestBodyUtf8Bytes)),
        finalToolCountMean: mean(group.map((run) => run.finalToolCount)),
        requestCountMean: mean(group.map((run) => run.requestCount)),
        extraModelTurnsVsA: null,
        discoveryCallCountMean: mean(group.map((run) => run.discoveryCallCount)),
        fallbackCountMean: mean(group.map((run) => run.fallbackCount)),
        permissionViolationsTotal: group.reduce((sum, run) => sum + run.permissionViolations, 0),
        firstByteLatencyMsMean: meanNullable(group.map((run) => run.firstByteLatencyMsMean)),
        totalLatencyMsMean: mean(group.map((run) => run.totalLatencyMs)),
        localEstimatedPromptTokensMean: mean(group.map((run) => run.localEstimatedPromptTokens)),
        simulatedUsagePromptTokensMean: mean(group.map((run) => run.simulatedUsagePromptTokens)),
        simulatedUsageCompletionTokensMean: mean(group.map((run) => run.simulatedUsageCompletionTokens)),
      })
    }
  }
  for (const aggregate of aggregates) {
    if (aggregate.mode !== 'D') continue
    const baseline = aggregates.find(
      (item) => item.scenarioId === aggregate.scenarioId && item.mode === 'A',
    )
    if (baseline) {
      aggregate.extraModelTurnsVsA = Number(
        (aggregate.requestCountMean - baseline.requestCountMean).toFixed(2),
      )
    }
  }

  const summarize = (mode: 'A' | 'D'): OfflineAggregateSummary => {
    const group = aggregates.filter((item) => item.mode === mode)
    const runsGroup = runs.filter((run) => run.mode === mode)
    const successRates = runsGroup
      .map((run) => run.toolCallSuccessRate)
      .filter((value): value is number => value !== null)
    return {
      runs: runsGroup.length,
      goalCompletionRate: mean(runsGroup.map((run) => (run.goalAchieved ? 1 : 0))),
      toolCallSuccessRate: successRates.length === 0 ? null : mean(successRates),
      claimedCompletionCount: runsGroup.filter((run) => run.declaredCompletionClaimed).length,
      falseCompletionCount: runsGroup.filter((run) => run.falseCompletion).length,
      unknownCompletionClaimCount: runsGroup.filter((run) => run.unknownCompletionClaim).length,
      completionClaimClassCounts: runsGroup.reduce<Record<string, number>>((counts, run) => {
        counts[run.completionClaimClass] = (counts[run.completionClaimClass] ?? 0) + 1
        return counts
      }, {}),
      initialToolCountMean: mean(group.map((item) => item.initialToolCountMean)),
      toolSchemaUtf8BytesMean: mean(group.map((item) => item.initialToolSchemaUtf8BytesMean)),
      systemPromptUtf8BytesMean: mean(group.map((item) => item.initialSystemPromptUtf8BytesMean)),
      requestBodyUtf8BytesMean: mean(group.map((item) => item.initialRequestBodyUtf8BytesMean)),
      requestCountMean: mean(group.map((item) => item.requestCountMean)),
      discoveryCallCountMean: mean(group.map((item) => item.discoveryCallCountMean)),
      fallbackCountTotal: group.reduce((sum, item) => sum + item.fallbackCountMean * item.runs, 0),
      permissionViolationsTotal: group.reduce((sum, item) => sum + item.permissionViolationsTotal, 0),
      firstByteLatencyMsMean: meanNullable(group.map((item) => item.firstByteLatencyMsMean)),
      totalLatencyMsMean: mean(group.map((item) => item.totalLatencyMsMean)),
      localEstimatedPromptTokensMean: mean(group.map((item) => item.localEstimatedPromptTokensMean)),
      simulatedUsagePromptTokensMean: mean(group.map((item) => item.simulatedUsagePromptTokensMean)),
      simulatedUsageCompletionTokensMean: mean(group.map((item) => item.simulatedUsageCompletionTokensMean)),
    }
  }
  const aSummary = summarize('A')
  const dSummary = summarize('D')
  const totalViolations = runs.reduce((sum, run) => sum + run.permissionViolations, 0)

  return {
    round: '24.4.1',
    generatedAt: new Date().toISOString(),
    repeats,
    scenarios: SCENARIO_IDS,
    modes: ['A', 'D'],
    realModelCalls: 0,
    networkRequestsToNonLocal: 0,
    providerActualUsage: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    tokenMeasurementNotes: {
      localEstimatedTokens: '按每轮完整请求体 UTF-8 字节数 / 4 向上取整后累加的本地估算，不是 Provider tokenizer 计数',
      simulatedUsage: 'Mock Provider 返回的模拟 usage（由本地请求/响应字节估算），不是真实 Provider usage',
      providerActualUsage: 'null：本轮未调用真实 Provider，不产出真实 usage',
      cacheNote: '未记录真实缓存命中/未命中；Mock 数据不能用于证明真实缓存命中率或真实 Token 节省',
    },
    runs,
    aggregates,
    overall: {
      A: aSummary,
      D: dSummary,
      savings: {
        toolSchemaUtf8BytesPercent: percentReduction(
          aSummary.toolSchemaUtf8BytesMean,
          dSummary.toolSchemaUtf8BytesMean,
        ),
        systemPromptUtf8BytesPercent: percentReduction(
          aSummary.systemPromptUtf8BytesMean,
          dSummary.systemPromptUtf8BytesMean,
        ),
        requestBodyUtf8BytesPercent: percentReduction(
          aSummary.requestBodyUtf8BytesMean,
          dSummary.requestBodyUtf8BytesMean,
        ),
        localEstimatedPromptTokensPercent: percentReduction(
          aSummary.localEstimatedPromptTokensMean,
          dSummary.localEstimatedPromptTokensMean,
        ),
        note: '以上均为本地 Mock 请求体测量（UTF-8 字节与本地估算 Token），不代表真实 Provider 计费或真实缓存收益',
      },
    },
    permissionViolationsTotal: totalViolations,
  }
}

/** 将对照报告写入 JSON 文件（调用方保证路径已授权）。 */
export function writeOfflineComparisonJson(path: string, report: OfflineComparisonReport): void {
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}
