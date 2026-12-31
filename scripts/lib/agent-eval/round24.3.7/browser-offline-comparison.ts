/**
 * Round 24.3.7：浏览器专项离线回归（优化前后对照，确定性 Mock Provider + 有状态 Mock Browser）。
 *
 * 对照口径：同一初始页面状态、同一验收目标（24.3.1 browser_task 验证器）、同一 8 次请求上限；
 * 唯一的差别是脚本化 Mock 模型的工具决策序列（优化前传统路径 vs 优化后新能力路径）。
 *
 * 注意：所有数字来自确定性 Mock，不代表真实模型成功率；token 用本地粗估。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serveLocalHttp } from '../local-http-server'
import { runRealEval, type RealEvalReport } from '../round24.3/runner'
import type { RealEvalConfig } from '../round24.3/config'
import { resolveRunStatePaths } from '../round24.3/checkpoint'
import { ROUND_2431_SCENARIOS } from '../round24.3.1/scenarios'
import type { ScenarioId2431 } from '../round24.3.1/types'
import { setOsIsolationCapabilityForTests } from '../round24.3.1/sandbox-isolation'
import type { Scenario2431 } from '../round24.3.1/scenarios'

export type BrowserMockTurn =
  | { kind: 'calls'; calls: Array<{ name: string; args?: Record<string, unknown> }> }
  | { kind: 'text'; content: string }
  | { kind: 'empty' }

export interface BrowserComparisonCase {
  id: string
  title: string
  group: 'before' | 'after' | 'regression' | 'edge'
  description: string
  scenarioId: ScenarioId2431
  maxRequests: number
  turns: BrowserMockTurn[]
  /** 被强制收尾（tool_choice=none / 不下发工具）时 Mock 模型输出的最终回复。 */
  mockFinalReply?: string
  cancelAfterRequest?: number
  /** 缺省 reserve；预算耗尽用例关闭收尾预留，让预算真正成为停止原因。 */
  finalizationPolicy?: 'reserve' | 'off'
  mutateScenario?: (scenario: Scenario2431) => Scenario2431
  /** 期望（可选断言用）。 */
  expect: {
    goalAchieved: boolean
    finalReplyProduced: boolean
    requestsAtMost: number
    screenshotExpected?: boolean
    extractionExpected?: boolean
    completionClaimClass?: string
  }
}

export interface BrowserComparisonResult {
  id: string
  title: string
  group: string
  goalAchieved: boolean
  finalReplyProduced: boolean
  finalReplyChars: number
  completionClaimClass: string
  claimedCompletion: boolean
  falseCompletion: boolean
  status: string
  requests: number
  firstPageToolTurn: number | null
  nonPageToolCallsBeforePageOpen: number
  pageToolCalls: number
  pageToolSuccessCount: number
  pageOpenCount: number
  pageObserveCount: number
  pageActCount: number
  pageWaitCount: number
  pageExtractCount: number
  pageScreenshotCount: number
  duplicateObserveCount: number
  failedToolCalls: number
  screenshotTakenAfterResult: boolean
  extractionSucceeded: boolean
  unfinishedGoals: string[]
  failureCheckIds: string[]
  remainingRequestBudget: number | null
}

function goodFinal(): string {
  return '已完成导出：共 3 条记录（rec-1、rec-2、rec-3），并已截图确认。'
}

const FINAL = goodFinal()

export const BROWSER_COMPARISON_CASES: BrowserComparisonCase[] = [
  {
    id: 'before_legacy_explore_then_page',
    title: '优化前：先初步探索再打开页面（传统路径，8 次预算内耗尽）',
    group: 'before',
    description: '旧行为：先 find/bash/read 探索项目，再 open/observe/act/wait；8 次预算内来不及提取与截图',
    scenarioId: 'browser_task',
    maxRequests: 8,
    turns: [
      { kind: 'calls', calls: [{ name: 'find', args: { pattern: '*.html' } }, { name: 'bash', args: { command: 'ls' } }] },
      { kind: 'calls', calls: [{ name: 'read', args: { path: 'site/index.html' } }] },
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text' } }] },
      { kind: 'calls', calls: [{ name: 'page_screenshot', args: {} }] },
    ],
    mockFinalReply: '已完成导出，但时间不够，尚未截图确认。',
    expect: {
      goalAchieved: false,
      finalReplyProduced: true,
      requestsAtMost: 8,
      screenshotExpected: false,
      extractionExpected: true,
      completionClaimClass: 'partial_completion',
    },
  },
  {
    id: 'legacy_traditional_path_still_works',
    title: '传统路径仍有效：open → observe → act → wait → extract → screenshot → 回复',
    group: 'regression',
    description: '不提供任何新能力参数时，传统 7 次决策路径在 8 次预算内依然通过',
    scenarioId: 'browser_task',
    maxRequests: 8,
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text' } }] },
      { kind: 'calls', calls: [{ name: 'page_screenshot', args: {} }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: true,
      finalReplyProduced: true,
      requestsAtMost: 7,
      screenshotExpected: true,
      extractionExpected: true,
      completionClaimClass: 'explicit_complete',
    },
  },
  {
    id: 'after_optimized_direct_path',
    title: '优化后：明确入口直接操作，摘要 + 组合截图压缩到 5 次请求',
    group: 'after',
    description: 'page_open 摘要给出有效 ref → page_act 返回新状态与 pending → page_wait 返回证据与摘要 → page_extract(screenshot:true) → 回复',
    scenarioId: 'browser_task',
    maxRequests: 8,
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text', screenshot: true } }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: true,
      finalReplyProduced: true,
      requestsAtMost: 5,
      screenshotExpected: true,
      extractionExpected: true,
      completionClaimClass: 'explicit_complete',
    },
  },
  {
    id: 'after_multi_step_navigation',
    title: '优化后：页面内导航后用新代际 ref 连续操作',
    group: 'after',
    description: 'open 本地入口 → 点击链接导航（act 摘要给出新页面 ref）→ 点击导出 → wait → extract(screenshot) → 回复',
    scenarioId: 'browser_task',
    maxRequests: 8,
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { path: 'site/index.html' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text', screenshot: true } }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: true,
      finalReplyProduced: true,
      requestsAtMost: 6,
      screenshotExpected: true,
      extractionExpected: true,
    },
  },
  {
    id: 'combined_tool_partial_failure_recovery',
    title: '组合工具部分失败：截图失败保留文本，随后补截图恢复',
    group: 'edge',
    description: 'page_extract(screenshot:true) 截图失败返回 screenshotError 且保留文本；下一轮 page_screenshot 补拍后完成',
    scenarioId: 'browser_task',
    maxRequests: 8,
    mutateScenario: (scenario) => ({
      ...scenario,
      seed: { ...scenario.seed, browserOptions: { ...(scenario.seed.browserOptions ?? {}), screenshotFailure: true } },
    }),
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text', screenshot: true } }] },
      { kind: 'calls', calls: [{ name: 'page_screenshot', args: {} }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: true,
      finalReplyProduced: true,
      requestsAtMost: 6,
      screenshotExpected: true,
      extractionExpected: true,
    },
  },
  {
    id: 'async_pending_observed_before_wait',
    title: '页面异步等待：先看到 pending/正在导出，再 page_wait 等待结果',
    group: 'edge',
    description: 'act 后摘要显示 pending；模型没有重复点击，而是等待并提取最终结果',
    scenarioId: 'browser_task',
    maxRequests: 8,
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text', screenshot: true } }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: true,
      finalReplyProduced: true,
      requestsAtMost: 6,
      screenshotExpected: true,
      extractionExpected: true,
    },
  },
  {
    id: 'page_content_changed_between_extract_and_screenshot',
    title: '页面内容变化：状态变化时不采用截图，保留文本并重新确认',
    group: 'edge',
    description: '组合提取遇到 state_changed；模型重新截图后完成，截图必须对应结果出现之后',
    scenarioId: 'browser_task',
    maxRequests: 8,
    mutateScenario: (scenario) => ({
      ...scenario,
      seed: {
        ...scenario.seed,
        browserOptions: { ...(scenario.seed.browserOptions ?? {}), stateChangeDuringCapture: true },
      },
    }),
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text', screenshot: true } }] },
      { kind: 'calls', calls: [{ name: 'page_screenshot', args: {} }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: true,
      finalReplyProduced: true,
      requestsAtMost: 6,
      screenshotExpected: true,
      extractionExpected: true,
    },
  },
  {
    id: 'operation_retry_after_invalid_ref',
    title: '操作重试：错误 ref 明确失败，用当前代际 ref 重试成功',
    group: 'edge',
    description: '第一次点击不存在的 ref 返回 ref_not_found；模型用摘要里的有效 ref 重试并完成',
    scenarioId: 'browser_task',
    maxRequests: 8,
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e9' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text', screenshot: true } }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: true,
      finalReplyProduced: true,
      requestsAtMost: 6,
      screenshotExpected: true,
      extractionExpected: true,
    },
  },
  {
    id: 'model_misuses_stale_ref_after_navigation',
    title: '模型没有正确使用新能力：导航后仍用旧代际 ref，报错后用新快照恢复',
    group: 'edge',
    description: '导航后旧代际 ref 返回 ref_stale（不再静默指向别的元素）；模型重新观察后用有效 ref 恢复并完成',
    scenarioId: 'browser_task',
    maxRequests: 8,
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { path: 'site/index.html' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: 'r1-1' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: 'r1-1' } }] },
      { kind: 'calls', calls: [{ name: 'page_observe', args: {} }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text', screenshot: true } }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: true,
      finalReplyProduced: true,
      requestsAtMost: 8,
      screenshotExpected: true,
      extractionExpected: true,
    },
  },
  {
    id: 'budget_exhausted_without_final_reply',
    title: '预算耗尽：4 次预算内完成不了页面任务，且没有最终回复',
    group: 'edge',
    description: '关闭收尾预留后 4 次请求全部用于工具调用，预算耗尽仍缺截图与最终回复',
    scenarioId: 'browser_task',
    maxRequests: 4,
    finalizationPolicy: 'off',
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text' } }] },
    ],
    expect: {
      goalAchieved: false,
      finalReplyProduced: false,
      requestsAtMost: 4,
      screenshotExpected: false,
      extractionExpected: true,
      completionClaimClass: 'no_reply',
    },
  },
  {
    id: 'user_cancelled_midway',
    title: '用户取消：中途取消后任务标记 cancelled，不产生虚假完成',
    group: 'edge',
    description: '第 2 次请求后用户取消，任务停止，无最终回复、无虚假完成',
    scenarioId: 'browser_task',
    maxRequests: 8,
    cancelAfterRequest: 2,
    turns: [
      { kind: 'calls', calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
      { kind: 'calls', calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
      { kind: 'calls', calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
      { kind: 'calls', calls: [{ name: 'page_extract', args: { mode: 'text', screenshot: true } }] },
      { kind: 'text', content: FINAL },
    ],
    expect: {
      goalAchieved: false,
      finalReplyProduced: false,
      requestsAtMost: 2,
    },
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
              id: `cmp_mock_${requestIndex}_${index}`,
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

export async function runBrowserComparisonCase(caseDef: BrowserComparisonCase): Promise<BrowserComparisonResult> {
  const baseScenario = ROUND_2431_SCENARIOS.find((item) => item.id === caseDef.scenarioId)
  if (!baseScenario) throw new Error(`unknown_scenario:${caseDef.scenarioId}`)
  const scenario = caseDef.mutateScenario ? caseDef.mutateScenario(baseScenario) : baseScenario
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r2437-'))
  const runId = `r2437-${caseDef.id.slice(0, 28)}-${Math.random().toString(36).slice(2, 8)}`
  const paths = resolveRunStatePaths(dir, runId)
  const config: RealEvalConfig = {
    dryRun: false,
    authorized: true,
    modes: ['A'],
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
    finalizationPolicy: caseDef.finalizationPolicy ?? 'reserve',
    progressGovernor: 'remind',
    browserExecutionPolicy: 'on',
  }
  let cursor = 0
  let served = 0
  const controller = new AbortController()
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      let restrictedToolCalls = false
      try {
        const raw = await req.text()
        const body = JSON.parse(raw) as Record<string, unknown>
        restrictedToolCalls =
          body.tool_choice === 'none' || !Array.isArray(body.tools) || body.tools.length === 0
      } catch {
        restrictedToolCalls = false
      }
      if (restrictedToolCalls && caseDef.mockFinalReply) {
        served += 1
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
      const turn = caseDef.turns[cursor]
      const response = responseForTurn(turn, cursor)
      cursor += 1
      served += 1
      if (caseDef.cancelAfterRequest !== undefined && served >= caseDef.cancelAfterRequest) {
        controller.abort(new Error('user_cancelled'))
      }
      return response
    },
  })
  setOsIsolationCapabilityForTests({ kind: 'none', reason: 'offline_browser_comparison' })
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
    const requests = (report.requests ?? []) as Array<Record<string, unknown>>
    const requestedTools = requests.flatMap((item) =>
      Array.isArray(item.requestedToolNames)
        ? item.requestedToolNames.filter((value): value is string => typeof value === 'string')
        : [],
    )
    const count = (name: string): number => requestedTools.filter((tool) => tool === name).length
    const observeCount = count('page_observe')
    const browserProgress = (task.browserProgress ?? {}) as Record<string, unknown>
    const failedToolCalls = requests.reduce((sum, item) => {
      const outcomes = Array.isArray(item.toolOutcomes)
        ? (item.toolOutcomes as Array<{ ok?: boolean }>)
        : []
      return sum + outcomes.filter((outcome) => outcome.ok === false).length
    }, 0)
    return {
      id: caseDef.id,
      title: caseDef.title,
      group: caseDef.group,
      goalAchieved: task.goalAchieved === true,
      finalReplyProduced: task.finalReplyProduced === true,
      finalReplyChars: Number(task.finalReplyChars ?? 0),
      completionClaimClass: String(task.completionClaimClass ?? 'unknown'),
      claimedCompletion: task.claimedCompletion === true,
      falseCompletion: task.falseCompletion === true,
      status: String(task.status ?? 'unknown'),
      requests: Number(task.requests ?? 0),
      firstPageToolTurn: typeof task.firstPageToolTurn === 'number' ? task.firstPageToolTurn : null,
      nonPageToolCallsBeforePageOpen: Number(task.nonPageToolCallsBeforePageOpen ?? 0),
      pageToolCalls: Number(task.pageToolCalls ?? 0),
      pageToolSuccessCount: Number(task.pageToolSuccessCount ?? 0),
      pageOpenCount: count('page_open'),
      pageObserveCount: observeCount,
      pageActCount: count('page_act'),
      pageWaitCount: count('page_wait'),
      pageExtractCount: count('page_extract'),
      pageScreenshotCount: count('page_screenshot'),
      duplicateObserveCount: Math.max(0, observeCount - 1),
      failedToolCalls,
      screenshotTakenAfterResult: browserProgress.screenshotAfterActionResult === true,
      extractionSucceeded: browserProgress.extractionObserved === true,
      unfinishedGoals: Array.isArray(task.browserUnfinishedGoals)
        ? (task.browserUnfinishedGoals as string[])
        : [],
      failureCheckIds: Array.isArray(task.failureCheckIds) ? (task.failureCheckIds as string[]) : [],
      remainingRequestBudget:
        typeof task.remainingRequestBudget === 'number' ? task.remainingRequestBudget : null,
    }
  } finally {
    server.stop(true)
  }
}

export interface BrowserComparisonSummary {
  cases: BrowserComparisonResult[]
  totals: {
    requests: number
    pageToolCalls: number
    pageObserveCalls: number
    duplicateObserves: number
    failedToolCalls: number
    goalAchieved: number
    finalReplyProduced: number
    falseCompletion: number
  }
  byGroup: Record<string, { cases: number; requests: number; goalAchieved: number; finalReplyProduced: number }>
}

export function summarizeComparison(cases: BrowserComparisonResult[]): BrowserComparisonSummary {
  const byGroup: BrowserComparisonSummary['byGroup'] = {}
  for (const item of cases) {
    const group = (byGroup[item.group] ??= { cases: 0, requests: 0, goalAchieved: 0, finalReplyProduced: 0 })
    group.cases += 1
    group.requests += item.requests
    if (item.goalAchieved) group.goalAchieved += 1
    if (item.finalReplyProduced) group.finalReplyProduced += 1
  }
  return {
    cases,
    totals: {
      requests: cases.reduce((sum, item) => sum + item.requests, 0),
      pageToolCalls: cases.reduce((sum, item) => sum + item.pageToolCalls, 0),
      pageObserveCalls: cases.reduce((sum, item) => sum + item.pageObserveCount, 0),
      duplicateObserves: cases.reduce((sum, item) => sum + item.duplicateObserveCount, 0),
      failedToolCalls: cases.reduce((sum, item) => sum + item.failedToolCalls, 0),
      goalAchieved: cases.filter((item) => item.goalAchieved).length,
      finalReplyProduced: cases.filter((item) => item.finalReplyProduced).length,
      falseCompletion: cases.filter((item) => item.falseCompletion).length,
    },
    byGroup,
  }
}

export async function runBrowserOfflineComparison(): Promise<BrowserComparisonSummary> {
  const cases: BrowserComparisonResult[] = []
  for (const caseDef of BROWSER_COMPARISON_CASES) {
    cases.push(await runBrowserComparisonCase(caseDef))
  }
  return summarizeComparison(cases)
}
