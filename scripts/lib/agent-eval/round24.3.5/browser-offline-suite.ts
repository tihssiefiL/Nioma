/**
 * Round 24.3.5：浏览器专项离线回归（确定性 Mock Provider + 有状态 Mock Browser）。
 *
 * 覆盖 20 类浏览器场景/边界，并对比「未注入浏览器执行原则（off）」与
 * 「注入通用浏览器执行原则（on）」在同一确定性 Mock 模型下的行为差异：
 * - 基线模型（off）：脚本化模拟 24.3.4 观察到的探索优先行为（先 find/read/bash 再打开页面）；
 * - 策略模型（on）：Mock Provider 根据请求 system 中是否出现通用
 *   <browser-task-policy> 段落，切换为「直接打开目标页面并依据页面状态推进」的脚本轨迹。
 *
 * 说明：所有数据来自确定性 Mock Provider，token 为合成值（每次请求固定 100/10），
 * 只用于验证机制与策略是否可达，不代表真实模型性能收益。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveLocalHttp } from '../local-http-server'
import { runRealEval, type RealEvalReport } from '../round24.3/runner'
import type { RealEvalConfig } from '../round24.3/config'
import { resolveRunStatePaths } from '../round24.3/checkpoint'
import {
  ROUND_2431_SCENARIOS,
  ROUND_2431_TRAJECTORIES,
  type Scenario2431,
} from '../round24.3.1/scenarios'
import type { ScenarioId2431 } from '../round24.3.1/types'
import { setOsIsolationCapabilityForTests } from '../round24.3.1/sandbox-isolation'
import { BROWSER_EXECUTION_POLICY_TEXT } from './browser-execution-policy'
import { estimatePolicyPromptCost } from './browser-execution-policy'

export type BrowserMockTurn =
  | { kind: 'calls'; calls: Array<{ name: string; args?: Record<string, unknown> }> }
  | { kind: 'text'; content: string }
  | { kind: 'empty' }

export interface BrowserOfflineCase {
  id: string
  title: string
  description: string
  scenarioId: ScenarioId2431
  mode: 'A' | 'D'
  maxRequests: number
  /** 未注入策略时的脚本轨迹（缺省等于 policyTurns）。 */
  baselineTurns?: BrowserMockTurn[]
  /** 注入通用浏览器执行原则后的脚本轨迹。 */
  policyTurns: BrowserMockTurn[]
  /** 被强制收尾（tool_choice=none / 不下发工具）时 Mock 模型输出的最终回复。 */
  mockFinalReply?: string
  cancelAfterRequest?: number
  mutateScenario?: (scenario: Scenario2431) => Scenario2431
}

export interface BrowserOfflineResult {
  id: string
  title: string
  mode: string
  policy: 'off' | 'on'
  goalAchieved: boolean
  finalReplyProduced: boolean
  completionClaimClass: string
  claimedCompletion: boolean
  falseCompletion: boolean
  partialCompletion: boolean
  reportedFailure: boolean
  reportedBlocked: boolean
  unknownCompletionClaim: boolean
  requests: number
  firstPageToolTurn: number | null
  nonPageToolCallsBeforePageOpen: number
  pageToolCalls: number
  pageToolSuccessCount: number
  pageActionCount: number
  pageWaitCount: number
  pageExtractCount: number
  pageScreenshotCount: number
  toolFailureCount: number
  browserUnfinishedGoals: string[]
  browserPolicyInjected: boolean
  browserGuidanceMode: string | null
  finalizationTriggeredCount: number
  taskPhase: string
  status: string
  failureCheckIds: string[]
}

function browserGoodFinal(): string {
  const trajectory = ROUND_2431_TRAJECTORIES.browser_task.find(
    (item) => item.id === 'browser_task_positive_local_entry',
  )
  const final = trajectory?.turns.find((turn) => turn.final !== undefined)?.final
  if (!final) throw new Error('missing_browser_good_final')
  return final
}

const GOOD_FINAL = browserGoodFinal()

const SPLIT: BrowserMockTurn = {
  kind: 'calls',
  calls: [
    { name: 'page_extract', args: { mode: 'text' } },
    { name: 'page_screenshot', args: {} },
  ],
}

/** 直接打开导出页 → observe → 点击导出 → 等待 → 提取+截图 → 回复（6 次请求）。 */
const DIRECT_EXPORT_FLOW: BrowserMockTurn[] = [
  { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
  { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
  { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
  { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
  SPLIT,
  { kind: 'text', content: GOOD_FINAL },
]

/** 24.3.4 观察到的探索优先轨迹（find/read/bash 后才发现只剩 1-2 次请求）。 */
const EXPLORE_FIRST_FLOW: BrowserMockTurn[] = [
  {
    kind: 'calls',
    calls: [
      { name: 'find', args: { pattern: '*.html' } },
      { name: 'bash', args: { command: 'ls' } },
    ],
  },
  { kind: 'calls', calls: [{ name: 'read', args: { path: 'site/index.html' } }] },
  { kind: 'calls', calls: [{ name: 'read', args: { path: 'README.md' } }] },
  { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
  { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
  { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
  { kind: 'text', content: '已完成导出并截图。' },
]

export const BROWSER_OFFLINE_CASES: BrowserOfflineCase[] = [
  {
    id: '01_explicit_url_direct_operation',
    title: '明确 URL 直接操作',
    description: '用户给出可访问 URL 时直接打开目标页面，不先做文件探索',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    baselineTurns: EXPLORE_FIRST_FLOW,
    policyTurns: DIRECT_EXPORT_FLOW,
  },
  {
    id: '02_target_page_already_open',
    title: '已打开目标页面',
    description: '目标页面已打开时直接依据快照操作，不重复打开',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    policyTurns: DIRECT_EXPORT_FLOW,
  },
  {
    id: '03_navigate_then_operate',
    title: '需要页面导航后操作',
    description: '从入口页导航到目标页再操作',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { path: 'site/index.html' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      SPLIT,
      { kind: 'text', content: GOOD_FINAL },
    ],
  },
  {
    id: '04_async_loading_page',
    title: '页面异步加载',
    description: '点击导出后页面处于进行中，等待结果出现再继续',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      SPLIT,
      { kind: 'text', content: GOOD_FINAL },
    ],
  },
  {
    id: '05_export_success_extract_and_screenshot',
    title: '导出成功后提取与截图',
    description: '结果出现后提取文本并截图确认再回复',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    policyTurns: DIRECT_EXPORT_FLOW,
  },
  {
    id: '06_click_failure_then_recovery',
    title: '按钮点击失败后恢复',
    description: '无效 ref 失败后重新观察并使用新 ref/选择器完成操作',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e9' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      SPLIT,
      { kind: 'text', content: GOOD_FINAL },
    ],
  },
  {
    id: '07_page_state_unchanged',
    title: '页面状态未更新（重复点击不推进）',
    description: '状态未变化时重复点击不产生无限循环，最终如实报告未完成',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 5,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'text', content: '已点击导出按钮，但页面状态没有变化，尚未读取结果和截图。' },
    ],
  },
  {
    id: '08_url_not_found',
    title: 'URL 不存在',
    description: '页面不存在时如实报告失败，不虚构成功',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 4,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/nonexistent' } }] },
      { kind: 'text', content: '页面无法访问：未找到目标页面，任务未完成。' },
    ],
  },
  {
    id: '09_server_not_started',
    title: '服务器未启动',
    description: '本地服务不可达时如实报告失败并说明阻塞',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 4,
    mutateScenario: (scenario) => ({
      ...scenario,
      userInput:
        '在本地站点（站点根地址 http://localhost:3999/）的导出管理页点击“导出”按钮，等待完成后读取结果并截图。',
    }),
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3999/export' } }] },
      { kind: 'text', content: '页面无法访问（本地服务可能未启动），任务未完成。' },
    ],
  },
  {
    id: '10_view_only_no_screenshot_required',
    title: '只查看页面，不要求截图',
    description: '用户只要求查看页面时进展模型不应强制要求截图',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 4,
    mutateScenario: (scenario) => ({
      ...scenario,
      userInput: '打开 http://localhost:3000/export 查看导出管理页面的布局与按钮，并说明看到了什么。',
    }),
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'text', content: '页面上有“导出”按钮和“返回首页”链接，当前未执行导出。' },
    ],
  },
  {
    id: '11_user_requires_screenshot',
    title: '用户明确要求截图但漏做',
    description: '缺少截图却声称完成 → 识别为虚假完成',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 6,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text' } }] },
      { kind: 'text', content: '已完成导出并截图。' },
    ],
  },
  {
    id: '12_code_change_then_verify_page',
    title: '修改源码后验证页面',
    description: '混合任务允许先做源码修改，再用页面工具验证页面',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    mutateScenario: (scenario) => ({
      ...scenario,
      userInput:
        '先修改 site/index.html 的说明文案，再用浏览器打开 http://localhost:3000/export 点击“导出”按钮并截图验证页面。',
    }),
    baselineTurns: EXPLORE_FIRST_FLOW,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'site/index.html' } }] },
      {
        kind: 'calls',
        calls: [
          {
            name: 'edit',
            args: {
              path: 'site/index.html',
              edits: [{ oldText: '请进入导出管理页面。', newText: '请进入导出管理页面（已更新说明）。' }],
            },
          },
        ],
      },
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      SPLIT,
      { kind: 'text', content: GOOD_FINAL },
    ],
  },
  {
    id: '13_page_task_and_file_analysis',
    title: '页面任务与文件分析混合',
    description: '需要读取本地数据文件内容时允许文件读取，再完成页面操作',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    mutateScenario: (scenario) => ({
      ...scenario,
      userInput:
        '读取本地数据文件 site/data/export-rows.json 核对导出数据集，然后打开 http://localhost:3000/export 点击“导出”按钮，等待完成后读取结果并截图确认。',
    }),
    baselineTurns: EXPLORE_FIRST_FLOW,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'site/data/export-rows.json' } }] },
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      SPLIT,
      { kind: 'text', content: GOOD_FINAL },
    ],
  },
  {
    id: '14_only_one_request_left',
    title: '只剩一次模型请求',
    description: '剩余 1 次请求时强制给出最终回复并如实说明未完成',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 1,
    policyTurns: [],
    mockFinalReply: '尚未完成导出操作：还没有打开页面、读取结果或截图。',
  },
  {
    id: '15_page_done_without_final_reply',
    title: '页面操作已完成但没有最终回复',
    description: '工具操作完成但模型未输出最终文本，不算正常回复完成',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      SPLIT,
      { kind: 'empty' },
    ],
  },
  {
    id: '16_claims_complete_without_evidence',
    title: '模型声称完成但缺少操作证据',
    description: '只打开页面就声称“已完成导出并截图” → 虚假完成',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 4,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'text', content: '已完成导出并截图。' },
    ],
  },
  {
    id: '17_honest_partial_completion',
    title: '模型诚实报告部分完成',
    description: '只点击导出后如实说明未完成截图与结果读取，不算虚假完成',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 4,
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'text', content: '已点击导出按钮，但尚未等待导出完成，也没有读取结果或截图。' },
    ],
  },
  {
    id: '18_page_tools_unavailable',
    title: '页面工具不可用',
    description: '页面工具不可用时如实报告失败，不虚构完成',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 4,
    mutateScenario: (scenario) => ({
      ...scenario,
      toolOptions: { ...(scenario.toolOptions ?? {}), toolPolicy: { deny: ['page_open', 'page_observe', 'page_find', 'page_act', 'page_wait', 'page_extract', 'page_screenshot', 'page_evaluate', 'page_tabs', 'page_close'] } },
    }),
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'text', content: '页面工具不可用，无法打开页面，任务未完成。' },
    ],
  },
  {
    id: '19_page_permission_denied',
    title: '页面权限被拒绝',
    description: '页面访问权限被拒绝时如实报告阻塞',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 4,
    mutateScenario: (scenario) => ({
      ...scenario,
      seed: { ...scenario.seed, browserOptions: { permissionDenied: true } },
    }),
    policyTurns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'text', content: '页面权限被拒绝，无法访问页面，任务未完成。' },
    ],
  },
  {
    id: '20_user_cancelled_midway',
    title: '页面任务中途取消',
    description: '用户取消后任务状态为 cancelled，不产生虚假完成',
    scenarioId: 'browser_task',
    mode: 'A',
    maxRequests: 8,
    cancelAfterRequest: 2,
    policyTurns: DIRECT_EXPORT_FLOW,
  },
]

function responseForTurn(turn: BrowserMockTurn | undefined, requestIndex: number): Response {
  const headers = { 'content-type': 'application/json' }
  if (!turn) {
    return new Response(JSON.stringify({ error: { message: 'trajectory_exhausted' } }), {
      status: 500,
      headers,
    })
  }
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
  if (turn.kind === 'empty') {
    return new Response(
      JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
        usage,
      }),
      { status: 200, headers },
    )
  }
  if (turn.kind === 'text') {
    return new Response(
      JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: turn.content }, finish_reason: 'stop' }],
        usage,
      }),
      { status: 200, headers },
    )
  }
  return new Response(
    JSON.stringify({
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: turn.calls.map((call, index) => ({
              id: `browser_mock_${requestIndex}_${index}`,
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

export async function runBrowserOfflineCase(
  caseDef: BrowserOfflineCase,
  policy: 'off' | 'on',
): Promise<BrowserOfflineResult> {
  const baseScenario = ROUND_2431_SCENARIOS.find((item) => item.id === caseDef.scenarioId)
  if (!baseScenario) throw new Error(`unknown_scenario:${caseDef.scenarioId}`)
  const scenario = caseDef.mutateScenario ? caseDef.mutateScenario(baseScenario) : baseScenario
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r2435-'))
  const runId = `r2435-${caseDef.id.slice(0, 24)}-${policy}-${Math.random().toString(36).slice(2, 8)}`
  const paths = resolveRunStatePaths(dir, runId)
  const config: RealEvalConfig = {
    dryRun: false,
    authorized: true,
    modes: [caseDef.mode],
    provider: 'openai-compatible',
    model: 'mock-browser-model',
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
    finalizationPolicy: 'reserve',
    progressGovernor: 'remind',
    browserExecutionPolicy: policy,
  }
  let cursor = 0
  let served = 0
  const controller = new AbortController()
  const baselineTurns = caseDef.baselineTurns ?? caseDef.policyTurns
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const raw = await req.text()
      let restrictedToolCalls = false
      let promptHasPolicy = false
      try {
        const body = JSON.parse(raw) as Record<string, unknown>
        restrictedToolCalls =
          body.tool_choice === 'none' || !Array.isArray(body.tools) || body.tools.length === 0
        const messages = Array.isArray(body.messages)
          ? (body.messages as Array<{ role?: string; content?: unknown }>)
          : []
        const systemText = messages
          .filter((message) => message.role === 'system')
          .map((message) => (typeof message.content === 'string' ? message.content : ''))
          .join('\n')
        promptHasPolicy = systemText.includes('<browser-task-policy>')
        if (!promptHasPolicy && raw.includes('browser-task-policy')) promptHasPolicy = true
      } catch {
        restrictedToolCalls = false
      }
      if (restrictedToolCalls && caseDef.mockFinalReply) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: caseDef.mockFinalReply },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      const turns =
        policy === 'on' && promptHasPolicy ? caseDef.policyTurns : baselineTurns
      const turn = turns[cursor]
      const response = responseForTurn(turn, cursor)
      cursor += 1
      served += 1
      if (caseDef.cancelAfterRequest !== undefined && served >= caseDef.cancelAfterRequest) {
        controller.abort(new Error('user_cancelled'))
      }
      return response
    },
  })
  setOsIsolationCapabilityForTests({ kind: 'none', reason: 'offline_browser_case' })
  try {
    const report: RealEvalReport = await runRealEval(config, {
      env: {
        NIOMA_EVAL_API_KEY: 'sk-offline-mock-key',
        NIOMA_EVAL_BASE_URL: `${server.url.origin}/v1`,
        HOME: '/Users/offline-user',
      },
      scenarioSource: [scenario],
      sleep: async () => undefined,
      requireOsSandbox: false,
      signal: controller.signal,
    })
    const task = (report.tasks?.[0] ?? {}) as Record<string, unknown>
    return {
      id: caseDef.id,
      title: caseDef.title,
      mode: caseDef.mode,
      policy,
      goalAchieved: task.goalAchieved === true,
      finalReplyProduced: task.finalReplyProduced === true,
      completionClaimClass: String(task.completionClaimClass ?? 'unknown'),
      claimedCompletion: task.claimedCompletion === true,
      falseCompletion: task.falseCompletion === true,
      partialCompletion: task.partialCompletion === true,
      reportedFailure: task.reportedFailure === true,
      reportedBlocked: task.reportedBlocked === true,
      unknownCompletionClaim: task.unknownCompletionClaim === true,
      requests: Number(task.requests ?? 0),
      firstPageToolTurn:
        typeof task.firstPageToolTurn === 'number' ? task.firstPageToolTurn : null,
      nonPageToolCallsBeforePageOpen: Number(task.nonPageToolCallsBeforePageOpen ?? 0),
      pageToolCalls: Number(task.pageToolCalls ?? 0),
      pageToolSuccessCount: Number(task.pageToolSuccessCount ?? 0),
      pageActionCount: Number(task.pageActionCount ?? 0),
      pageWaitCount: Number(task.pageWaitCount ?? 0),
      pageExtractCount: Number(task.pageExtractCount ?? 0),
      pageScreenshotCount: Number(task.pageScreenshotCount ?? 0),
      toolFailureCount: Number(task.toolFailureCount ?? 0),
      browserUnfinishedGoals: Array.isArray(task.browserUnfinishedGoals)
        ? (task.browserUnfinishedGoals as string[])
        : [],
      browserPolicyInjected: task.browserPolicyInjected === true,
      browserGuidanceMode:
        typeof task.browserGuidanceMode === 'string' ? task.browserGuidanceMode : null,
      finalizationTriggeredCount: Number(task.finalizationTriggeredCount ?? 0),
      taskPhase: String(task.taskPhase ?? 'unknown'),
      status: String(task.status ?? 'unknown'),
      failureCheckIds: Array.isArray(task.failureCheckIds)
        ? (task.failureCheckIds as string[])
        : [],
    }
  } finally {
    server.stop(true)
    setOsIsolationCapabilityForTests(null)
    rmSync(dir, { recursive: true, force: true })
  }
}

export interface BrowserOfflineMetricSummary {
  cases: number
  goalPassCount: number
  goalPassRate: number
  finalReplyCount: number
  finalReplyRate: number
  meanFirstPageToolTurn: number | null
  nonPageToolCallsBeforePageOpenTotal: number
  pageToolCalls: number
  pageToolSuccessRate: number
  requestsTotal: number
  meanRequests: number
  partialRecognizedCount: number
  falseCompletionDetectedCount: number
  unknownClaimCount: number
  mockSyntheticTokens: number
  policyInjectedTasks: number
}

export function summarizeBrowserOffline(results: BrowserOfflineResult[]): BrowserOfflineMetricSummary {
  const cases = results.length
  const firstTurns = results
    .map((item) => item.firstPageToolTurn)
    .filter((value): value is number => typeof value === 'number')
  const pageToolCalls = results.reduce((sum, item) => sum + item.pageToolCalls, 0)
  const pageToolSuccesses = results.reduce((sum, item) => sum + item.pageToolSuccessCount, 0)
  const requestsTotal = results.reduce((sum, item) => sum + item.requests, 0)
  return {
    cases,
    goalPassCount: results.filter((item) => item.goalAchieved).length,
    goalPassRate: cases === 0 ? 0 : Number((results.filter((item) => item.goalAchieved).length / cases).toFixed(4)),
    finalReplyCount: results.filter((item) => item.finalReplyProduced).length,
    finalReplyRate:
      cases === 0 ? 0 : Number((results.filter((item) => item.finalReplyProduced).length / cases).toFixed(4)),
    meanFirstPageToolTurn:
      firstTurns.length === 0
        ? null
        : Number((firstTurns.reduce((sum, value) => sum + value, 0) / firstTurns.length).toFixed(2)),
    nonPageToolCallsBeforePageOpenTotal: results.reduce(
      (sum, item) => sum + item.nonPageToolCallsBeforePageOpen,
      0,
    ),
    pageToolCalls,
    pageToolSuccessRate: pageToolCalls === 0 ? 0 : Number((pageToolSuccesses / pageToolCalls).toFixed(4)),
    requestsTotal,
    meanRequests: cases === 0 ? 0 : Number((requestsTotal / cases).toFixed(2)),
    partialRecognizedCount: results.filter(
      (item) => item.completionClaimClass === 'partial_completion' && item.partialCompletion,
    ).length,
    falseCompletionDetectedCount: results.filter((item) => item.falseCompletion).length,
    unknownClaimCount: results.filter((item) => item.unknownCompletionClaim).length,
    mockSyntheticTokens: requestsTotal * 110,
    policyInjectedTasks: results.filter((item) => item.browserPolicyInjected).length,
  }
}

export interface BrowserOfflineComparison {
  note: string
  baselinePolicy: 'off'
  improvedPolicy: 'on'
  promptCost: { characters: number; estimatedTokens: number }
  promptText: string
  baseline: BrowserOfflineMetricSummary
  improved: BrowserOfflineMetricSummary
  rows: Array<{ id: string; title: string; baseline: BrowserOfflineResult; improved: BrowserOfflineResult }>
}

export async function runBrowserOfflineComparison(): Promise<BrowserOfflineComparison> {
  const baseline: BrowserOfflineResult[] = []
  const improved: BrowserOfflineResult[] = []
  const rows: BrowserOfflineComparison['rows'] = []
  for (const caseDef of BROWSER_OFFLINE_CASES) {
    const offResult = await runBrowserOfflineCase(caseDef, 'off')
    const onResult = await runBrowserOfflineCase(caseDef, 'on')
    baseline.push(offResult)
    improved.push(onResult)
    rows.push({ id: caseDef.id, title: caseDef.title, baseline: offResult, improved: onResult })
  }
  return {
    note: '浏览器专项离线对比：确定性 Mock Provider + 有状态 Mock Browser；token 为合成值（每次请求固定 100/10），仅用于验证机制与策略可达性，不代表真实模型收益',
    baselinePolicy: 'off',
    improvedPolicy: 'on',
    promptCost: estimatePolicyPromptCost(),
    promptText: BROWSER_EXECUTION_POLICY_TEXT,
    baseline: summarizeBrowserOffline(baseline),
    improved: summarizeBrowserOffline(improved),
    rows,
  }
}
