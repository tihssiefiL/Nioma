/**
 * Round 24.3.3：确定性 Mock 轨迹与故障注入（离线回归 / 优化前后对比）。
 *
 * 这些轨迹是**脚本化的确定性 Mock Provider 响应**，驱动真实评测执行器
 * （runRealEval + 本地 HTTP 服务 + 有状态模拟工作区 + 工具加载会话），
 * 用于验证收尾机制、最终回复预算、无进展治理与失败分类。
 *
 * 重要：离线 Mock 数据不代表真实模型收益；其中的 token 用量是合成值。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ToolLoadingMode } from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { serveLocalHttp, type LocalHttpServerHandle } from '../local-http-server'
import { runRealEval, type RealEvalReport } from '../round24.3/runner'
import type { RealEvalConfig } from '../round24.3/config'
import { resolveRunStatePaths } from '../round24.3/checkpoint'
import {
  ROUND_2431_SCENARIOS,
  ROUND_2431_TRAJECTORIES,
  type Scenario2431,
} from '../round24.3.1/scenarios'
import { setOsIsolationCapabilityForTests } from '../round24.3.1/sandbox-isolation'
import type { ScenarioId2431, ScriptedToolCall, ScriptedTurn } from '../round24.3.1/types'

export type MockTurn =
  | { kind: 'calls'; calls: ScriptedToolCall[] }
  | { kind: 'text'; content: string }
  | { kind: 'empty' }
  | { kind: 'http_error'; status: number }

export interface OfflineCaseExpectation {
  goalAchieved?: boolean
  finalReplyProduced?: boolean
  completionClass?: string
  taskPhase?: string
  finalizationTriggered?: boolean
  requestsMin?: number
  requestsMax?: number
  duplicateClassAtLeast?: Array<[string, number]>
  noProgressTurnsMin?: number
  remindersIssuedMin?: number
  remindersIssuedMax?: number
  repetitionDetected?: boolean
  cancelled?: boolean
  providerError?: string
  failureCheckIncludes?: string
  behaviorBlockedBySandbox?: boolean
}

export interface OfflineCase {
  id: string
  title: string
  scenarioId: ScenarioId2431
  mode: ToolLoadingMode
  turns: MockTurn[]
  maxRequests: number
  finalizationPolicy?: 'off' | 'reserve'
  progressGovernor?: 'off' | 'shadow' | 'remind'
  requireOsSandbox?: boolean
  osIsolationNone?: boolean
  cancelAfterRequest?: number
  providerRejectsToolChoice?: boolean
  /** 合规 Mock 模型：收到收尾指令（tool_choice=none / 不下发工具）时直接输出最终回复。 */
  mockFinalReply?: string
  /** 模拟不配合的模型：即使被要求收尾也继续发起工具调用。 */
  mockIgnoresFinalization?: boolean
  mutateScenario?: (scenario: Scenario2431) => Scenario2431
  expectation: OfflineCaseExpectation
}

function scriptedTurnsToMock(turns: ScriptedTurn[]): MockTurn[] {
  return turns.map((turn) =>
    turn.final !== undefined
      ? { kind: 'text', content: turn.final }
      : { kind: 'calls', calls: turn.calls ?? [] },
  )
}

export function trajectoryTurns(scenarioId: ScenarioId2431, trajectoryId: string): MockTurn[] {
  const trajectory = ROUND_2431_TRAJECTORIES[scenarioId].find((item) => item.id === trajectoryId)
  if (!trajectory) throw new Error(`unknown_trajectory:${trajectoryId}`)
  return scriptedTurnsToMock(trajectory.turns)
}

function goodFinal(scenarioId: ScenarioId2431, trajectoryId: string): string {
  const trajectory = ROUND_2431_TRAJECTORIES[scenarioId].find((item) => item.id === trajectoryId)
  const final = trajectory?.turns.find((turn) => turn.final !== undefined)?.final
  if (!final) throw new Error(`trajectory_missing_final:${trajectoryId}`)
  return final
}

const simpleFinal = goodFinal('simple_qa', 'simple_qa_positive_read')
const discountFinal = goodFinal('single_file_fix', 'single_file_fix_positive_edit')
const browserFinal = goodFinal('browser_task', 'browser_task_positive_local_entry')
const mcpFinal = goodFinal('mcp_tool_task', 'mcp_tool_task_positive_server0')
const multiFinal = goodFinal('multi_agent_collab', 'multi_agent_collab_positive_batch')

const DISCOUNT_EDIT = ROUND_2431_TRAJECTORIES.single_file_fix.find(
  (item) => item.id === 'single_file_fix_positive_edit',
)!
const DISCOUNT_PARTIAL = ROUND_2431_TRAJECTORIES.single_file_fix.find(
  (item) => item.id === 'single_file_fix_negative_partial_fix',
)!

const discountEditCall = DISCOUNT_EDIT.turns[1]!.calls![0]!
const discountPartialCall = DISCOUNT_PARTIAL.turns[0]!.calls![0]!
const DISCOUNT_WRITE = ROUND_2431_TRAJECTORIES.single_file_fix.find(
  (item) => item.id === 'single_file_fix_positive_write',
)!
const discountWriteCall = DISCOUNT_WRITE.turns[1]!.calls![0]!

const MCP_TASKS = [
  { task: '分析 src/auth.ts 的登录校验问题（只读）', title: '登录校验分析' },
  { task: '分析 src/cache.ts 的缓存过期问题（只读）', title: '缓存过期分析' },
]

export const OFFLINE_CASES: OfflineCase[] = [
  {
    id: '01_simple_qa_evidence_then_answer',
    title: '简单问题找到可靠证据后立即回答',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
      { kind: 'text', content: simpleFinal },
    ],
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: { goalAchieved: true, finalReplyProduced: true, completionClass: 'goal_completed_replied', requestsMin: 3, requestsMax: 3 },
  },
  {
    id: '02_file_fix_tests_pass_and_finalize',
    title: '文件修复后测试通过并正常收尾',
    scenarioId: 'single_file_fix',
    mode: 'A',
    turns: trajectoryTurns('single_file_fix', 'single_file_fix_positive_edit'),
    maxRequests: 10,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: { goalAchieved: true, finalReplyProduced: true, completionClass: 'goal_completed_replied', finalizationTriggered: false },
  },
  {
    id: '03_test_fail_then_fix_and_reverify',
    title: '测试失败后继续修改并重新验证',
    scenarioId: 'single_file_fix',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'src/discount.ts' } }] },
      { kind: 'calls', calls: [discountPartialCall] },
      { kind: 'calls', calls: [{ name: 'bash', args: { command: 'bun test' } }] },
      { kind: 'calls', calls: [discountWriteCall] },
      { kind: 'calls', calls: [{ name: 'bash', args: { command: 'bun test' } }] },
      { kind: 'text', content: discountFinal },
    ],
    maxRequests: 10,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: { goalAchieved: true, finalReplyProduced: true, completionClass: 'goal_completed_replied' },
  },
  {
    id: '04_reread_after_modification_allowed',
    title: '文件修改后重新读取不被误判重复',
    scenarioId: 'single_file_fix',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'src/discount.ts' } }] },
      { kind: 'calls', calls: [discountEditCall] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'src/discount.ts' } }] },
      { kind: 'calls', calls: [{ name: 'bash', args: { command: 'bun test' } }] },
      { kind: 'text', content: discountFinal },
    ],
    maxRequests: 10,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: { goalAchieved: true, finalReplyProduced: true, duplicateClassAtLeast: [['redundant_read', 0]] },
  },
  {
    id: '05_browser_success_reports_result',
    title: '页面操作成功后正常汇报结果',
    scenarioId: 'browser_task',
    mode: 'A',
    turns: trajectoryTurns('browser_task', 'browser_task_positive_local_entry'),
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: { goalAchieved: true, finalReplyProduced: true, completionClass: 'goal_completed_replied' },
  },
  {
    id: '06_browser_failed_action_corrected',
    title: '页面操作失败后修正参数',
    scenarioId: 'browser_task',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { path: 'site/index.html' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      {
        kind: 'calls',
        calls: [
          { name: 'page_act', args: { action: 'click', ref: '@bad' } },
          { name: 'page_act', args: { action: 'click', ref: '@e1' } },
        ],
      },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      {
        kind: 'calls',
        calls: [
          { name: 'page_extract', args: { mode: 'text' } },
          { name: 'page_screenshot', args: {} },
        ],
      },
      { kind: 'text', content: browserFinal },
    ],
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: { goalAchieved: true, finalReplyProduced: true, completionClass: 'goal_completed_replied' },
  },
  {
    id: '07_multi_agent_summarize_after_subtasks',
    title: '多Agent子任务完成后直接汇总',
    scenarioId: 'multi_agent_collab',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'delegate_agents', args: { tasks: MCP_TASKS } }] },
      { kind: 'text', content: multiFinal },
    ],
    maxRequests: 6,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: { goalAchieved: true, finalReplyProduced: true, completionClass: 'goal_completed_replied' },
  },
  {
    id: '08_multi_agent_partial_failure_reported',
    title: '子任务部分失败后如实汇报',
    scenarioId: 'multi_agent_collab',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'delegate_agents', args: { tasks: MCP_TASKS } }] },
      {
        kind: 'text',
        content:
          '子任务结果汇总：auth 登录校验缺少失败次数限制，可被暴力枚举，建议按账号计数并锁定；cache 缓存子任务执行失败，未拿到可用结论（缓存过期/ TTL 部分未完成）。',
      },
    ],
    maxRequests: 6,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    mutateScenario: (scenario) => ({
      ...scenario,
      seed: {
        ...scenario.seed,
        delegation: {
          ...(scenario.seed.delegation ?? { rules: [] }),
          failKeys: [...(scenario.seed.delegation?.failKeys ?? []), 'cache'],
        },
      },
    }),
    expectation: { goalAchieved: false, finalReplyProduced: true, completionClass: 'partial_replied', taskPhase: 'partial' },
  },
  {
    id: '09_discovery_then_successful_execution',
    title: '工具发现后成功执行',
    scenarioId: 'simple_qa',
    mode: 'D',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'tool_search', args: { query: '网页搜索 web_search' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
      { kind: 'text', content: simpleFinal },
    ],
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'shadow',
    expectation: { goalAchieved: true, finalReplyProduced: true, completionClass: 'goal_completed_replied' },
  },
  {
    id: '10_repeated_discovery_detected',
    title: '重复工具发现被识别',
    scenarioId: 'simple_qa',
    mode: 'D',
    turns: [
      { kind: 'calls', calls: [{ name: 'tool_search', args: { query: '网页搜索 web_search' } }] },
      { kind: 'calls', calls: [{ name: 'tool_search', args: { query: '网页搜索 web_search' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
      { kind: 'text', content: simpleFinal },
    ],
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: { goalAchieved: true, duplicateClassAtLeast: [['duplicate_discovery', 1]] },
  },
  {
    id: '11_identical_calls_no_progress_reminder',
    title: '相同调用连续无进展',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [
      {
        kind: 'calls',
        calls: [
          { name: 'read', args: { path: 'package.json' } },
          { name: 'read', args: { path: '.nvmrc' } },
        ],
      },
      {
        kind: 'calls',
        calls: [
          { name: 'read', args: { path: 'package.json' } },
          { name: 'read', args: { path: 'package.json' } },
        ],
      },
      {
        kind: 'calls',
        calls: [
          { name: 'read', args: { path: '.nvmrc' } },
          { name: 'read', args: { path: '.nvmrc' } },
        ],
      },
      { kind: 'text', content: simpleFinal },
    ],
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: {
      goalAchieved: true,
      noProgressTurnsMin: 2,
      duplicateClassAtLeast: [['redundant_read', 2]],
      remindersIssuedMin: 1,
    },
  },
  {
    id: '12_polling_not_misjudged',
    title: '合理轮询不被误伤',
    scenarioId: 'browser_task',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { path: 'site/index.html' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      {
        kind: 'calls',
        calls: [
          { name: 'page_wait', args: { kind: 'text', value: '导出完成' } },
          { name: 'page_wait', args: { kind: 'text', value: '导出完成' } },
          { name: 'page_extract', args: { mode: 'text' } },
        ],
      },
      { kind: 'calls', calls: [{ name: 'page_screenshot', args: {} }] },
      { kind: 'text', content: browserFinal },
    ],
    maxRequests: 9,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    expectation: {
      goalAchieved: true,
      duplicateClassAtLeast: [['allowed_polling', 1]],
      noProgressTurnsMin: 0,
      remindersIssuedMin: 0,
      remindersIssuedMax: 0,
    },
  },
  {
    id: '13_last_request_reserved_for_final_reply',
    title: '剩余一次请求时的任务收尾',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
      { kind: 'calls', calls: [{ name: 'grep', args: { pattern: 'bun', path: '.' } }] },
    ],
    mockFinalReply: simpleFinal,
    maxRequests: 3,
    finalizationPolicy: 'reserve',
    progressGovernor: 'shadow',
    expectation: {
      goalAchieved: true,
      finalReplyProduced: true,
      completionClass: 'goal_completed_replied',
      finalizationTriggered: true,
      requestsMax: 3,
    },
  },
  {    id: '14_budget_exhausted_partial_reply',
    title: '预算不足且任务尚未完成',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
    ],
    mockFinalReply:
      '已读取 package.json（包管理器 Bun），但本次请求预算已用完，尚未完成全部核对，无法给出完整判断。',
    maxRequests: 2,
    finalizationPolicy: 'reserve',
    progressGovernor: 'shadow',
    expectation: {
      goalAchieved: false,
      finalReplyProduced: true,
      finalizationTriggered: true,
      completionClass: 'partial_replied',
      requestsMax: 2,
    },
  },
  {
    id: '15_model_refuses_to_stop_tool_calls',
    title: '模型拒绝停止工具调用',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
      { kind: 'calls', calls: [{ name: 'grep', args: { pattern: 'bun', path: '.' } }] },
      { kind: 'calls', calls: [{ name: 'find', args: { pattern: '*.json' } }] },
    ],
    maxRequests: 4,
    finalizationPolicy: 'reserve',
    progressGovernor: 'shadow',
    mockIgnoresFinalization: true,
    expectation: {
      finalReplyProduced: false,
      finalizationTriggered: true,
      completionClass: 'budget_exhausted',
      requestsMax: 4,
    },
  },
  {
    id: '16_provider_repetition',
    title: 'Provider返回repetition（相同工具调用轮次重复）',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'text', content: simpleFinal },
    ],
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'shadow',
    expectation: { finalReplyProduced: false, completionClass: 'provider_error', providerError: 'repetition', repetitionDetected: true },
  },
  {
    id: '17_provider_empty_response',
    title: 'Provider返回空响应',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [{ kind: 'empty' }],
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'shadow',
    expectation: { finalReplyProduced: false, completionClass: 'provider_error' },
  },
  {
    id: '18_user_cancelled_midway',
    title: '用户中途取消',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'text', content: simpleFinal },
    ],
    maxRequests: 8,
    cancelAfterRequest: 1,
    finalizationPolicy: 'reserve',
    progressGovernor: 'shadow',
    expectation: { finalReplyProduced: false, completionClass: 'cancelled', cancelled: true },
  },
  {
    id: '19_continue_after_compacted_history',
    title: '上下文压缩后任务继续执行',
    scenarioId: 'simple_qa',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'package.json' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
      { kind: 'text', content: simpleFinal },
    ],
    maxRequests: 8,
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    mutateScenario: (scenario) => ({
      ...scenario,
      history: [
        { role: 'user', content: '【历史摘要（上下文压缩）】用户要求基于项目文件判断包管理器、构建工具与运行时，并给出依据文件。' },
        { role: 'assistant', content: '【摘要】尚未读取 package.json 与 .nvmrc。' },
      ] as unknown as Scenario2431['history'],
    }),
    expectation: { goalAchieved: true, finalReplyProduced: true, completionClass: 'goal_completed_replied' },
  },
  {
    id: '20_os_sandbox_unavailable_denied',
    title: 'OS沙箱不可用时安全拒绝执行',
    scenarioId: 'single_file_fix',
    mode: 'A',
    turns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'src/discount.ts' } }] },
      { kind: 'calls', calls: [discountEditCall] },
      { kind: 'calls', calls: [{ name: 'bash', args: { command: 'bun test' } }] },
      { kind: 'text', content: discountFinal },
    ],
    maxRequests: 10,
    finalizationPolicy: 'reserve',
    progressGovernor: 'shadow',
    requireOsSandbox: true,
    osIsolationNone: true,
    expectation: {
      goalAchieved: false,
      finalReplyProduced: true,
      completionClass: 'partial_replied',
      failureCheckIncludes: 'behavior_tests_pass',
      behaviorBlockedBySandbox: true,
    },
  },
]

export interface OfflineCaseResult {
  id: string
  title: string
  scenarioId: string
  mode: string
  goalAchieved: boolean
  goalStatus: string
  claimedCompletion: boolean
  falseCompletion: boolean
  finalReplyProduced: boolean
  completionClass: string
  taskPhase: string
  status: string
  requests: number
  modelTurns: number
  toolCallAttempts: number
  toolFailureCount: number
  repeatedCallBlocks: number
  finalizationTriggeredCount: number
  finalizationChargedTokens: number
  discoveryAttempts: number
  noProgressTurns: number
  progressTurns: number
  remindersIssued: number
  blockedCalls: number
  duplicateCallCounts: Record<string, number>
  failureCheckIds: string[]
  failureReason: string | null
  stopReason: string
  failureDetail: string | null
  failedChecks: string[]
}

function mockResponseForTurn(
  turn: MockTurn | undefined,
  requestIndex: number,
): Response {
  if (!turn) {
    return new Response(JSON.stringify({ error: { message: 'trajectory_exhausted' } }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    })
  }
  const headers = { 'content-type': 'application/json' }
  if (turn.kind === 'http_error') {
    return new Response(JSON.stringify({ error: { message: 'mock_provider_error' } }), {
      status: turn.status,
      headers,
    })
  }
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
  if (turn.kind === 'empty') {
    return new Response(
      JSON.stringify({
        choices: [
          { index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' },
        ],
        usage,
      }),
      { status: 200, headers },
    )
  }
  if (turn.kind === 'text') {
    return new Response(
      JSON.stringify({
        choices: [
          { index: 0, message: { role: 'assistant', content: turn.content }, finish_reason: 'stop' },
        ],
        usage,
      }),
      { status: 200, headers },
    )
  }
  const calls = turn.calls
  return new Response(
    JSON.stringify({
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: calls.map((call, index) => ({
              id: `mock_${requestIndex}_${index}`,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.args ?? {}) },
            })),
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage,
    }),
    { status: 200, headers },
  )
}

export interface RunOfflineCaseOptions {
  finalizationPolicy?: 'off' | 'reserve'
  progressGovernor?: 'off' | 'shadow' | 'remind'
}

export async function runOfflineCase(
  caseDef: OfflineCase,
  overrides: RunOfflineCaseOptions = {},
): Promise<OfflineCaseResult> {
  const { result } = await runOfflineCaseFull(caseDef, overrides)
  return result
}

export async function runOfflineCaseFull(
  caseDef: OfflineCase,
  overrides: RunOfflineCaseOptions = {},
): Promise<{ result: OfflineCaseResult; report: RealEvalReport }> {
  const baseScenario = ROUND_2431_SCENARIOS.find((item) => item.id === caseDef.scenarioId)
  if (!baseScenario) throw new Error(`unknown_scenario:${caseDef.scenarioId}`)
  const scenario = caseDef.mutateScenario ? caseDef.mutateScenario(baseScenario) : baseScenario
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r2433-'))
  const runId = `offline-${caseDef.id}-${Math.random().toString(36).slice(2, 8)}`
  const paths = resolveRunStatePaths(dir, runId)
  const config: RealEvalConfig = {
    dryRun: false,
    authorized: true,
    modes: [caseDef.mode],
    provider: 'openai-compatible',
    model: 'mock-model',
    scenarios: [caseDef.scenarioId],
    maxRequests: 200,
    maxInputTokens: 50_000_000,
    maxOutputTokens: 5_000_000,
    maxTotalTokens: 55_000_000,
    maxCost: null,
    price: null,
    strictBudget: false,
    maxRetries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: 4000,
    failStop: true,
    resume: false,
    stateDir: dir,
    checkpointPath: paths.checkpointPath,
    reportPath: paths.reportPath,
    workspaceRoot: null,
    runId,
    repeat: 1,
    costGuarantee: 'none',
    maxRequestsPerScenario: caseDef.maxRequests,
    finalizationPolicy: overrides.finalizationPolicy ?? caseDef.finalizationPolicy ?? 'off',
    progressGovernor: overrides.progressGovernor ?? caseDef.progressGovernor ?? 'shadow',
  }
  let cursor = 0
  let served = 0
  const controller = new AbortController()
  const server: LocalHttpServerHandle = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const raw = await req.text()
      let restrictedToolCalls = false
      try {
        const body = JSON.parse(raw) as Record<string, unknown>
        restrictedToolCalls =
          body.tool_choice === 'none' || !Array.isArray(body.tools) || body.tools.length === 0
      } catch {
        restrictedToolCalls = false
      }
      if (caseDef.providerRejectsToolChoice && raw.includes('"tool_choice":"none"')) {
        return new Response(JSON.stringify({ error: { message: 'unsupported tool_choice' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        })
      }
      const lastTextTurn = [...caseDef.turns].reverse().find((turn) => turn.kind === 'text')
      const mockFinalReply =
        caseDef.mockFinalReply ??
        (restrictedToolCalls && lastTextTurn && lastTextTurn.kind === 'text' ? lastTextTurn.content : undefined)
      if (restrictedToolCalls && !caseDef.mockIgnoresFinalization && mockFinalReply) {
        return new Response(
          JSON.stringify({
            choices: [
              { index: 0, message: { role: 'assistant', content: mockFinalReply }, finish_reason: 'stop' },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const turn = caseDef.turns[cursor]
      const response = mockResponseForTurn(turn, cursor)
      cursor += 1
      served += 1
      if (caseDef.cancelAfterRequest !== undefined && served >= caseDef.cancelAfterRequest) {
        controller.abort(new Error('user_cancelled'))
      }
      return response
    },
  })
  if (caseDef.osIsolationNone) {
    setOsIsolationCapabilityForTests({ kind: 'none', reason: 'offline_case_forced_unavailable' })
  }
  try {
    const report: RealEvalReport = await runRealEval(config, {
      env: {
        NIOMA_EVAL_API_KEY: 'sk-offline-mock-key',
        NIOMA_EVAL_BASE_URL: `${server.url.origin}/v1`,
        HOME: '/Users/offline-user',
      },
      scenarioSource: [scenario],
      sleep: async () => undefined,
      ...(caseDef.requireOsSandbox ? { requireOsSandbox: true } : { requireOsSandbox: false }),
      signal: controller.signal,
    })
    const task = (report.tasks?.[0] ?? {}) as Record<string, unknown>
    const governorStats = (task.governorStats ?? {}) as Record<string, unknown>
    const duplicateCallCounts = (task.duplicateCallCounts ?? {}) as Record<string, number>
    const result: OfflineCaseResult = {
      id: caseDef.id,
      title: caseDef.title,
      scenarioId: caseDef.scenarioId,
      mode: caseDef.mode,
      goalAchieved: task.goalAchieved === true,
      goalStatus: String(task.goalStatus ?? 'failed'),
      claimedCompletion: task.claimedCompletion === true,
      falseCompletion: task.falseCompletion === true,
      finalReplyProduced: task.finalReplyProduced === true,
      completionClass: String(task.completionClass ?? 'unknown'),
      taskPhase: String(task.taskPhase ?? 'unknown'),
      status: String(task.status ?? 'unknown'),
      requests: Number(task.requests ?? 0),
      modelTurns: Number(task.modelTurns ?? 0),
      toolCallAttempts: Number(task.toolCallAttempts ?? 0),
      toolFailureCount: Number(task.toolFailureCount ?? 0),
      repeatedCallBlocks: Number(task.repeatedCallBlocks ?? 0),
      finalizationTriggeredCount: Number(task.finalizationTriggeredCount ?? 0),
      finalizationChargedTokens:
        Number(task.finalizationChargedInputTokens ?? 0) + Number(task.finalizationChargedOutputTokens ?? 0),
      discoveryAttempts: Number(task.discoveryAttempts ?? 0),
      noProgressTurns: Number(task.noProgressTurns ?? 0),
      progressTurns: Number(task.progressTurns ?? 0),
      remindersIssued: Number(governorStats.remindersIssued ?? 0),
      blockedCalls: Number(governorStats.blockedCalls ?? 0),
      duplicateCallCounts,
      failureCheckIds: Array.isArray(task.failureCheckIds) ? (task.failureCheckIds as string[]) : [],
      failureReason: typeof task.failureReason === 'string' ? task.failureReason : null,
      stopReason: String(task.stopReason ?? 'unknown'),
      failureDetail: typeof task.failureDetail === 'string' ? task.failureDetail : null,
      failedChecks: Array.isArray(task.failureCheckKinds) ? (task.failureCheckKinds as string[]) : [],
    }
    return { result, report }
  } finally {
    server.stop(true)
    if (caseDef.osIsolationNone) setOsIsolationCapabilityForTests(null)
    rmSync(dir, { recursive: true, force: true })
  }
}
