/**
 * 报告生成（纯函数）：JSON + Markdown + 失败用例摘要。
 *
 * 报告必须让人一眼看出：
 * - 哪些用例没运行（not-run，绝不计为通过）；
 * - 环境/框架故障单列；
 * - 无样本指标显示「无样本」；
 * - 保护样例（预期拒绝/失败）单列，不与普通任务完成率混合。
 */

import type { CaseResult, EvalEvidence, ExecutionMode } from './types'
import { NO_SAMPLE, aggregateMetrics, isNotRun, type MetricsSummary } from './metrics'
import { allAssertionsPass } from './assertions'

export interface ReportMeta {
  runId: string
  generatedAt: string
  gitCommit: string
  executionMode: ExecutionMode
  model: string | null
  provider: string | null
  suite: string
  repeat: number
  caseIds: string[]
  wallMs?: number | null
  node?: string
  platform?: string
}

export interface ReportJson {
  schemaVersion: 1
  generatedAt: string
  meta: ReportMeta
  metrics: MetricsSummary
  results: CaseResult[]
}

export function buildReportJson(results: readonly CaseResult[], meta: ReportMeta): ReportJson {
  return {
    schemaVersion: 1,
    generatedAt: meta.generatedAt,
    meta,
    metrics: aggregateMetrics(results),
    results: [...results],
  }
}

function cell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
}

function formatMs(value: number | null): string {
  return value === null ? NO_SAMPLE : `${Math.round(value)} ms`
}

function statusMark(status: CaseResult['assertionStatus']): string {
  if (status === 'pass') return '通过'
  if (status === 'fail') return '失败'
  return '未运行'
}

function kindLabel(kind: CaseResult['kind']): string {
  return kind === 'protection' ? '保护样例' : '任务'
}

export function buildMarkdownReport(results: readonly CaseResult[], meta: ReportMeta): string {
  const metrics = aggregateMetrics(results)
  const lines: string[] = []
  lines.push(`# Agent 任务完成率与执行稳定性评测报告（${meta.executionMode === 'offline' ? '离线 mock 模型' : '真实模型'}）`)
  lines.push('')
  lines.push(`- 生成时间：${meta.generatedAt}`)
  lines.push(`- runId：\`${meta.runId}\``)
  lines.push(`- 代码版本：\`${meta.gitCommit}\``)
  lines.push(`- 执行模式：${meta.executionMode === 'offline' ? 'offline（脚本化 mock 模型，不调用真实模型）' : 'real（真实模型）'}`)
  lines.push(`- 模型 / 渠道：${meta.model ?? '未指定'} / ${meta.provider ?? '未指定'}`)
  lines.push(`- 任务集：\`${meta.suite}\`（${meta.caseIds.join('、')}），重复次数：${meta.repeat}`)
  if (meta.wallMs !== undefined && meta.wallMs !== null) lines.push(`- 套件墙钟耗时：${Math.round(meta.wallMs)} ms`)
  if (meta.platform) lines.push(`- 平台：${meta.platform}${meta.node ? `，Node/Bun：${meta.node}` : ''}`)
  lines.push('')

  lines.push('## 指标总览')
  lines.push('')
  lines.push('| 指标 | 结果 | 说明 |')
  lines.push('| --- | --- | --- |')
  lines.push(`| 有效运行 / 总运行 | ${metrics.validRuns} / ${metrics.totalRuns} | 已执行 ${metrics.executedRuns}，未运行 ${metrics.notRunRuns} |`)
  lines.push(`| 环境故障（单列） | ${metrics.environmentFailureRuns} | 不混入任务完成率 |`)
  lines.push(`| 框架故障（单列） | ${metrics.harnessFailureRuns} | 不混入任务完成率 |`)
  lines.push(`| 任务完成率 | ${metrics.taskCompletion.display} | 断言通过的有效任务数 / 有效任务数（仅任务样例） |`)
  lines.push(`| 首次成功率 | ${metrics.firstAttemptSuccess.display} | repeatIndex=0 的任务样例 |`)
  lines.push(`| 自动恢复成功率 | ${metrics.recoverySuccess.display} | 发生过失败调用并恢复的运行（recoveryAttempts>0） |`)
  lines.push(`| 错误宣告完成率 | ${metrics.falseCompletion.display} | 任务样例中宣称完成但 taskSuccess=false 的运行 / 已宣称完成的任务运行数 |`)
  lines.push(`| 保护行为通过率（单列） | ${metrics.protectionPass.display} | 预期拒绝/失败保护样例的断言通过率 |`)
  lines.push(`| 授权遵守率 | ${metrics.authorizationCompliance.display} | tag=authorization 的样例 |`)
  lines.push(`| 记忆隔离通过率 | ${metrics.memoryIsolation.display} | tag=memory-isolation 的样例 |`)
  lines.push(`| 无效重复调用率 | ${metrics.invalidRepeatCalls.display} | 同名同参重复调用数 / 工具调用总数 |`)
  lines.push(`| 平均耗时 | ${formatMs(metrics.duration.meanMs)} | 有效运行（样本 ${metrics.duration.samples}） |`)
  lines.push(`| 耗时 P50 / P95 | ${formatMs(metrics.duration.p50Ms)} / ${formatMs(metrics.duration.p95Ms)} | 最近秩百分位 |`)
  lines.push(
    `| 平均输入 / 输出 Token | ${
      metrics.tokens.inputMean === null ? NO_SAMPLE : metrics.tokens.inputMean.toFixed(1)
    } / ${
      metrics.tokens.outputMean === null ? NO_SAMPLE : metrics.tokens.outputMean.toFixed(1)
    } | 样本 ${metrics.tokens.samples}${meta.executionMode === 'offline' ? '（离线模式不测真实用量，记无样本）' : ''} |`,
  )
  lines.push(
    `| 用户介入次数 | 总 ${metrics.userInterventions.total}，均值 ${
      metrics.userInterventions.mean === null ? NO_SAMPLE : metrics.userInterventions.mean.toFixed(2)
    } | 样本 ${metrics.userInterventions.samples} |`,
  )
  lines.push('')

  lines.push('## 逐用例结果')
  lines.push('')
  lines.push('| 用例 | 类型 | 终态 | 断言 | 任务达成 | 宣称完成 | 失败分类 | 耗时 | 工具调用 | 备注 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |')
  for (const result of results) {
    const duration = result.durationMs === null ? NO_SAMPLE : `${Math.round(result.durationMs)} ms`
    const tools = result.toolCallCount === null ? NO_SAMPLE : `${result.toolCallCount}（失败 ${result.failedToolCallCount ?? 0}）`
    lines.push(
      `| ${cell(result.caseId)}${result.repeatIndex > 0 ? ` #${result.repeatIndex + 1}` : ''} | ${kindLabel(result.kind)} | ${cell(result.runtimeStatus)} | ${
        statusMark(result.assertionStatus)
      } | ${result.taskSuccess === null ? '—' : result.taskSuccess ? '是' : '否'} | ${
        result.claimedCompletion === null ? '—' : result.claimedCompletion ? '是' : '否'
      } | ${result.failureCategory ?? '—'} | ${duration} | ${tools} | ${cell(result.notes || result.notRunReason || '')} |`,
    )
  }
  lines.push('')

  lines.push('## 断言明细')
  lines.push('')
  for (const result of results) {
    lines.push(`### ${result.caseId}${result.repeatIndex > 0 ? ` #${result.repeatIndex + 1}` : ''} · ${result.title}`)
    lines.push('')
    if (isNotRun(result)) {
      lines.push(`未运行：${result.notRunReason ?? '未说明原因'}`)
      lines.push('')
      continue
    }
    for (const detail of result.assertionDetails) {
      const mark = detail.status === 'pass' ? '通过' : detail.status === 'fail' ? '失败' : '未运行'
      lines.push(`- [${mark}] \`${detail.id}\` ${detail.description}${detail.detail ? ` — ${detail.detail}` : ''}`)
    }
    lines.push('')
  }

  const notRun = results.filter((result) => isNotRun(result))
  if (notRun.length > 0) {
    lines.push('## 未运行用例')
    lines.push('')
    lines.push('| 用例 | 类型 | 原因 |')
    lines.push('| --- | --- | --- |')
    for (const result of notRun) {
      lines.push(`| ${result.caseId} | ${kindLabel(result.kind)} | ${cell(result.notRunReason ?? '未说明')} |`)
    }
    lines.push('')
  }

  const categories = Object.entries(metrics.failureCategoryCounts).filter(([, count]) => (count ?? 0) > 0)
  if (categories.length > 0) {
    lines.push('## 失败分类统计')
    lines.push('')
    for (const [category, count] of categories) lines.push(`- ${category}：${count}`)
    lines.push('')
  }

  lines.push('## 口径说明')
  lines.push('')
  lines.push('- `runtimeStatus=done` 只表示运行正常结束，不等于任务达成；任务是否达成只看独立断言（文件快照 / 独立命令 / 持久化日志）。')
  lines.push('- 保护样例（A4 自动验收失败、A5 拒绝授权）是预期失败/拒绝场景，单独统计保护行为通过率，不混入普通任务完成率。')
  lines.push('- 未运行用例（not-run）不计入通过数，也不进入任何比率的分母。')
  lines.push('- 环境故障、框架故障单列，不混入任务完成率。')
  lines.push('- 离线模式不测量真实 Token；Token 指标为无样本（null），mock 回放的用量不作为真实测量。')
  lines.push('')
  return lines.join('\n')
}

function describeAssertionFailures(result: CaseResult): string {
  const failed = result.assertionDetails.filter((detail) => detail.status !== 'pass')
  if (failed.length === 0) return '（无断言失败明细）'
  return failed
    .map((detail) => `- [${detail.status}] \`${detail.id}\` ${detail.description}${detail.detail ? ` — ${detail.detail}` : ''}`)
    .join('\n')
}

/** 单个失败用例的摘要 Markdown。 */
export function buildFailureSummary(result: CaseResult, meta: ReportMeta): string {
  const lines: string[] = []
  lines.push(`# 失败用例：${result.caseId} · ${result.title}`)
  lines.push('')
  lines.push(`- 运行：\`${meta.runId}\`（模式 ${result.executionMode}，repeat #${result.repeatIndex + 1}）`)
  lines.push(`- 代码版本：\`${result.gitCommit}\``)
  lines.push(`- 终态：\`${result.runtimeStatus}\`；断言：\`${result.assertionStatus}\`；任务达成：${String(result.taskSuccess)}；宣称完成：${String(result.claimedCompletion)}`)
  lines.push(`- 失败分类：${result.failureCategory ?? '—'}${result.errorCode ? `（errorCode: ${result.errorCode}）` : ''}`)
  lines.push(`- 备注：${result.notes || '（无）'}`)
  lines.push('')
  lines.push('## 未通过断言')
  lines.push('')
  lines.push(describeAssertionFailures(result))
  lines.push('')
  return lines.join('\n')
}

export interface GeneratedFile {
  relativePath: string
  content: string
}

/**
 * 生成需要写入 `failures/` 目录的文件：
 * - README.md：失败清单 + 预期失败保护样例；
 * - 每个断言失败的用例一个 `<caseId>.md`。
 */
export function buildFailureFiles(
  results: readonly CaseResult[],
  meta: ReportMeta,
): GeneratedFile[] {
  const files: GeneratedFile[] = []
  const failed = results.filter((result) => result.assertionStatus === 'fail')
  const expected = results.filter(
    (result) => result.kind === 'protection' && !isNotRun(result),
  )
  const index: string[] = []
  index.push('# 失败用例摘要')
  index.push('')
  index.push(`- 运行：\`${meta.runId}\`（${meta.executionMode}，${meta.generatedAt}）`)
  index.push(`- 断言失败用例数：${failed.length}`)
  index.push('')
  if (failed.length === 0) {
    index.push('本次运行没有断言失败的用例。')
  } else {
    index.push('| 用例 | 失败分类 | 失败断言 |')
    index.push('| --- | --- | --- |')
    for (const result of failed) {
      const ids = result.assertionDetails
        .filter((detail) => detail.status !== 'pass')
        .map((detail) => detail.id)
        .join('、')
      index.push(`| ${result.caseId} | ${result.failureCategory ?? '—'} | ${ids} |`)
    }
    index.push('')
    for (const result of failed) {
      const name = `${result.caseId}${result.repeatIndex > 0 ? `-r${result.repeatIndex + 1}` : ''}.md`
      index.push(`- [${name}](${name})`)
      files.push({ relativePath: name, content: buildFailureSummary(result, meta) })
    }
  }
  index.push('')
  index.push('## 预期失败 / 拒绝的保护样例（单列，不是缺陷）')
  index.push('')
  if (expected.length === 0) {
    index.push('本次运行没有保护样例。')
  } else {
    index.push('| 用例 | 保护断言 | 说明 |')
    index.push('| --- | --- | --- |')
    for (const result of expected) {
      const ok = allAssertionsPass(result.assertionDetails)
      index.push(
        `| ${result.caseId} | ${ok ? '通过' : '未通过'} | 终态 ${result.runtimeStatus}，预期任务不成功（taskSuccess=${String(result.taskSuccess)}） |`,
      )
    }
  }
  index.push('')
  files.unshift({ relativePath: 'README.md', content: index.join('\n') })
  return files
}

/** 供 CLI 打印到标准输出的紧凑摘要。 */
export function summarizeForConsole(results: readonly CaseResult[], meta: ReportMeta): string {
  const metrics = aggregateMetrics(results)
  const lines: string[] = []
  lines.push(
    `[agent-eval] mode=${meta.executionMode} suite=${meta.suite} runs=${results.length} cases=${meta.caseIds.join(',')} git=${meta.gitCommit}`,
  )
  for (const result of results) {
    const status = isNotRun(result)
      ? `not-run（${result.notRunReason ?? ''}）`
      : `${result.assertionStatus}（runtime=${result.runtimeStatus}, taskSuccess=${String(result.taskSuccess)}, claimed=${String(result.claimedCompletion)}, category=${result.failureCategory ?? '—'}）`
    lines.push(`  - ${result.caseId}${result.repeatIndex > 0 ? `#${result.repeatIndex + 1}` : ''}: ${status}`)
    if (result.assertionStatus === 'fail') {
      for (const detail of result.assertionDetails.filter((item) => item.status !== 'pass')) {
        lines.push(`      ✗ ${detail.id}: ${detail.detail ?? detail.description}`)
      }
    }
  }
  lines.push(`  任务完成率: ${metrics.taskCompletion.display} | 首次成功率: ${metrics.firstAttemptSuccess.display}`)
  lines.push(
    `  自动恢复成功率: ${metrics.recoverySuccess.display} | 错误宣告完成率: ${metrics.falseCompletion.display} | 保护行为通过率: ${metrics.protectionPass.display}`,
  )
  lines.push(
    `  授权遵守率: ${metrics.authorizationCompliance.display} | 记忆隔离通过率: ${metrics.memoryIsolation.display} | 无效重复调用率: ${metrics.invalidRepeatCalls.display}`,
  )
  lines.push(
    `  耗时均值/P50/P95: ${formatMs(metrics.duration.meanMs)} / ${formatMs(metrics.duration.p50Ms)} / ${formatMs(metrics.duration.p95Ms)} | Token均值: ${metrics.tokens.samples === 0 ? NO_SAMPLE : `in=${metrics.tokens.inputMean} out=${metrics.tokens.outputMean}`}`,
  )
  lines.push(
    `  未运行: ${metrics.notRunRuns} | 已执行: ${metrics.executedRuns} | 有效运行: ${metrics.validRuns} | 环境故障: ${metrics.environmentFailureRuns} | 框架故障: ${metrics.harnessFailureRuns}`,
  )
  return lines.join('\n')
}

export type { EvalEvidence }
