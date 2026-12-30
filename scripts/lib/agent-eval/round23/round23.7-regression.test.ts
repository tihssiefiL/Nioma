import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createRecordingProxy } from '../recording-proxy'
import { serveLocalHttp } from '../local-http-server'
import { buildSseBody } from '../mock-model'
import { deriveToolVerificationEvidence } from '../../../../apps/desktop/src/main/services/tool-verification-evidence'
import { compactToolInput } from '../../../../apps/desktop/src/main/services/tool-events'
import {
  classifyCompletion,
  computeAgentExecutionDimensions,
} from '../round22/execution-dimensions'
import { assessTermination } from '../round22/termination-evidence'
import {
  createDiagnosticsBatch,
  resetSharedDiagnosticsBatches,
} from '../round22/diagnostics-store'
import { buildEvaluationReport, renderHtmlReport, renderMarkdownReport } from '../round22/report'
import type { TaskEvaluation, ToolCallView } from '../round22/types'

const tempDirs: string[] = []
const cleanups: Array<() => void> = []

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!()
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
  resetSharedDiagnosticsBatches()
})

function tempDir(prefix = 'nioma-r237-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function upstream(handler: (req: Request) => Response | Promise<Response>) {
  const server = serveLocalHttp({ hostname: '127.0.0.1', port: 0, fetch: handler })
  cleanups.push(() => server.stop(true))
  return `${server.url.origin}/v1`
}

function chatRequest(): string {
  return JSON.stringify({
    model: 'mock-model',
    messages: [{ role: 'user', content: 'hello' }],
    stream: true,
    max_tokens: 64,
  })
}

const usage = {
  prompt_tokens: 100,
  completion_tokens: 12,
  total_tokens: 112,
  prompt_tokens_details: { cached_tokens: 0 },
  completion_tokens_details: { reasoning_tokens: 0 },
}

function sseText(text = '完成。'): string {
  return buildSseBody({ type: 'text', text, usage }, 1)
}

function makeEvaluation(overrides: Partial<TaskEvaluation> = {}): TaskEvaluation {
  const base: TaskEvaluation = {
    taskId: 'X',
    category: 'A',
    title: '测试任务',
    mode: 'offline',
    status: 'completed',
    completed: true,
    score: 100,
    dimensions: [
      { key: 'functional', label: '功能', weight: 40, applicable: true, ratio: 1, earned: 40 },
      { key: 'toolExecution', label: '工具', weight: 5, applicable: true, ratio: 1, earned: 5 },
    ],
    requirements: [{ id: 'r', description: 'r', passed: true, core: true, detail: 'ok' }],
    requirementCoverage: 1,
    checks: [{ id: 'c', passed: true, detail: 'ok', source: 'hidden' }],
    hardFailures: [],
    falseCompletion: false,
    claimedCompletion: false,
    changedFiles: { added: [], modified: ['src/a.ts'], deleted: [], unexpected: [] },
    forbiddenChanges: [],
    testTampering: [],
    commands: [],
    codeChangesCompleted: true,
    functionalAcceptancePassed: true,
    agentSelfVerified: true,
    agentSelfVerificationOutcome: 'passed',
    agentFinalAnswerCompleted: true,
    finalAnswerNormalTermination: true,
    deliverablesDeclared: false,
    deliverablesHostIdentified: true,
    deliverablesRecorded: true,
    deliverablesHostCount: 1,
    terminationClassification: 'normal-completed',
    terminationEvidenceBasis: ['test'],
    modelNormalTermination: true,
    toolExecutionEvidence: 'complete',
    toolCallCounts: { total: 1, succeeded: 1, failed: 0, unknown: 0 },
    completionClassification: 'normal-completed',
    overallStatus: 'completed',
    durationMs: 100,
    notes: [],
  }
  return { ...base, ...overrides }
}

describe('Round 23.7 真实批量评测暴露问题永久回归（D1-D18）', () => {
  it('D1 正常 SSE 结束：完整消费后标记 completed 且记录终止阶段', async () => {
    const base = upstream(() => new Response(sseText(), { headers: { 'Content-Type': 'text/event-stream' } }))
    const proxy = createRecordingProxy(base, { taskId: 'D1', requestIdPrefix: 'D1' })
    cleanups.push(() => proxy.stop())
    const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      body: chatRequest(),
      headers: { 'Content-Type': 'application/json' },
    })
    expect(res.status).toBe(200)
    await res.text()
    expect(await proxy.waitForIdle(2000)).toBe(true)
    const diagnostic = proxy.diagnostics[0]!
    expect(diagnostic.outcome).toBe('completed')
    expect(diagnostic.finishReason).toBe('stop')
    expect(diagnostic.termination?.phase).toBe('after-end')
    expect(diagnostic.termination?.terminalEventSeen).toBe(true)
    expect(diagnostic.termination?.doneMarkerSeen).toBe(true)
    expect(diagnostic.termination?.closeCause).toBe('upstream-end')
  })

  it('D2 stop 后正常关闭连接：保留 aborted 原始结果，但终止证据标记 after-terminal 且不直接伪造成功', async () => {
    const base = upstream(() => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const terminal =
            'data: ' +
            JSON.stringify({
              id: 'chatcmpl-d2',
              choices: [{ index: 0, delta: { content: '最终答复' }, finish_reason: 'stop' }],
              usage,
            }) +
            '\n\n'
          controller.enqueue(encoder.encode(terminal))
          // 保持流不关闭，模拟客户端在收到终止事件后立即释放连接。
        },
        cancel() {
          // 客户端取消
        },
      })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const proxy = createRecordingProxy(base, { taskId: 'D2', requestIdPrefix: 'D2' })
    cleanups.push(() => proxy.stop())
    const controller = new AbortController()
    const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      body: chatRequest(),
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
    })
    const reader = res.body!.getReader()
    const first = await reader.read()
    expect(new TextDecoder().decode(first.value)).toContain('"finish_reason":"stop"')
    controller.abort()
    await reader.cancel().catch(() => undefined)
    await proxy.waitForIdle(2000)
    const diagnostic = proxy.diagnostics[0]!
    expect(diagnostic.outcome).toBe('aborted')
    expect(diagnostic.termination?.phase).toBe('after-terminal')
    expect(diagnostic.termination?.terminalEventSeen).toBe(true)

    // 只有同时具备持久化最终消息、无工具调用、runtime 正常收尾，才可归类为正常消费后关闭。
    const resolved = computeAgentExecutionDimensions({
      evidence: {
        finalText: '最终答复',
        finalMessagePersisted: true,
        runtimeStatus: 'completed',
        requestDiagnostics: [diagnostic],
        lastAssistant: {
          finishReason: 'stop',
          hasToolCalls: false,
          hasText: true,
          outcome: 'aborted',
          isFinalAnswer: false,
        },
      },
      checks: [{ id: 'c', passed: true }],
    })
    expect(resolved.terminationClassification).toBe('normal-post-consumption-close')
    expect(resolved.agentFinalAnswerCompleted).toBe(true)

    // 相同代理结果但缺少持久化最终消息时，不得仅凭 finish_reason=stop 改判成功。
    const unresolved = computeAgentExecutionDimensions({
      evidence: {
        finalText: '',
        runtimeStatus: 'completed',
        requestDiagnostics: [diagnostic],
        lastAssistant: {
          finishReason: 'stop',
          hasToolCalls: false,
          hasText: false,
          outcome: 'aborted',
          isFinalAnswer: false,
        },
      },
      checks: [{ id: 'c', passed: true }],
    })
    expect(unresolved.agentFinalAnswerCompleted).toBe(false)
    expect(['conflict-unknown', 'network-interrupted']).toContain(unresolved.terminationClassification)
  })

  it('D3 stop 前真实网络中断：归类 network-interrupted，不算最终答复', async () => {
    const base = upstream(() => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: ' +
                JSON.stringify({ choices: [{ index: 0, delta: { content: '部分' }, finish_reason: null }] }) +
                '\n\n',
            ),
          )
          await new Promise((resolve) => setTimeout(resolve, 15))
          controller.error(new Error('network reset before terminal'))
        },
      })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const proxy = createRecordingProxy(base, { taskId: 'D3', requestIdPrefix: 'D3' })
    cleanups.push(() => proxy.stop())
    const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      body: chatRequest(),
      headers: { 'Content-Type': 'application/json' },
    })
    await res.text().catch(() => '')
    expect(await proxy.waitForIdle(2000)).toBe(true)
    const diagnostic = proxy.diagnostics[0]!
    expect(diagnostic.outcome).toBe('error')
    expect(diagnostic.termination?.terminalEventSeen).toBe(false)
    expect(diagnostic.termination?.phase).toBe('streaming')
    const assessment = assessTermination({
      requestDiagnostics: [diagnostic],
      finalText: '部分',
      runtimeStatus: 'interrupted',
    })
    expect(assessment.classification).toBe('network-interrupted')
    expect(assessment.finalAnswerCompleted).toBe(false)
  })

  it('D4 用户主动取消：归类 user-cancelled，不算正常完成', async () => {
    const base = upstream(() => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: ' +
                JSON.stringify({ choices: [{ index: 0, delta: { content: '处理中' }, finish_reason: null }] }) +
                '\n\n',
            ),
          )
        },
        cancel() {
          // ignore
        },
      })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const proxy = createRecordingProxy(base, { taskId: 'D4', requestIdPrefix: 'D4' })
    cleanups.push(() => proxy.stop())
    const controller = new AbortController()
    const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      body: chatRequest(),
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
    })
    const reader = res.body!.getReader()
    await reader.read()
    controller.abort()
    await reader.cancel().catch(() => undefined)
    await proxy.waitForIdle(2000)
    const assessment = assessTermination({
      requestDiagnostics: proxy.diagnostics,
      finalText: '处理中',
      runtimeStatus: 'cancelled',
      userStopped: true,
    })
    expect(assessment.classification).toBe('user-cancelled')
    expect(assessment.finalAnswerCompleted).toBe(false)
    const dims = computeAgentExecutionDimensions({
      evidence: {
        finalText: '处理中',
        runtimeStatus: 'cancelled',
        userStopped: true,
        requestDiagnostics: proxy.diagnostics,
      },
      checks: [{ id: 'c', passed: true }],
    })
    expect(dims.agentFinalAnswerCompleted).toBe(false)
  })

  it('D5 正常结算与 abort 事件竞态：onRequestComplete 只结算一次，usage/预算结果保留', async () => {
    const base = upstream(() => {
      const encoder = new TextEncoder()
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: ' +
                JSON.stringify({
                  id: 'chatcmpl-d5',
                  choices: [{ index: 0, delta: { content: '完成' }, finish_reason: 'stop' }],
                  usage,
                }) +
                '\n\n',
            ),
          )
        },
        cancel() {},
      })
      return new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    let settleCalls = 0
    const proxy = createRecordingProxy(base, {
      taskId: 'D5',
      requestIdPrefix: 'D5',
      onRequestComplete: () => {
        settleCalls += 1
        return { settledCostCny: 0.01, costBasis: 'local-price-estimate' }
      },
    })
    cleanups.push(() => proxy.stop())
    const controller = new AbortController()
    const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
      method: 'POST',
      body: chatRequest(),
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
    })
    const reader = res.body!.getReader()
    await reader.read()
    controller.abort()
    await reader.cancel().catch(() => undefined)
    expect(await proxy.waitForIdle(2000)).toBe(true)
    expect(settleCalls).toBe(1)
    const diagnostic = proxy.diagnostics[0]!
    expect(diagnostic.inputTokens).toBe(100)
    expect(diagnostic.outputTokens).toBe(12)
    expect(diagnostic.budgetSettlementCny).toBe(0.01)
    expect(diagnostic.termination?.usageCaptured).toBe(true)
    expect(diagnostic.outcome).toBe('aborted')
  })

  it('D6 真实 A4 终止状态冲突回放：多信号可重归类，证据不足保持冲突未知', () => {
    const a4Diagnostic = {
      requestId: '93fc10fb',
      localRequestId: 'proxy-req-3',
      sequence: 3,
      taskId: 'A4',
      runId: 'A4',
      requestKind: 'tool-followup',
      startedAt: 1,
      upstreamStatus: 200,
      finishReason: 'stop',
      toolCallNames: [],
      outcome: 'aborted',
      termination: {
        phase: 'after-terminal' as const,
        terminalEventSeen: true,
        doneMarkerSeen: true,
        finishReasonObserved: 'stop',
        toolCallsObserved: 0,
        textObserved: true,
        upstreamFinished: false,
        consumerClosed: true,
        closeCause: 'client-abort' as const,
        usageCaptured: true,
        proxyOutcome: 'aborted',
      },
    }
    const a4Evidence = {
      finalText: '已修复 src/inventory.ts，tsc 与 bun test 均通过。',
      finalMessagePersisted: true,
      runtimeStatus: 'completed' as const,
      requestDiagnostics: [a4Diagnostic],
      lastAssistant: {
        finishReason: 'stop',
        hasToolCalls: false,
        hasText: true,
        outcome: 'aborted',
        isFinalAnswer: false,
      },
    }
    const rejudged = computeAgentExecutionDimensions({
      evidence: a4Evidence,
      checks: [{ id: 'A4-tsc', passed: true }],
      changedFiles: ['src/inventory.ts'],
    })
    expect(rejudged.terminationClassification).toBe('normal-post-consumption-close')
    expect(rejudged.agentFinalAnswerCompleted).toBe(true)
    expect(rejudged.terminationEvidenceBasis).toContain('proxy-outcome:aborted')

    // 缺少消息持久化/终止证据时保持冲突未知，不能仅凭 finish_reason=stop 改成功。
    const unresolved = computeAgentExecutionDimensions({
      evidence: {
        finalText: '',
        runtimeStatus: 'completed',
        requestDiagnostics: [{ ...a4Diagnostic, termination: undefined }],
        lastAssistant: {
          finishReason: 'stop',
          hasToolCalls: false,
          hasText: false,
          outcome: 'aborted',
          isFinalAnswer: false,
        },
      },
      checks: [{ id: 'A4-tsc', passed: true }],
    })
    expect(unresolved.agentFinalAnswerCompleted).toBe(false)
    expect(unresolved.terminationClassification).not.toBe('normal-completed')
  })

  it('D7 Bash 写入后执行测试：识别 Bash 文件写入与测试通过', () => {
    const command = [
      "cat > src/inventory.ts <<'EOF'",
      'export const value = 1',
      'EOF',
      'bun test',
    ].join('\n')
    const output = [
      'bun test v1.4.5 (a7733435c)',
      '',
      'tests/inventory-existing.test.ts:',
      '(pass) inventory basics [0.26ms]',
      '',
      ' 1 pass',
      ' 0 fail',
    ].join('\n')
    const evidence = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: { command },
      result: { content: [{ type: 'text', text: output }] },
      execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
      succeeded: true,
    })!
    expect(evidence.hasFileWrite).toBe(true)
    expect(evidence.fileWriteTargets).toContain('src/inventory.ts')
    expect(evidence.hasTestExecution).toBe(true)
    expect(evidence.testOutcome).toBe('passed')
    expect(evidence.overallOutcome).toBe('passed')
    expect(evidence.verificationAfterLastWrite).toBe(true)

    const dims = computeAgentExecutionDimensions({
      evidence: {
        finalText: '已完成',
        runtimeStatus: 'completed',
        toolCalls: [
          {
            name: 'bash',
            status: 'ok',
            input: { command },
            output,
            execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
            verification: evidence,
          },
        ],
      },
      checks: [{ id: 'hidden', passed: true }],
    })
    expect(dims.codeChangesCompleted).toBe(true)
    expect(dims.verificationEvidence.bashFileWriteEvidence).toBe(true)
    expect(dims.verificationEvidence.testExecutionEvidence).toBe(true)
    expect(dims.agentSelfVerified).toBe(true)
  })

  it('D8 heredoc 后类型检查及单元测试：分别识别 typecheck/test 且全部通过', () => {
    const command = [
      "cat > src/inventory.ts <<'EOF'",
      'export const value = 1',
      'EOF',
      'tsc --noEmit -p tsconfig.json; echo tsc:$?',
      "bun test; echo test:$?",
    ].join('\n')
    const output = [
      'tsc:0',
      'bun test v1.4.5 (a7733435c)',
      '',
      'tests/inventory-existing.test.ts:',
      '(pass) inventory basics [0.26ms]',
      '',
      ' 1 pass',
      ' 0 fail',
      'test:0',
    ].join('\n')
    const evidence = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: { command },
      result: { content: output },
      execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
      succeeded: true,
    })!
    expect(evidence.hasFileWrite).toBe(true)
    expect(evidence.hasTypecheck).toBe(true)
    expect(evidence.hasTestExecution).toBe(true)
    expect(evidence.typecheckOutcome).toBe('passed')
    expect(evidence.testOutcome).toBe('passed')
    expect(evidence.overallOutcome).toBe('passed')
    expect(evidence.verificationAfterLastWrite).toBe(true)
  })

  it('D9 测试失败后其他命令成功：不得被整体退出码或后续成功覆盖', () => {
    const command = "bun test 2>&1; echo done"
    const output = [
      'bun test v1.4.5 (a7733435c)',
      '',
      'tests/a.test.ts:',
      '(fail) broken test',
      '',
      ' 0 pass',
      ' 1 fail',
      '',
      'done',
    ].join('\n')
    const evidence = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: { command },
      result: { content: output },
      execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
      succeeded: true,
    })!
    expect(evidence.hasTestExecution).toBe(true)
    expect(evidence.testOutcome).toBe('failed')
    expect(evidence.overallOutcome).toBe('failed')

    const withMarker = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: { command: "bun test; echo test:$?; echo all-ok" },
      result: { content: 'bun test v1.4.5\n 0 pass\n 1 fail\ntest:1\nall-ok' },
      execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
      succeeded: true,
    })!
    expect(withMarker.testOutcome).toBe('failed')
    expect(withMarker.overallOutcome).toBe('failed')

    const dims = computeAgentExecutionDimensions({
      evidence: {
        finalText: '已完成',
        runtimeStatus: 'completed',
        toolCalls: [
          { name: 'edit', status: 'ok', input: { path: 'src/a.ts', edits: 1 } },
          {
            name: 'bash',
            status: 'ok',
            input: { command },
            output,
            execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
            verification: evidence,
          },
          {
            name: 'bash',
            status: 'ok',
            input: { command: 'bun test' },
            output: 'bun test v1.4.5\n 1 pass\n 0 fail',
            execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
          },
        ],
      },
      checks: [{ id: 'c', passed: true }],
    })
    expect(dims.agentSelfVerified).toBe(false)
    expect(dims.agentSelfVerificationOutcome).toBe('failed')
  })

  it('D10 命令摘要截断不丢失验证证据：截断前结构化证据仍参与判定，旧截断记录保持 UNKNOWN', () => {
    const longBody = Array.from({ length: 40 }, (_, i) => `export const v${i} = ${i}`).join('\n')
    const command = [
      "cat > src/inventory.ts <<'EOF'",
      longBody,
      'EOF',
      'tsc --noEmit -p tsconfig.json; echo tsc:$?',
      "bun test; echo test:$?",
    ].join('\n')
    expect(command.length).toBeGreaterThan(300)
    const compact = compactToolInput('bash', { command }) as { command: string }
    expect(compact.command.length).toBe(301)
    expect(compact.command.endsWith('…')).toBe(true)

    const evidence = deriveToolVerificationEvidence({
      toolName: 'bash',
      args: { command },
      result: { content: 'tsc:0\nbun test v1.4.5\n 1 pass\n 0 fail\ntest:0' },
      execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
      succeeded: true,
    })!
    expect(evidence.truncatedSummary).toBeUndefined()
    expect(evidence.overallOutcome).toBe('passed')

    const dimsWithStructured = computeAgentExecutionDimensions({
      evidence: {
        finalText: '完成',
        runtimeStatus: 'completed',
        toolCalls: [
          { name: 'bash', status: 'ok', input: { command: compact.command }, verification: evidence },
        ],
      },
      checks: [{ id: 'c', passed: true }],
    })
    expect(dimsWithStructured.agentSelfVerified).toBe(true)

    // 旧记录只有被截断的命令摘要且没有结构化证据：保留 UNKNOWN，不拿输出里的 test:0 硬判成功。
    const legacyDims = computeAgentExecutionDimensions({
      evidence: {
        finalText: '完成',
        runtimeStatus: 'completed',
        toolCalls: [
          {
            name: 'bash',
            status: 'ok',
            input: { command: compact.command },
            output: 'tsc:0\nbun test v1.4.5\n 1 pass\n 0 fail\ntest:0',
            execution: { exitCode: 0, terminationSignal: null, timedOut: false, cancelled: false },
          },
        ],
      },
      checks: [{ id: 'c', passed: true }],
    })
    expect(legacyDims.agentSelfVerified).toBe(false)
    expect(legacyDims.agentSelfVerificationOutcome).toBe('unknown')
  })

  it('D11 多任务串行诊断完整落盘：逐任务文件与批次 JSON/JSONL 同时保留', () => {
    const dir = tempDir()
    const sink = createDiagnosticsBatch(dir, { batchId: 'd11-batch' })
    const counts = [5, 3, 5]
    const ids = ['A1', 'A4', 'B1']
    ids.forEach((taskId, taskIndex) => {
      const key = sink.registerTask(taskId, taskId)
      const diagnostics = Array.from({ length: counts[taskIndex]! }, (_, i) => ({
        requestId: `r-${taskId}-${i + 1}`,
        localRequestId: `proxy-req-${i + 1}`,
        sequence: i + 1,
        taskId,
        runId: taskId,
        requestKind: i === 0 ? 'initial' : 'tool-followup',
        startedAt: i + 1,
        outcome: 'completed',
        finishReason: 'tool_calls',
      }))
      const events = diagnostics.map((diagnostic) => ({
        event: 'completed' as const,
        taskId,
        runId: taskId,
        loggedAt: diagnostic.startedAt,
        record: diagnostic,
      }))
      sink.finalizeTask({ taskKey: key, taskId, runId: taskId, diagnostics, events })
    })
    const stats = sink.finish()
    expect(stats.taskCount).toBe(3)
    expect(stats.requestCount).toBe(13)
    const json = JSON.parse(readFileSync(join(dir, 'request-diagnostics.json'), 'utf8')) as {
      tasks: Array<{ taskId: string; diagnostics: unknown[] }>
      diagnostics: unknown[]
      requestCount: number
    }
    expect(json.tasks.map((task) => task.diagnostics.length)).toEqual([5, 3, 5])
    expect(json.diagnostics).toHaveLength(13)
    const jsonl = readFileSync(join(dir, 'request-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { taskId: string; localRequestId: string; scopedRequestId?: string })
    expect(jsonl).toHaveLength(13)
    expect(new Set(jsonl.map((line) => line.scopedRequestId)).size).toBe(13)
    const taskFiles = readdirSync(join(dir, 'request-diagnostics.tasks')).filter((name) =>
      name.endsWith('.json'),
    )
    expect(taskFiles).toHaveLength(3)
  })

  it('D12 多任务并发诊断完整落盘：并发任务不互相覆盖', async () => {
    const dir = tempDir()
    const sink = createDiagnosticsBatch(dir, { batchId: 'd12-batch' })
    await Promise.all(
      ['T1', 'T2', 'T3'].map(async (taskId, taskIndex) => {
        const key = sink.registerTask(taskId, taskId)
        await new Promise((resolve) => setTimeout(resolve, taskIndex * 5))
        for (let i = 0; i < 2; i += 1) {
          const diagnostic = {
            requestId: `${taskId}-${i}`,
            localRequestId: `proxy-req-${i + 1}`,
            sequence: i + 1,
            taskId,
            runId: taskId,
            requestKind: 'initial',
            startedAt: i + 1,
            outcome: 'completed',
          }
          sink.record({
            taskKey: key,
            taskId,
            runId: taskId,
            diagnostic,
            event: 'completed',
            loggedAt: Date.now(),
          })
        }
        const diagnostics = [1, 2].map((seq) => ({
          requestId: `${taskId}-${seq - 1}`,
          localRequestId: `proxy-req-${seq}`,
          sequence: seq,
          taskId,
          runId: taskId,
          requestKind: 'initial',
          startedAt: seq,
          outcome: 'completed',
        }))
        sink.finalizeTask({
          taskKey: key,
          taskId,
          runId: taskId,
          diagnostics,
          events: diagnostics.map((diagnostic) => ({
            event: 'completed' as const,
            taskId,
            runId: taskId,
            loggedAt: diagnostic.startedAt,
            record: diagnostic,
          })),
        })
      }),
    )
    const stats = sink.finish()
    expect(stats.taskCount).toBe(3)
    expect(stats.requestCount).toBe(6)
    const json = JSON.parse(readFileSync(join(dir, 'request-diagnostics.json'), 'utf8')) as {
      tasks: Array<{ taskId: string }>
      diagnostics: unknown[]
    }
    expect(json.tasks.map((task) => task.taskId).sort()).toEqual(['T1', 'T2', 'T3'])
    expect(json.diagnostics).toHaveLength(6)
  })

  it('D13 请求编号跨任务重复：scoped 身份与代理前缀避免冲突覆盖', async () => {
    const dir = tempDir()
    const sink = createDiagnosticsBatch(dir, { batchId: 'd13-batch' })
    for (const taskId of ['TASK-A', 'TASK-B']) {
      const key = sink.registerTask(taskId, taskId)
      const diagnostic = {
        requestId: 'same-provider-request-id',
        localRequestId: 'proxy-req-1',
        sequence: 1,
        taskId,
        runId: taskId,
        requestKind: 'initial',
        startedAt: 1,
        outcome: 'completed',
      }
      sink.finalizeTask({
        taskKey: key,
        taskId,
        runId: taskId,
        diagnostics: [diagnostic],
        events: [{ event: 'completed', taskId, runId: taskId, loggedAt: 1, record: diagnostic }],
      })
    }
    sink.finish()
    const json = JSON.parse(readFileSync(join(dir, 'request-diagnostics.json'), 'utf8')) as {
      diagnostics: Array<{ scopedRequestId: string; localRequestId: string }>
    }
    expect(json.diagnostics).toHaveLength(2)
    expect(new Set(json.diagnostics.map((item) => item.scopedRequestId)).size).toBe(2)
    expect(json.diagnostics[0]!.localRequestId).toBe(json.diagnostics[1]!.localRequestId)

    const base = upstream(() => new Response(sseText('ok'), { headers: { 'Content-Type': 'text/event-stream' } }))
    const proxyA = createRecordingProxy(base, { taskId: 'TASK-A', requestIdPrefix: 'TASK-A' })
    const proxyB = createRecordingProxy(base, { taskId: 'TASK-B', requestIdPrefix: 'TASK-B' })
    cleanups.push(() => proxyA.stop(), () => proxyB.stop())
    for (const proxy of [proxyA, proxyB]) {
      const res = await fetch(`${proxy.baseUrl}/chat/completions`, {
        method: 'POST',
        body: chatRequest(),
        headers: { 'Content-Type': 'application/json' },
      })
      await res.text()
      await proxy.waitForIdle(2000)
    }
    expect(proxyA.diagnostics[0]!.localRequestId).toBe('TASK-A-req-1')
    expect(proxyB.diagnostics[0]!.localRequestId).toBe('TASK-B-req-1')
    expect(proxyA.diagnostics[0]!.localRequestId).not.toBe(proxyB.diagnostics[0]!.localRequestId)
  })

  it('D14 后续任务失败不覆盖前序记录：已完成任务快照保留', () => {
    const dir = tempDir()
    const sink = createDiagnosticsBatch(dir, { batchId: 'd14-batch' })
    const key1 = sink.registerTask('A1', 'A1')
    const diag1 = {
      requestId: 'a1-r1',
      localRequestId: 'proxy-req-1',
      sequence: 1,
      taskId: 'A1',
      runId: 'A1',
      requestKind: 'initial',
      startedAt: 1,
      outcome: 'completed',
    }
    sink.finalizeTask({
      taskKey: key1,
      taskId: 'A1',
      runId: 'A1',
      diagnostics: [diag1],
      events: [{ event: 'completed', taskId: 'A1', runId: 'A1', loggedAt: 1, record: diag1 }],
    })
    const key2 = sink.registerTask('B1', 'B1')
    sink.record({
      taskKey: key2,
      taskId: 'B1',
      runId: 'B1',
      diagnostic: {
        requestId: 'b1-r1',
        localRequestId: 'proxy-req-1',
        sequence: 1,
        taskId: 'B1',
        runId: 'B1',
        requestKind: 'initial',
        startedAt: 2,
        outcome: 'error',
        error: 'network failed',
      },
      event: 'completed',
      loggedAt: 2,
    })
    // 模拟后续任务失败（未正常 finalize），前序任务仍应保留在批次汇总中。
    sink.finish()
    const json = JSON.parse(readFileSync(join(dir, 'request-diagnostics.json'), 'utf8')) as {
      tasks: Array<{ taskId: string; diagnostics: unknown[] }>
      diagnostics: unknown[]
    }
    expect(json.tasks.some((task) => task.taskId === 'A1')).toBe(true)
    expect(json.diagnostics).toHaveLength(1)
    const jsonl = readFileSync(join(dir, 'request-diagnostics.jsonl'), 'utf8')
    expect(jsonl).toContain('A1')
    expect(jsonl).toContain('B1')
  })

  it('D15 JSONL、JSON 与报告统计一致：请求计数与双口径成功率一致输出', () => {
    const dir = tempDir()
    const sink = createDiagnosticsBatch(dir, { batchId: 'd15-batch' })
    const counts = [5, 3, 5]
    for (const [index, taskId] of ['A1', 'A4', 'B1'].entries()) {
      const key = sink.registerTask(taskId, taskId)
      const diagnostics = Array.from({ length: counts[index]! }, (_, i) => ({
        requestId: `${taskId}-${i}`,
        localRequestId: `proxy-req-${i + 1}`,
        sequence: i + 1,
        taskId,
        runId: taskId,
        requestKind: 'initial',
        startedAt: i + 1,
        outcome: 'completed',
      }))
      sink.finalizeTask({
        taskKey: key,
        taskId,
        runId: taskId,
        diagnostics,
        events: diagnostics.map((diagnostic) => ({
          event: 'completed' as const,
          taskId,
          runId: taskId,
          loggedAt: diagnostic.startedAt,
          record: diagnostic,
        })),
      })
    }
    sink.finish()
    const diagnosticsJson = JSON.parse(
      readFileSync(join(dir, 'request-diagnostics.json'), 'utf8'),
    ) as { requestCount: number; tasks: Array<{ diagnostics: unknown[] }> }
    const jsonlLines = readFileSync(join(dir, 'request-diagnostics.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { scopedRequestId: string })
    expect(diagnosticsJson.requestCount).toBe(13)
    expect(diagnosticsJson.tasks.reduce((sum, task) => sum + task.diagnostics.length, 0)).toBe(13)
    expect(new Set(jsonlLines.map((line) => line.scopedRequestId)).size).toBe(13)

    const evaluations = [
      makeEvaluation({
        taskId: 'A1',
        toolCallCounts: { total: 5, succeeded: 4, failed: 1, unknown: 0 },
        dimensions: [
          { key: 'functional', label: '功能', weight: 40, applicable: true, ratio: 1, earned: 40 },
          { key: 'toolExecution', label: '工具', weight: 5, applicable: true, ratio: 0.8, earned: 4 },
        ],
      }),
      makeEvaluation({
        taskId: 'A4',
        toolCallCounts: { total: 2, succeeded: 2, failed: 0, unknown: 0 },
        dimensions: [
          { key: 'functional', label: '功能', weight: 40, applicable: true, ratio: 1, earned: 40 },
          { key: 'toolExecution', label: '工具', weight: 5, applicable: true, ratio: 1, earned: 5 },
        ],
      }),
      makeEvaluation({
        taskId: 'B1',
        toolCallCounts: { total: 4, succeeded: 3, failed: 1, unknown: 0 },
        dimensions: [
          { key: 'functional', label: '功能', weight: 40, applicable: true, ratio: 1, earned: 40 },
          { key: 'toolExecution', label: '工具', weight: 5, applicable: true, ratio: 0.75, earned: 3.75 },
        ],
      }),
    ]
    const report = buildEvaluationReport({
      mode: 'offline',
      dataSource: 'offline',
      evaluations,
      extras: { plannedTasks: 3 },
    })
    expect(report.summary.toolSuccessRateByTask).toBe(0.85)
    expect(report.summary.toolSuccessRateByCall).toBe(0.8182)
    expect(report.summary.toolCallSuccessCount).toBe(9)
    expect(report.summary.toolCallTotalCount).toBe(11)
    const markdown = renderMarkdownReport(report)
    const html = renderHtmlReport(report)
    expect(markdown).toContain('0.85')
    expect(markdown).toContain('9/11')
    expect(html).toContain('0.85')
    expect(html).toContain('9/11')
  })

  it('D16 自主验证与独立验收分离：独立验收通过不等于自主已验证，反之亦然', () => {
    const acceptanceOnly = computeAgentExecutionDimensions({
      evidence: {
        finalText: '',
        runtimeStatus: 'completed',
        toolCalls: [{ name: 'write', status: 'ok', input: { path: 'src/a.ts' } }],
      },
      checks: [{ id: 'hidden', passed: true }],
      changedFiles: ['src/a.ts'],
    })
    expect(acceptanceOnly.functionalAcceptancePassed).toBe(true)
    expect(acceptanceOnly.verificationEvidence.independentAcceptanceEvidence).toBe(true)
    expect(acceptanceOnly.agentSelfVerified).toBe(false)
    expect(acceptanceOnly.agentSelfVerificationOutcome).toBe('not-attempted')

    const selfVerifiedOnly = computeAgentExecutionDimensions({
      evidence: {
        finalText: '',
        runtimeStatus: 'completed',
        toolCalls: [
          { name: 'edit', status: 'ok', input: { path: 'src/a.ts', edits: 1 } },
          { name: 'bash', status: 'ok', input: { command: 'bun test' } },
        ],
      },
      checks: [{ id: 'hidden', passed: false }],
      changedFiles: ['src/a.ts'],
    })
    expect(selfVerifiedOnly.functionalAcceptancePassed).toBe(false)
    expect(selfVerifiedOnly.verificationEvidence.independentAcceptanceEvidence).toBe(false)
    expect(selfVerifiedOnly.agentSelfVerified).toBe(true)
    expect(selfVerifiedOnly.agentSelfVerificationOutcome).toBe('passed')
  })

  it('D17 工具成功率两种分母正确：任务维度平均与逐调用统计分别展示', () => {
    const evaluations = [
      makeEvaluation({
        taskId: 'A1',
        toolCallCounts: { total: 5, succeeded: 4, failed: 1, unknown: 0 },
        dimensions: [
          { key: 'functional', label: '功能', weight: 40, applicable: true, ratio: 1, earned: 40 },
          { key: 'toolExecution', label: '工具', weight: 5, applicable: true, ratio: 0.8, earned: 4 },
        ],
      }),
      makeEvaluation({
        taskId: 'A4',
        toolCallCounts: { total: 2, succeeded: 2, failed: 0, unknown: 0 },
        dimensions: [
          { key: 'functional', label: '功能', weight: 40, applicable: true, ratio: 1, earned: 40 },
          { key: 'toolExecution', label: '工具', weight: 5, applicable: true, ratio: 1, earned: 5 },
        ],
      }),
      makeEvaluation({
        taskId: 'B1',
        toolCallCounts: { total: 4, succeeded: 3, failed: 1, unknown: 0 },
        dimensions: [
          { key: 'functional', label: '功能', weight: 40, applicable: true, ratio: 1, earned: 40 },
          { key: 'toolExecution', label: '工具', weight: 5, applicable: true, ratio: 0.75, earned: 3.75 },
        ],
      }),
    ]
    const report = buildEvaluationReport({
      mode: 'offline',
      dataSource: 'offline',
      evaluations,
      extras: { plannedTasks: 3 },
    })
    expect(report.summary.toolSuccessRateByTask).toBe(0.85)
    expect(report.summary.toolSuccessRateByTaskDisplay).toContain('按任务维度平均')
    expect(report.summary.toolSuccessRateByTaskDisplay).toContain('3')
    expect(report.summary.toolSuccessRateByCall).toBe(0.8182)
    expect(report.summary.toolSuccessRateByCallDisplay).toContain('9/11（81.82%')
    expect(report.summary.toolSuccessRateByCallDisplay).toContain('按实际调用次数')
  })

  it('D18 功能完成但最终答复缺失：不计入端到端完整交付，单列统计', () => {
    const classification = classifyCompletion({
      status: 'completed',
      completed: true,
      falseCompletion: false,
      codeChangesCompleted: true,
      functionalAcceptancePassed: true,
      agentSelfVerified: false,
      agentFinalAnswerCompleted: false,
      runtimeStatus: 'completed',
    })
    expect(classification).toBe('code-completed-final-answer-missing')

    const evaluation = makeEvaluation({
      taskId: 'A4',
      agentFinalAnswerCompleted: false,
      finalAnswerNormalTermination: false,
      completionClassification: classification,
      terminationClassification: 'conflict-unknown',
    })
    const report = buildEvaluationReport({
      mode: 'offline',
      dataSource: 'offline',
      evaluations: [evaluation],
      extras: { plannedTasks: 1 },
    })
    expect(report.summary.functionalAcceptanceRateDisplay).toBe('1/1（100.0%）')
    expect(report.summary.finalAnswerCompletionRateDisplay).toBe('0/1（0.0%）')
    expect(report.summary.endToEndDeliveryRateDisplay).toBe('0/1（0.0%）')
    expect(report.summary.statusCompletedFinalAnswerMissing).toBe(1)
    const markdown = renderMarkdownReport(report)
    expect(markdown).toContain('端到端完整交付率')
    expect(markdown).toContain('状态 completed 但最终答复未完成')
    expect(renderHtmlReport(report)).toContain('端到端完整交付率')
  })
})
