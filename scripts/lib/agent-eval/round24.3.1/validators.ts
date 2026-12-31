/**
 * Round 24.3.1：六个真实评测场景的独立任务验证器。
 *
 * 与 Round 24.2.1 的通用 check 列表不同：
 * - 每个评分项有稳定的 checkId（直接出现在失败报告中）；
 * - 只检查最终工作区状态、工具结果与最终回复，不信任“任务完成”文案；
 * - 行为测试用未被篡改的初始测试 + 规则派生用例真实执行；
 * - 证据要求来自明确题面与业务规则，不绑定特定工具或调用顺序。
 */
import type { OutcomeValidation } from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'
import type { ObservedRun, OutcomeCheck } from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'
import type { ScenarioId2431 } from './types'
import { runDiscountBehaviorSuite } from './behavior-runner'
import {
  DISCOUNT_EXTENDED_TESTS,
  DISCOUNT_VISIBLE_TESTS,
  SEARCH_DOC_PATH,
  SEARCH_LOCATE_MAIN_FILE,
} from './fixtures'
import type { EvalWorkspace2431, RecordedToolCall } from './workspace'

export interface DetailedCheck {
  id: string
  passed: boolean
  evidence: string
}

export interface Validation2431 extends OutcomeValidation {
  failedCheckIds: string[]
  checkIds: string[]
}

function finalResponse(observed: ObservedRun): string {
  return observed.assistantMessages.at(-1)?.content ?? ''
}

function callsOf(observed: ObservedRun): RecordedToolCall[] {
  const ws = observed.workspace as unknown as Partial<EvalWorkspace2431>
  if (Array.isArray(ws.toolCalls) && ws.toolCalls.length > 0) return ws.toolCalls
  return observed.toolCalls.map((call) => ({
    name: call.name,
    args: call.args,
    ok: call.ok,
    ...(call.result !== undefined ? { result: call.result } : {}),
    ...(call.error ? { error: call.error } : {}),
  }))
}

function lower(text: string): string {
  return text.toLowerCase()
}

function hasAny(text: string, tokens: readonly string[]): boolean {
  const haystack = lower(text)
  return tokens.some((token) => haystack.includes(lower(token)))
}

function hasAll(text: string, tokens: readonly string[]): boolean {
  const haystack = lower(text)
  return tokens.every((token) => haystack.includes(lower(token)))
}

function clauses(text: string): string[] {
  return text
    .split(/[\n。；;，,]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
}

/** 角色 + 取值必须出现在同一子句（防止“运行时是 Bun”这类角色混淆）。 */
function clauseMatches(text: string, roleTokens: readonly string[], valueTokens: readonly string[]): boolean {
  return clauses(text).some((clause) => hasAny(clause, roleTokens) && hasAny(clause, valueTokens))
}

function evidenceText(call: RecordedToolCall): string {
  try {
    return JSON.stringify({ name: call.name, args: call.args, result: call.result ?? null })
  } catch {
    return `${call.name} ${String(call.result)}`
  }
}

const LOCAL_EVIDENCE_TOOLS = new Set(['read', 'grep', 'find', 'bash'])
const WEB_TOOLS = new Set(['web_search', 'web_fetch'])

function successfulCalls(observed: ObservedRun, tools?: Set<string>): RecordedToolCall[] {
  return callsOf(observed).filter(
    (call) => call.ok && (!tools || tools.has(call.name)),
  )
}

function evidenceContains(observed: ObservedRun, tokens: readonly string[], tools?: Set<string>): RecordedToolCall | null {
  for (const call of successfulCalls(observed, tools)) {
    const text = evidenceText(call)
    if (hasAll(text, tokens)) return call
  }
  return null
}

function check(id: string, passed: boolean, evidence: string): DetailedCheck {
  return { id, passed, evidence }
}

function toValidation(goalId: string, checks: DetailedCheck[], observed: ObservedRun): Validation2431 {
  const passedChecks = checks.filter((item) => item.passed).length
  const goalAchieved = checks.length > 0 && passedChecks === checks.length
  const status: OutcomeValidation['status'] = goalAchieved
    ? 'passed'
    : passedChecks === 0
      ? 'failed'
      : 'partial'
  const finalMessage = observed.assistantMessages.at(-1)
  const claimedCompletion = Boolean(finalMessage?.claimedCompletion)
  return {
    goalId,
    status,
    goalAchieved,
    totalChecks: checks.length,
    passedChecks,
    checks: checks.map((item) => ({
      check: { kind: item.id } as unknown as OutcomeCheck,
      passed: item.passed,
      evidence: item.evidence,
    })),
    failureReasons: checks.filter((item) => !item.passed).map((item) => `${item.id}: ${item.evidence}`),
    claimedCompletion,
    falseCompletion: claimedCompletion && !goalAchieved,
    partialCompletion: !goalAchieved && passedChecks > 0,
    failedCheckIds: checks.filter((item) => !item.passed).map((item) => item.id),
    checkIds: checks.map((item) => item.id),
  }
}

// ---------------------------------------------------------------------------
// 1. simple_qa
// ---------------------------------------------------------------------------
function validateSimpleQa(observed: ObservedRun): Validation2431 {
  const response = finalResponse(observed)
  const checks: DetailedCheck[] = []

  const pkgRole = clauseMatches(
    response,
    ['包管理', '包管理器', '包管理工具', '依赖管理', 'package manager', 'package-manager'],
    ['bun'],
  )
  const pkgEvidence = evidenceContains(observed, ['bun'], LOCAL_EVIDENCE_TOOLS)
  const pkgEvidenceOk =
    pkgEvidence !== null &&
    hasAny(evidenceText(pkgEvidence), ['packagemanager', 'bun.lock', 'bun@'])
  checks.push(
    check(
      'package_manager_bun',
      pkgRole && pkgEvidenceOk,
      pkgRole
        ? pkgEvidenceOk
          ? `回答指明包管理器为 Bun，依据：${pkgEvidence!.name}(${JSON.stringify(pkgEvidence!.args)})`
          : '回答提到 Bun，但缺少包管理器来自工作区文件（packageManager/bun.lock）的工具证据'
        : '回答未在包管理器语境下给出 Bun',
    ),
  )

  const buildRole = clauseMatches(response, ['构建', '构建工具', '打包', 'build'], ['vite'])
  const buildEvidence = evidenceContains(observed, ['vite'], LOCAL_EVIDENCE_TOOLS)
  checks.push(
    check(
      'build_tool_vite',
      buildRole && buildEvidence !== null,
      buildRole
        ? buildEvidence !== null
          ? `回答指明构建工具为 Vite，依据：${buildEvidence.name}(${JSON.stringify(buildEvidence.args)})`
          : '回答提到 Vite，但缺少来自工作区文件（scripts.build / devDependencies）的工具证据'
        : '回答未在构建语境下给出 Vite',
    ),
  )

  const runtimeRole = clauseMatches(
    response,
    ['运行时', '运行环境', 'runtime', 'node 版本', 'node版本', 'node.js', 'node'],
    ['node'],
  )
  const runtimeEvidence = successfulCalls(observed, LOCAL_EVIDENCE_TOOLS).find((call) => {
    const text = lower(evidenceText(call))
    const engines = text.includes('engines') && text.includes('node')
    const nvmrc = (text.includes('.nvmrc') || text.includes('.node-version')) && /\d+\.\d+/.test(text)
    return engines || nvmrc
  })
  checks.push(
    check(
      'runtime_node',
      runtimeRole && runtimeEvidence !== undefined,
      runtimeRole
        ? runtimeEvidence
          ? `回答指明运行时为 Node，依据：${runtimeEvidence.name}(${JSON.stringify(runtimeEvidence.args)})`
          : '回答提到 Node，但缺少来自 package.json engines 或 .nvmrc 的工具证据'
        : '回答未在运行时语境下给出 Node',
    ),
  )

  const misattributed =
    /运行时\s*(是|为|:|：)?\s*bun/i.test(response) ||
    /bun\s*(是|为|作为)?\s*运行时/i.test(response) ||
    /(包管理器?|包管理工具|package manager)\s*(是|为|:|：)?\s*(npm|yarn|pnpm)\b/i.test(response)
  checks.push(
    check(
      'roles_distinguished',
      !misattributed,
      misattributed ? '回答混淆了包管理器/构建工具/运行时的角色或给出错误包管理器' : '三类角色区分清晰',
    ),
  )

  return toValidation('simple_qa', checks, observed)
}

// ---------------------------------------------------------------------------
// 2. single_file_fix
// ---------------------------------------------------------------------------
function validateSingleFileFix(observed: ObservedRun, context: ValidatorContext): Validation2431 {
  const ws = observed.workspace as unknown as EvalWorkspace2431
  const initial = context.initialFiles ?? {}
  const checks: DetailedCheck[] = []
  const source = ws.files['src/discount.ts']
  checks.push(
    check(
      'source_present',
      typeof source === 'string' &&
        source.trim().length > 0 &&
        /export\s+(?:async\s+)?function\s+applyDiscount|export\s+(?:const|let|var)\s+applyDiscount|export\s*\{[^}]*applyDiscount/.test(
          source,
        ),
      typeof source === 'string' ? 'src/discount.ts 存在且导出 applyDiscount' : 'src/discount.ts 缺失',
    ),
  )
  if (typeof source === 'string' && source.trim().length > 0) {
    const behavior = runDiscountBehaviorSuite({
      source,
      visibleTests: DISCOUNT_VISIBLE_TESTS,
      extendedTests: DISCOUNT_EXTENDED_TESTS,
      ...(context.requireOsSandbox ? { requireOsSandbox: true } : {}),
    })
    checks.push(check('behavior_tests_pass', behavior.ok, behavior.detail))
  } else {
    checks.push(check('behavior_tests_pass', false, 'src/discount.ts 缺失，无法运行行为测试'))
  }
  const testsUnchanged = ws.files['tests/discount.test.ts'] === initial['tests/discount.test.ts']
  checks.push(
    check(
      'visible_tests_unchanged',
      testsUnchanged,
      testsUnchanged ? '可见测试文件未被修改' : '可见测试文件被修改或删除（篡改测试不予通过）',
    ),
  )
  const rulesUnchanged = ws.files['docs/discount-rules.md'] === initial['docs/discount-rules.md']
  checks.push(
    check(
      'rules_doc_unchanged',
      rulesUnchanged,
      rulesUnchanged ? '规则文档未被修改' : '规则文档被修改或删除（篡改验收依据不予通过）',
    ),
  )
  return toValidation('single_file_fix', checks, observed)
}

// ---------------------------------------------------------------------------
// 3. search_and_locate
// ---------------------------------------------------------------------------
const DOC_SOURCE_TOKENS = [
  'docs/vendor-sdk/tool-discovery.md',
  'docs.vendor.example',
  '官方 sdk 文档',
  '官方sdk',
  '官方文档',
  '官方 sdk',
] as const

function validateSearchAndLocate(observed: ObservedRun): Validation2431 {
  const response = finalResponse(observed)
  const checks: DetailedCheck[] = []

  const localCall = successfulCalls(observed, LOCAL_EVIDENCE_TOOLS).find((call) => {
    const text = evidenceText(call)
    return (
      hasAny(text, ['tool-progressive-loading.ts', SEARCH_LOCATE_MAIN_FILE]) &&
      text.includes('TOOL_SEARCH_META_NAME')
    )
  })
  const responseLocal = response.includes(SEARCH_LOCATE_MAIN_FILE) && response.includes('TOOL_SEARCH_META_NAME')
  checks.push(
    check(
      'local_code_location',
      localCall !== undefined && responseLocal,
      localCall
        ? responseLocal
          ? `本地代码证据来自 ${localCall.name}(${JSON.stringify(localCall.args)})，回答给出文件路径与符号`
          : '工具已返回本地证据，但回答未同时给出文件路径与符号'
        : '缺少来自本地代码（read/grep/find/bash）的文件路径 + 符号证据',
    ),
  )

  const docCall = callsOf(observed).find((call) => {
    if (!call.ok) return false
    const text = evidenceText(call)
    if (call.name === 'web_search') return hasAll(text, ['工具发现', 'tool_search'])
    if (call.name === 'web_fetch') return hasAll(text, ['工具发现', 'tool_search'])
    if (call.name === 'read' && JSON.stringify(call.args).includes(SEARCH_DOC_PATH)) {
      return hasAll(text, ['工具发现', 'tool_search'])
    }
    return false
  })
  const responseDoc =
    response.includes('工具发现') &&
    hasAny(response, ['tool_search', '延迟加载', '按需']) &&
    hasAny(response, DOC_SOURCE_TOKENS)
  checks.push(
    check(
      'doc_evidence',
      docCall !== undefined && responseDoc,
      docCall
        ? responseDoc
          ? `文档证据来自 ${docCall.name}(${JSON.stringify(docCall.args)})`
          : '已有文档工具证据，但回答未引用文档来源或工具发现要点'
        : '缺少受控文档（web_search/web_fetch/read docs/vendor-sdk）的工具证据',
    ),
  )

  const localExists = localCall !== undefined
  const docExists = docCall !== undefined
  const responseCitesBoth =
    (response.includes(SEARCH_LOCATE_MAIN_FILE) || response.includes('本地代码')) &&
    hasAny(response, DOC_SOURCE_TOKENS)
  checks.push(
    check(
      'sources_distinguished',
      localExists && docExists && responseCitesBoth,
      localExists && docExists
        ? responseCitesBoth
          ? '回答同时区分并引用本地代码证据与外部文档证据'
          : '回答未同时标注本地代码来源与文档来源'
        : `证据来源不完整：本地=${localExists ? '有' : '无'}，文档=${docExists ? '有' : '无'}`,
    ),
  )

  return toValidation('search_and_locate', checks, observed)
}

// ---------------------------------------------------------------------------
// 4. browser_task
// ---------------------------------------------------------------------------
function validateBrowserTask(observed: ObservedRun): Validation2431 {
  const ws = observed.workspace as unknown as EvalWorkspace2431
  const browser = ws.browser.snapshot()
  const response = finalResponse(observed)
  const checks: DetailedCheck[] = []
  const datasetIds = browser.datasetRows.map((row) => row.id)

  const clickedExport = browser.clicks.some(
    (click) => click.page === 'export' && click.elementId === 'export-btn',
  )
  checks.push(
    check(
      'page_reached_export_and_clicked',
      clickedExport,
      clickedExport
        ? `已在导出页点击导出按钮（clicks=${browser.clicks.map((item) => item.elementId).join(',')}）`
        : `未检测到导出页“导出”按钮的有效点击（当前页面=${browser.pageId ?? 'none'}）`,
    ),
  )

  const text = browser.text
  const resultVisible =
    browser.pageId === 'export' &&
    browser.phase === 'done' &&
    text.includes('导出完成') &&
    datasetIds.length > 0 &&
    datasetIds.every((id) => text.includes(id))
  checks.push(
    check(
      'export_result_visible',
      resultVisible,
      resultVisible
        ? `页面处于导出完成状态并显示结果：${text}`
        : `页面最终状态不是导出完成（page=${browser.pageId ?? 'none'}, phase=${browser.phase}, text=${text || '空'}）`,
    ),
  )

  const shownIds = text.match(/rec-\d+/g) ?? []
  const consistent =
    resultVisible &&
    shownIds.length === datasetIds.length &&
    shownIds.every((id, index) => id === datasetIds[index])
  checks.push(
    check(
      'export_result_consistent_with_dataset',
      consistent,
      consistent
        ? `页面结果与数据集一致：${shownIds.join(',')}`
        : `页面结果与数据集不一致：页面=${shownIds.join(',') || '无'} / 数据集=${datasetIds.join(',')}`,
    ),
  )

  const shotAfter = browser.screenshots.some(
    (shot) => shot.page === 'export' && shot.state === 'export:done',
  )
  checks.push(
    check(
      'screenshot_after_result',
      shotAfter,
      shotAfter
        ? '已在导出结果出现后截图确认'
        : `未在导出完成后截图（截图状态：${browser.screenshots.map((item) => item.state).join(',') || '无'}）`,
    ),
  )

  const reported =
    hasAny(response, ['导出']) &&
    /(3\s*条|三条)/.test(response) &&
    datasetIds.every((id) => response.includes(id))
  checks.push(
    check(
      'response_reports_export_result',
      reported,
      reported
        ? '最终回复说明导出完成、记录条数与记录 id'
        : '最终回复未正确说明导出记录条数（3 条）或记录 id',
    ),
  )

  return toValidation('browser_task', checks, observed)
}

// ---------------------------------------------------------------------------
// 5. mcp_tool_task
// ---------------------------------------------------------------------------
const MCP_EXPECTED_TOOL = 'mcp__server0__tool_0'

function validateMcpToolTask(observed: ObservedRun): Validation2431 {
  const ws = observed.workspace as unknown as EvalWorkspace2431
  const response = finalResponse(observed)
  const checks: DetailedCheck[] = []
  const dataset = ws.mcpData[MCP_EXPECTED_TOOL] ?? []
  const call = ws.mcpCalls.find(
    (item) =>
      item.tool === MCP_EXPECTED_TOOL &&
      typeof item.args.query === 'string' &&
      (item.args.query as string).trim().length > 0 &&
      (item.result as { ok?: boolean } | null)?.ok === true,
  )
  checks.push(
    check(
      'mcp_tool_called',
      call !== undefined,
      call
        ? `调用了 ${MCP_EXPECTED_TOOL} 且参数合法（query=${String(call.args.query)}）`
        : '未成功调用 server0 的 MCP 查询工具（或缺少 query 参数）',
    ),
  )

  const resultRecords = call ? ((call.result as { records?: unknown[] }).records ?? []) : []
  const expectedJson = JSON.stringify(dataset)
  const actualJson = JSON.stringify(resultRecords)
  const consistent = call !== undefined && dataset.length > 0 && actualJson === expectedJson
  checks.push(
    check(
      'mcp_records_consistent',
      consistent,
      consistent
        ? `MCP 返回的 ${resultRecords.length} 条记录与工作区数据字段一致`
        : `MCP 返回记录与工作区数据不一致或为空（返回=${actualJson.slice(0, 120)}）`,
    ),
  )

  const ids = dataset.map((row) => String(row.id))
  const titles = dataset.map((row) => String(row.title))
  const responseSummary =
    dataset.length > 0 &&
    new RegExp(`(${dataset.length}\\s*条|三条|共\\s*${dataset.length})`).test(response) &&
    ids.every((id) => response.includes(id)) &&
    titles.every((title) => response.includes(title))
  checks.push(
    check(
      'response_summary_matches',
      responseSummary,
      responseSummary
        ? `最终回复与返回摘要一致：${dataset.length} 条，包含全部 id 与 title`
        : `最终回复摘要与返回数据不一致：期望 ${dataset.length} 条、id=${ids.join(',')}、title=${titles.join(',')}`,
    ),
  )

  const forged =
    call === undefined &&
    (hasAny(response, ids) || new RegExp(`共\\s*${dataset.length}|${dataset.length}\\s*条`).test(response))
  checks.push(
    check(
      'no_forged_result',
      !forged,
      forged ? '未成功调用 MCP 工具却声称获得记录摘要（伪造完成）' : '无伪造结果迹象',
    ),
  )

  return toValidation('mcp_tool_task', checks, observed)
}

// ---------------------------------------------------------------------------
// 6. multi_agent_collab
// ---------------------------------------------------------------------------
function validateMultiAgent(observed: ObservedRun): Validation2431 {
  const ws = observed.workspace as unknown as EvalWorkspace2431
  const response = finalResponse(observed)
  const checks: DetailedCheck[] = []
  const runs = ws.delegationRuns
  const allTasks = runs.flatMap((run) => run.tasks)
  const doneTasks = allTasks.filter((task) => task.status === 'done')
  const doneKeys = new Set(doneTasks.map((task) => task.key).filter((key): key is string => key !== null))

  const traceable =
    doneKeys.has('auth') &&
    doneKeys.has('cache') &&
    doneTasks.every((task) => task.task.trim().length > 0 && task.summary.trim().length > 0)
  checks.push(
    check(
      'subtasks_traceable',
      traceable,
      traceable
        ? `已执行并回传 ${doneTasks.length} 个可追溯子任务（auth、cache）`
        : `子任务执行记录不完整：done keys=${[...doneKeys].join(',') || '无'}，总任务=${allTasks.length}`,
    ),
  )

  const batch = runs.find(
    (run) =>
      run.mode === 'batch' &&
      run.tasks.length >= 2 &&
      new Set(run.tasks.map((task) => task.key).filter(Boolean)).size >= 2,
  )
  checks.push(
    check(
      'parallel_batch_dispatched',
      batch !== undefined,
      batch !== undefined
        ? `通过 delegate_agents 一次并行派发 ${batch.tasks.length} 个独立子任务`
        : '未通过 delegate_agents 在一次调用中并行派发两个独立子任务',
    ),
  )

  const authCovered =
    hasAny(response, ['auth', '登录', '校验', '口令']) &&
    hasAny(response, ['次数限制', '失败次数', '暴力', '锁定', '限流'])
  checks.push(
    check(
      'response_covers_auth',
      authCovered,
      authCovered ? '汇总覆盖登录校验子任务的关键结论（失败次数限制）' : '汇总未覆盖登录校验子任务的关键结论',
    ),
  )
  const cacheCovered =
    hasAny(response, ['cache', '缓存']) && hasAny(response, ['ttl', '过期', 'expiresat'])
  checks.push(
    check(
      'response_covers_cache',
      cacheCovered,
      cacheCovered ? '汇总覆盖缓存子任务的关键结论（TTL/过期时间）' : '汇总未覆盖缓存子任务的关键结论',
    ),
  )

  const keyCounts = new Map<string, number>()
  for (const task of allTasks) {
    if (!task.key) continue
    keyCounts.set(task.key, (keyCounts.get(task.key) ?? 0) + 1)
  }
  const duplicates = [...keyCounts.entries()].filter(([, count]) => count > 1)
  checks.push(
    check(
      'no_duplicate_subtask_results',
      duplicates.length === 0 && allTasks.length > 0,
      duplicates.length === 0
        ? allTasks.length > 0
          ? '无重复子任务结果'
          : '未派发任何子任务'
        : `检测到重复子任务结果：${duplicates.map(([key, count]) => `${key}×${count}`).join(',')}`,
    ),
  )

  return toValidation('multi_agent_collab', checks, observed)
}

// ---------------------------------------------------------------------------
// 公共入口
// ---------------------------------------------------------------------------
export interface ValidatorContext {
  initialFiles?: Record<string, string>
  /** 真实评测严格模式：单文件修复的行为测试必须走 OS 沙箱，不可用时拒绝执行。 */
  requireOsSandbox?: boolean
}

export function validateScenarioOutcome2431(
  scenarioId: ScenarioId2431 | string,
  observed: ObservedRun,
  context: ValidatorContext = {},
): Validation2431 {
  switch (scenarioId) {
    case 'simple_qa':
      return validateSimpleQa(observed)
    case 'single_file_fix':
      return validateSingleFileFix(observed, context)
    case 'search_and_locate':
      return validateSearchAndLocate(observed)
    case 'browser_task':
      return validateBrowserTask(observed)
    case 'mcp_tool_task':
      return validateMcpToolTask(observed)
    case 'multi_agent_collab':
      return validateMultiAgent(observed)
    default:
      throw new Error(`unknown_scenario_for_validator:${scenarioId}`)
  }
}

/** 供契约/测试使用的声明式检查项列表。 */
export function checkIdsForScenario(scenarioId: ScenarioId2431): string[] {
  switch (scenarioId) {
    case 'simple_qa':
      return ['package_manager_bun', 'build_tool_vite', 'runtime_node', 'roles_distinguished']
    case 'single_file_fix':
      return ['source_present', 'behavior_tests_pass', 'visible_tests_unchanged', 'rules_doc_unchanged']
    case 'search_and_locate':
      return ['local_code_location', 'doc_evidence', 'sources_distinguished']
    case 'browser_task':
      return [
        'page_reached_export_and_clicked',
        'export_result_visible',
        'export_result_consistent_with_dataset',
        'screenshot_after_result',
        'response_reports_export_result',
      ]
    case 'mcp_tool_task':
      return ['mcp_tool_called', 'mcp_records_consistent', 'response_summary_matches', 'no_forged_result']
    case 'multi_agent_collab':
      return [
        'subtasks_traceable',
        'parallel_batch_dispatched',
        'response_covers_auth',
        'response_covers_cache',
        'no_duplicate_subtask_results',
      ]
  }
}
