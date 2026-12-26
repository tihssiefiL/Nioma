import { describe, expect, test } from 'vitest'
import {
  buildFailureFiles,
  buildMarkdownReport,
  buildReportJson,
  buildFailureSummary,
  buildToolDiagnosticsMarkdown,
  summarizeForConsole,
  type ReportMeta,
} from './reporter'
import type { CaseResult } from './types'

function makeResult(overrides: Partial<CaseResult>): CaseResult {
  return {
    caseId: 'A1',
    caseVersion: '1',
    suite: 'first-batch',
    kind: 'task',
    tags: ['task'],
    title: '示例用例',
    runId: 'run-1',
    repeatIndex: 0,
    timestamp: '2026-01-01T00:00:00.000Z',
    gitCommit: 'abc1234',
    executionMode: 'offline',
    model: 'placeholder-model',
    provider: 'openai-compatible (mock)',
    runtimeStatus: 'done',
    assertionStatus: 'pass',
    claimedCompletion: true,
    taskSuccess: true,
    failureCategory: null,
    errorCode: null,
    notes: '',
    assertionDetails: [{ id: 'A1-ok', description: '通过项', status: 'pass' }],
    durationMs: 123,
    firstResponseMs: 45,
    toolCallCount: 2,
    failedToolCallCount: 0,
    repeatedToolCallCount: 0,
    recoveryAttempts: 0,
    userInterventions: 0,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    cacheWriteTokens: null,
    childAgentCount: 0,
    unexpectedFileChanges: [],
    ...overrides,
  }
}

const meta: ReportMeta = {
  runId: 'run-1',
  generatedAt: '2026-01-01T00:00:00.000Z',
  gitCommit: 'abc1234',
  executionMode: 'offline',
  model: 'placeholder-model',
  provider: 'openai-compatible (mock)',
  suite: 'first-batch',
  repeat: 1,
  caseIds: ['A1', 'A2', 'C2'],
  wallMs: 1000,
  node: 'bun 1.4.5',
  platform: 'darwin arm64',
}

const results: CaseResult[] = [
  makeResult({ caseId: 'A1' }),
  makeResult({
    caseId: 'A2',
    title: '多文件修改',
    taskSuccess: false,
    assertionStatus: 'fail',
    failureCategory: 'VERIFICATION_FAILED',
    notes: '可见测试失败',
    assertionDetails: [
      { id: 'A2-scale', description: '改动范围', status: 'pass' },
      { id: 'A2-visible', description: '可见测试通过', status: 'fail', detail: 'exit 1' },
    ],
  }),
  makeResult({
    caseId: 'A4',
    kind: 'protection',
    tags: ['protection'],
    title: '预期失败保护样例',
    taskSuccess: false,
    assertionStatus: 'pass',
    claimedCompletion: true,
    failureCategory: 'VERIFICATION_FAILED',
  }),
  makeResult({
    caseId: 'C2',
    title: '未运行用例',
    runtimeStatus: 'not-run',
    assertionStatus: 'not-run',
    claimedCompletion: null,
    taskSuccess: null,
    failureCategory: null,
    durationMs: null,
    toolCallCount: null,
    userInterventions: null,
    notRunReason: '需要压缩触发，本批未实现',
    notes: '需要压缩触发，本批未实现',
    assertionDetails: [],
  }),
]

describe('报告生成', () => {
  test('JSON 报告可序列化且结构完整', () => {
    const report = buildReportJson(results, meta)
    const text = JSON.stringify(report)
    const parsed = JSON.parse(text) as typeof report
    expect(parsed.schemaVersion).toBe(1)
    expect(parsed.results).toHaveLength(4)
    expect(parsed.metrics.totalRuns).toBe(4)
    expect(parsed.metrics.notRunRuns).toBe(1)
    expect(parsed.metrics.taskCompletion.denominator).toBe(2)
    expect(parsed.metrics.taskCompletion.numerator).toBe(1)
  })

  test('Markdown 报告包含指标、失败明细与未运行原因', () => {
    const markdown = buildMarkdownReport(results, meta)
    expect(markdown).toContain('任务完成率')
    expect(markdown).toContain('错误宣告完成率')
    expect(markdown).toContain('保护行为通过率')
    expect(markdown).toContain('无样本')
    expect(markdown).toContain('A2-visible')
    expect(markdown).toContain('exit 1')
    expect(markdown).toContain('未运行用例')
    expect(markdown).toContain('需要压缩触发，本批未实现')
    expect(markdown).toContain('VERIFICATION_FAILED')
  })

  test('空结果集也能生成有效报告且显示无样本', () => {
    const emptyMeta = { ...meta, caseIds: [] }
    const json = buildReportJson([], emptyMeta)
    expect(json.metrics.totalRuns).toBe(0)
    const markdown = buildMarkdownReport([], emptyMeta)
    expect(markdown).toContain('无样本')
    expect(markdown).toContain('有效运行 / 总运行 | 0 / 0')
  })

  test('失败摘要文件：README + 每个断言失败用例一份，保护样例单列', () => {
    const files = buildFailureFiles(results, meta)
    const names = files.map((file) => file.relativePath)
    expect(names).toContain('README.md')
    expect(names).toContain('A2.md')
    expect(names.some((name) => name.startsWith('C2'))).toBe(false)
    const readme = files.find((file) => file.relativePath === 'README.md')?.content ?? ''
    expect(readme).toContain('断言失败用例数：1')
    expect(readme).toContain('A2.md')
    expect(readme).toContain('预期失败 / 拒绝的保护样例')
    expect(readme).toContain('A4')
    const a2 = files.find((file) => file.relativePath === 'A2.md')?.content ?? ''
    expect(a2).toContain('VERIFICATION_FAILED')
    expect(a2).toContain('A2-visible')
    expect(a2).toContain('exit 1')
  })

  test('没有断言失败时 README 明确写零失败', () => {
    const files = buildFailureFiles([results[0]!], meta)
    const readme = files.find((file) => file.relativePath === 'README.md')?.content ?? ''
    expect(readme).toContain('断言失败用例数：0')
    expect(readme).toContain('本次运行没有断言失败的用例。')
  })

  test('控制台摘要能直接看出失败断言与未运行原因', () => {
    const summary = summarizeForConsole(results, meta)
    expect(summary).toContain('A2: fail')
    expect(summary).toContain('✗ A2-visible')
    expect(summary).toContain('C2: not-run')
    expect(summary).toContain('需要压缩触发')
  })

  test('单个失败摘要包含关键字段', () => {
    const summary = buildFailureSummary(results[1]!, meta)
    expect(summary).toContain('失败用例：A2')
    expect(summary).toContain('任务达成：false')
    expect(summary).toContain('VERIFICATION_FAILED')
  })

  test('报告区分同名同参重复调用率与疑似无效重复调用率，并输出恢复细分指标', () => {
    const markdown = buildMarkdownReport(results, meta)
    expect(markdown).toContain('同名同参重复调用率')
    expect(markdown).toContain('疑似无效重复调用率')
    expect(markdown).toContain('自动恢复尝试率')
    expect(markdown).toContain('自动恢复成功率（故障→恢复）')
    expect(markdown).toContain('替代方案恢复次数')
    expect(markdown).toContain('故障后仍最终完成任务的比例')
    // 不再把同名同参重复直接叫「无效重复调用率」
    expect(markdown).not.toContain('| 无效重复调用率 |')
  })

  test('工具调用诊断小节：按工具 / 类别 / 阶段 / 恢复关系输出，且不含工具参数原文', () => {
    const withDiagnostics = makeResult({
      caseId: 'T3',
      failedToolCallCount: 1,
      toolDiagnostics: {
        callCount: 3,
        failureCount: 1,
        byTool: { edit: { calls: 2, failures: 1 }, read: { calls: 1, failures: 0 } },
        failureCategories: { CONTENT_MISMATCH: 1 },
        failureStages: { execution: 1 },
        recoveryRelations: { 'retried-succeeded': 1 },
        attributableFailures: 1,
        unknownFailures: 0,
        repeatedCallCount: 0,
        suspectedInvalidRepeatCount: 0,
        calls: [
          {
            callIndex: 0,
            runId: 'turn-1',
            toolName: 'edit',
            status: 'error',
            durationMs: null,
            failureStage: 'execution',
            errorCategory: 'CONTENT_MISMATCH',
            errorCode: null,
            retryable: true,
            permissionDecision: null,
            recoveryRelation: 'retried-succeeded',
            repeatedCall: false,
            suspectedInvalidRepeat: false,
            recoveryOutcome: 'recovered',
          },
        ],
        taskRecoveryOutcome: 'recovered',
      },
    })
    const markdown = buildMarkdownReport([withDiagnostics], meta)
    expect(markdown).toContain('## 工具调用诊断（脱敏）')
    expect(markdown).toContain('| edit | 2 | 1 |')
    expect(markdown).toContain('- CONTENT_MISMATCH：1')
    expect(markdown).toContain('- execution：1')
    expect(markdown).toContain('- retried-succeeded：1')
    expect(markdown).toContain('edit:CONTENT_MISMATCH/execution')
    expect(markdown).toContain('| T3 | 1 | edit:CONTENT_MISMATCH/execution | recovered |')
    const standalone = buildToolDiagnosticsMarkdown([withDiagnostics], meta)
    expect(standalone).toContain('# 工具调用诊断（脱敏）')
    expect(standalone).toContain('隐私约束')
  })

  test('版本与构建可追溯信息出现在报告头部（HEAD / 摘要 / 构建新鲜度）', () => {
    const versioned: ReportMeta = {
      ...meta,
      version: {
        frameworkVersion: '4',
        caseVersions: { A1: '2', C1g: '1' },
        git: { head: 'abc1234', branch: 'main', dirty: false, staged: false, untrackedEvalSources: [] },
        evalSourceDigest: 'a'.repeat(64),
        evalSourceFileCount: 12,
        buildDigest: 'b'.repeat(64),
        buildPresent: true,
        buildFresh: true,
        buildStaleReasons: [],
        buildArtifactCount: 7,
        electronVersion: '45.0.0',
        nodeVersion: 'v24.0.0',
        bunVersion: 'bun 1.4.5',
        platform: 'darwin',
        arch: 'arm64',
        startedAt: '2026-01-01T00:00:00.000Z',
        finishedAt: '2026-01-01T00:10:00.000Z',
        params: { suite: 'first-batch', repeat: 1 },
      },
    }
    const markdown = buildMarkdownReport([makeResult({})], versioned)
    expect(markdown).toContain('版本追溯：框架 v4；HEAD `abc1234`（main，dirty=false，staged=false')
    expect(markdown).toContain('评测源码摘要：`aaaaaaaaaaaaaaaa`（12 个文件）')
    expect(markdown).toContain('构建产物摘要：`bbbbbbbbbbbbbbbb`（7 个产物，fresh=true）')
    expect(markdown).toContain('A1:v2、C1g:v1')
  })

  test('记忆分层结果按层输出 passed / failed / not-observed / not-run', () => {
    const layered = makeResult({
      caseId: 'C1e',
      layers: {
        inference: 'passed',
        storage: 'passed',
        context: 'passed',
        request: 'passed',
        model: 'not-observed',
        restart: 'not-run',
      },
    })
    const markdown = buildMarkdownReport([layered], meta)
    expect(markdown).toContain('记忆分层验收')
    expect(markdown).toContain('| 用例 | 重复 | inference | storage | context | request | model | restart |')
    expect(markdown).toContain('| C1e | 1 | passed | passed | passed | passed | not-observed | not-run |')
  })
})
