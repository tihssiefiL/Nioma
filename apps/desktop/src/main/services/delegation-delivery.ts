/**
 * 子任务交付验收与交付证据（第十一轮 P1）。
 *
 * 目标：把「运行结束 / 工具成功 / 实际有交付物 / 通过验收 / 未验证 / 部分完成 /
 * 失败 / 取消 / 超时」明确区分开，绝不用运行状态 done 直接等价任务通过。
 *
 * 约束：
 * - 只做确定性、可授权的文件断言：expectedFiles 存在、changedFiles 出现在
 *   子会话变更记录中、requireReadOnly 无修改、宿主配置的自动验收命令结果；
 * - 不执行来自不可信子任务文本的任意命令（验收命令只来自宿主 policy）；
 * - 文件存在性检查只接受项目内相对路径（绝对路径与 ../ 一律判失败，不访问项目外）；
 * - 只读判定依据 ChangeCollector 工具变更记录；bash/shell 直接改文件不在记录内
 *   （保护边界见文档），因此不能宣称只读绝对安全；
 * - 证据不足时返回 unverified，不伪造 verified。
 */

import { existsSync, statSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import type {
  DelegationAcceptance,
  DelegationAcceptanceResult,
  DelegationDelivery,
  DelegationDeliveryStatus,
  DelegationRole,
  TurnOutcomeSummary,
} from '@nioma/protocol'

const ACCEPTANCE_PATH_LIMIT = 50

function normalizeAcceptancePath(projectRoot: string, raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed || isAbsolute(trimmed)) return null
  const resolved = resolve(projectRoot, trimmed)
  const rel = relative(resolve(projectRoot), resolved)
  if (!rel || rel === '..' || rel.startsWith(`..${'/'}`) || rel.startsWith(`..${'\\'}`) || isAbsolute(rel)) {
    return null
  }
  return rel.replace(/\\/g, '/')
}

function normalizeChangePath(projectRoot: string, raw: string): string {
  if (isAbsolute(raw)) {
    const rel = relative(resolve(projectRoot), raw)
    if (rel && !rel.startsWith('..') && !isAbsolute(rel)) return rel.replace(/\\/g, '/')
    return raw.replace(/\\/g, '/')
  }
  return raw.replace(/\\/g, '/')
}

export interface ChildDeliveryInput {
  role: DelegationRole
  acceptance?: DelegationAcceptance
  /** 子会话运行终态（run.finished.status）。 */
  runStatus: 'done' | 'failed' | 'stopped'
  /** 宿主判定后的委派状态（超时/取消）。 */
  settledStatus: 'done' | 'failed' | 'stopped' | 'timeout' | 'blocked'
  outcome?: TurnOutcomeSummary
  output: string
  /** 实际变更文件（来自 run.finished.changes）。 */
  changes: ReadonlyArray<{ path: string }>
  projectRoot: string
  truncated: boolean
  diagnostic?: string
}

export function evaluateAcceptance(options: {
  acceptance?: DelegationAcceptance
  role: DelegationRole
  changes: ReadonlyArray<{ path: string }>
  projectRoot: string
  verification: TurnOutcomeSummary['verification']
  output: string
}): DelegationAcceptanceResult {
  const { acceptance, role, changes, projectRoot, verification } = options
  // 只读角色即使未显式配置也执行「无修改」断言（其工具集本身不含写/命令）。
  const implicitReadOnly = role === 'explore' && acceptance?.requireReadOnly === undefined
  const configured = Boolean(
    acceptance &&
      (acceptance.expectedFiles?.length ||
        acceptance.changedFiles?.length ||
        acceptance.requireReadOnly !== undefined),
  ) || implicitReadOnly

  const changedSet = new Set(changes.map((change) => normalizeChangePath(projectRoot, change.path)))
  const checkedFiles: string[] = []
  const missingExpectedFiles: string[] = []
  const unchangedExpectedFiles: string[] = []
  const readOnlyViolations: string[] = []
  const problems: string[] = []

  const expected = (acceptance?.expectedFiles ?? []).slice(0, ACCEPTANCE_PATH_LIMIT)
  for (const raw of expected) {
    const rel = normalizeAcceptancePath(projectRoot, raw)
    if (!rel) {
      problems.push(`预期文件路径越出项目范围或非法：${raw}`)
      missingExpectedFiles.push(raw)
      continue
    }
    checkedFiles.push(rel)
    const absolute = resolve(projectRoot, rel)
    let ok = false
    try {
      ok = existsSync(absolute) && statSync(absolute).isFile()
    } catch {
      ok = false
    }
    if (!ok) missingExpectedFiles.push(rel)
  }

  const expectedChanges = (acceptance?.changedFiles ?? []).slice(0, ACCEPTANCE_PATH_LIMIT)
  for (const raw of expectedChanges) {
    const rel = normalizeAcceptancePath(projectRoot, raw)
    if (!rel) {
      problems.push(`要求修改的文件路径越出项目范围或非法：${raw}`)
      unchangedExpectedFiles.push(raw)
      continue
    }
    checkedFiles.push(rel)
    if (!changedSet.has(rel)) unchangedExpectedFiles.push(rel)
  }

  const requireReadOnly = acceptance?.requireReadOnly === true || implicitReadOnly
  if (requireReadOnly && changedSet.size > 0) {
    readOnlyViolations.push(...[...changedSet].sort())
  }

  const verificationFailed =
    verification === 'failed' || verification === 'incomplete' || verification === 'cancelled' ||
    verification === 'unavailable'
  const verificationPassed = verification === 'passed'

  let passed: boolean | null = null
  if (configured) {
    const failures =
      missingExpectedFiles.length +
      unchangedExpectedFiles.length +
      readOnlyViolations.length +
      problems.length
    const anyPositive =
      (expected.length > 0 && missingExpectedFiles.length < expected.length) ||
      (expectedChanges.length > 0 && unchangedExpectedFiles.length < expectedChanges.length) ||
      changedSet.size > 0 ||
      verificationPassed
    passed = failures === 0 && !verificationFailed
    void anyPositive
  } else if (verificationPassed) {
    passed = true
  } else if (verificationFailed) {
    passed = false
  }

  return {
    configured,
    passed,
    checkedFiles: [...new Set(checkedFiles)],
    missingExpectedFiles,
    unchangedExpectedFiles,
    readOnlyViolations,
    verification,
  }
}

export function evaluateChildDelivery(input: ChildDeliveryInput): DelegationDelivery {
  const changedFiles = [...new Set(input.changes.map((change) => normalizeChangePath(input.projectRoot, change.path)))].sort()
  const verification = input.outcome?.verification ?? 'not-run'
  const acceptance = evaluateAcceptance({
    acceptance: input.acceptance,
    role: input.role,
    changes: input.changes,
    projectRoot: input.projectRoot,
    verification,
    output: input.output,
  })

  const failures: string[] = []
  if (input.diagnostic?.trim()) failures.push(input.diagnostic.trim())
  if (input.outcome && input.outcome.unresolvedFailures > 0) {
    failures.push(
      `未解决工具失败 ${input.outcome.unresolvedFailures} 项（${input.outcome.unresolvedTools.join('、') || '未知工具'}）`,
    )
  }
  for (const detail of input.outcome?.unresolvedDetails ?? []) failures.push(detail)
  if (acceptance.missingExpectedFiles.length > 0) {
    failures.push(`缺少预期文件：${acceptance.missingExpectedFiles.join('、')}`)
  }
  if (acceptance.unchangedExpectedFiles.length > 0) {
    failures.push(`要求修改但未变更：${acceptance.unchangedExpectedFiles.join('、')}`)
  }
  if (acceptance.readOnlyViolations.length > 0) {
    failures.push(`只读任务出现文件修改：${acceptance.readOnlyViolations.join('、')}`)
  }
  if (verification === 'failed' || verification === 'incomplete' || verification === 'unavailable') {
    failures.push(`自动验收未通过（${verification}）`)
  } else if (verification === 'cancelled') {
    failures.push('自动验收被取消')
  }

  const outcomeConflict = /FILE_WRITE_CONFLICT/.test(
    `${input.outcome?.unresolvedDetails.join(' ') ?? ''} ${input.diagnostic ?? ''}`,
  )

  let status: DelegationDeliveryStatus
  let note: string
  const runStatusLabel = input.runStatus
  const unresolved = input.outcome?.unresolvedFailures ?? 0
  const hasOutput = input.output.trim().length > 0

  if (input.settledStatus === 'blocked') {
    status = 'blocked'
    note = '前置任务未成功或调度阻塞，子任务未完成。'
  } else if (outcomeConflict) {
    status = 'conflict'
    note = '存在未解决的文件写入冲突：子任务没有安全完成修改，需要重新读取最新内容后再处理。'
  } else if (input.settledStatus === 'timeout') {
    status = 'timeout'
    note = '子任务超时被中止；已发生的修改/消耗仍计入统计。'
  } else if (input.settledStatus === 'stopped' || input.runStatus === 'stopped') {
    status = 'cancelled'
    note = '子任务被取消；不视为已完成或已验证。'
  } else if (input.runStatus !== 'done') {
    status = 'failed'
    note = '子会话运行以失败结束；工具成功或部分输出不代表任务完成。'
  } else if (input.role === 'explore' && !hasOutput) {
    status = 'failed'
    note = '只读分析任务没有返回结论输出。'
  } else if (acceptance.configured) {
    if (acceptance.passed === true) {
      status = 'verified'
      note = '已按配置的结构化验收条件核对通过。'
    } else if (acceptance.passed === false && hasPartialEvidence(input, acceptance, changedFiles)) {
      status = 'partial'
      note = '部分验收条件未满足：任务只有部分交付，不能报告为全部完成。'
    } else {
      status = 'failed'
      note = '结构化验收条件未通过。'
    }
  } else if (unresolved > 0 || verification === 'failed' || verification === 'incomplete' || verification === 'unavailable') {
    status = changedFiles.length > 0 || hasOutput ? 'partial' : 'failed'
    note = '运行虽然结束，但存在未解决失败或验收未通过，视为未完成。'
  } else if (verification === 'passed') {
    status = 'verified'
    note = '自动验收命令全部通过（未配置其他验收条件）。'
  } else if (verification === 'cancelled') {
    status = 'cancelled'
    note = '验收被取消，任务未完成。'
  } else {
    status = 'unverified'
    note = '运行正常结束但没有可确定性核对的验收条件；只能视为未验证交付。'
  }

  // 未验证 / 已验证状态不得覆盖失败证据：只要存在未解决失败，不允许 verified。
  if (status === 'verified' && unresolved > 0) {
    status = hasPartialEvidence(input, acceptance, changedFiles) ? 'partial' : 'failed'
    note = '存在未解决工具失败，不能视为已验证。'
  }
  if (status === 'verified' && input.runStatus !== 'done') {
    status = input.runStatus === 'failed' ? 'failed' : 'cancelled'
    note = '运行未正常结束，不能视为已验证。'
  }

  return {
    status,
    role: input.role,
    runStatus: runStatusLabel,
    changedFiles,
    acceptance,
    failures: failures.slice(0, 8),
    truncated: input.truncated,
    note,
  }
}

function hasPartialEvidence(
  input: ChildDeliveryInput,
  acceptance: DelegationAcceptanceResult,
  changedFiles: string[],
): boolean {
  const expectedCount = (input.acceptance?.expectedFiles?.length ?? 0) + (input.acceptance?.changedFiles?.length ?? 0)
  const problems =
    acceptance.missingExpectedFiles.length +
    acceptance.unchangedExpectedFiles.length +
    acceptance.readOnlyViolations.length
  if (expectedCount > 0 && problems > 0 && problems < expectedCount) return true
  if (changedFiles.length > 0) return true
  if ((input.outcome?.unresolvedFailures ?? 0) > 0 && input.output.trim().length > 0) return true
  return false
}

/** 父工具结果里的中文状态标签。 */
export function deliveryStatusLabel(status: DelegationDeliveryStatus): string {
  switch (status) {
    case 'verified':
      return '已验证'
    case 'unverified':
      return '未验证'
    case 'partial':
      return '部分完成'
    case 'failed':
      return '失败'
    case 'cancelled':
      return '已取消'
    case 'timeout':
      return '超时'
    case 'conflict':
      return '文件冲突'
    case 'blocked':
      return '已阻塞'
    case 'none':
      return '无交付'
  }
}
