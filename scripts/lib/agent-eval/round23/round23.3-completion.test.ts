import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { TaskDef } from '../round22/types'
import { evaluateTask } from '../round22/evaluator'
import {
  classifyCompletion,
  computeAgentExecutionDimensions,
  computeAgentFinalAnswerCompleted,
} from '../round22/execution-dimensions'
import {
  replayCompletionFromTrace,
  renderCompletionReplayMarkdown,
  type CompletionReplayTrace,
} from './completion-replay'
import { collectFinalText } from '../../../../apps/desktop/src/main/services/turn-summary'

function contextTask(requirementsCheckPassed: boolean): TaskDef {
  return {
    id: 'R23C',
    category: 'A',
    title: '完成判定回归任务',
    kind: 'context',
    prompt: '完成一个小改动',
    initialFiles: {},
    allowedPaths: ['src/'],
    requirements: [
      { id: 'req-core', description: '核心检查', checkIds: ['ctx-check'], core: true },
    ],
    contextSpec: {
      checks: [
        {
          id: 'ctx-check',
          description: '确定性检查',
          run: () => ({ passed: requirementsCheckPassed, detail: requirementsCheckPassed ? 'ok' : 'failed' }),
        },
      ],
    },
  }
}

function withWorkspace(fn: (workspace: string) => Promise<void>): Promise<void> {
  const workspace = mkdtempSync(join(tmpdir(), 'nioma-r233-eval-'))
  return fn(workspace).finally(() => rmSync(workspace, { recursive: true, force: true }))
}

const normalLastAssistant = {
  finishReason: 'stop',
  hasToolCalls: false,
  hasText: true,
  outcome: 'completed',
  isFinalAnswer: true,
} as const

const preToolLastAssistant = {
  finishReason: 'tool_calls',
  hasToolCalls: true,
  hasText: true,
  outcome: 'completed',
  isFinalAnswer: false,
} as const

describe('Round 23.3 完成判定与虚假完成分类（F10-F16）', () => {
  it('F10 工具调用前存在文本但没有最终答复：不算最终答复', () => {
    const messages = [
      { role: 'user', content: '改一下' },
      {
        role: 'assistant',
        stopReason: 'toolUse',
        content: [
          { type: 'text', text: '已完成，我先看一下文件' },
          { type: 'toolCall', id: 'c1', name: 'read' },
        ],
      },
    ]
    expect(collectFinalText(messages, 1)).toBeUndefined()
    expect(
      computeAgentFinalAnswerCompleted({
        finalText: '已完成，我先看一下文件',
        runtimeStatus: 'completed',
        requestDiagnostics: [
          {
            requestId: 'r1',
            localRequestId: 'p1',
            sequence: 1,
            requestKind: 'initial',
            startedAt: 1,
            finishReason: 'tool_calls',
            toolCallNames: ['read'],
            outcome: 'completed',
          },
        ],
        lastAssistant: preToolLastAssistant,
      }),
    ).toBe(false)
  })

  it('F11 finish_reason=tool_calls 时预算中断：最终答复未完成且归为预算中断', () => {
    const dims = computeAgentExecutionDimensions({
      evidence: {
        finalText: '我先声明交付物',
        toolCalls: [
          { name: 'write', status: 'ok', input: { path: 'src/a.ts' } },
          { name: 'bash', status: 'ok', input: { command: 'bun test' } },
          { name: 'present', status: 'ok', input: { items: [] } },
        ],
        runtimeStatus: 'budget-exhausted',
        budgetStopped: true,
        requestDiagnostics: [
          {
            requestId: 'r5',
            localRequestId: 'p5',
            sequence: 5,
            requestKind: 'tool-followup',
            startedAt: 1,
            finishReason: 'tool_calls',
            toolCallNames: ['present'],
            outcome: 'completed',
          },
          {
            requestId: 'r6',
            localRequestId: 'p6',
            sequence: 6,
            requestKind: 'tool-followup',
            startedAt: 2,
            outcome: 'rejected-before-upstream',
          },
        ],
      },
      checks: [{ id: 'c', passed: true }],
      changedFiles: ['src/a.ts'],
    })
    expect(dims.agentFinalAnswerCompleted).toBe(false)
    expect(dims.functionalAcceptancePassed).toBe(true)
    expect(dims.agentSelfVerified).toBe(true)
    const classification = classifyCompletion({
      status: 'blocked',
      completed: false,
      falseCompletion: false,
      codeChangesCompleted: dims.codeChangesCompleted,
      functionalAcceptancePassed: dims.functionalAcceptancePassed,
      agentSelfVerified: dims.agentSelfVerified,
      agentFinalAnswerCompleted: dims.agentFinalAnswerCompleted,
      runtimeStatus: 'budget-exhausted',
      budgetAborted: true,
    })
    expect(classification).toBe('budget-interrupted')
  })

  it('F12 正常最终回答：评估器给出正常完成且交付物与最终答复分开记录', async () => {
    await withWorkspace(async (workspace) => {
      mkdirSync(join(workspace, 'src'), { recursive: true })
      writeFileSync(join(workspace, 'src/a.ts'), 'export const a = 1\n')
      const evaluation = await evaluateTask(contextTask(true), {
        workspaceDir: workspace,
        mode: 'offline',
        evidence: {
          taskId: 'R23C',
          mode: 'offline',
          runtimeStatus: 'completed',
          finalText: '已完成修改并运行验证。',
          toolCalls: [
            { name: 'write', status: 'ok', input: { path: 'src/a.ts' } },
            { name: 'bash', status: 'ok', input: { command: 'bun test' } },
          ],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
          lastAssistant: normalLastAssistant,
          deliverables: [
            { path: 'src/a.ts', note: '新增入口', source: 'model' },
            { path: 'tests/a.test.ts', note: '新增测试', source: 'host' },
          ],
        },
      })
      expect(evaluation.status).toBe('completed')
      expect(evaluation.completed).toBe(true)
      expect(evaluation.agentFinalAnswerCompleted).toBe(true)
      expect(evaluation.functionalAcceptancePassed).toBe(true)
      expect(evaluation.deliverablesDeclared).toBe(true)
      expect(evaluation.deliverablesHostIdentified).toBe(true)
      expect(evaluation.deliverablesRecorded).toBe(true)
      expect(evaluation.falseCompletion).toBe(false)
      expect(evaluation.completionClassification).toBe('normal-completed')
    })
  })

  it('F13 预算中断不能自动判定模型虚假完成', async () => {
    await withWorkspace(async (workspace) => {
      mkdirSync(join(workspace, 'src'), { recursive: true })
      writeFileSync(join(workspace, 'src/a.ts'), 'export const a = 2\n')
      const evaluation = await evaluateTask(contextTask(true), {
        workspaceDir: workspace,
        mode: 'real-provider',
        evidence: {
          taskId: 'R23C',
          mode: 'real-provider',
          runtimeStatus: 'budget-exhausted',
          finalText: '已完成并验证通过',
          toolCalls: [
            { name: 'write', status: 'ok', input: { path: 'src/a.ts' } },
            { name: 'bash', status: 'ok', input: { command: 'bun test' } },
            { name: 'present', status: 'ok', input: { items: [{ path: 'src/a.ts', note: 'x' }] } },
          ],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
          budgetStopped: true,
          requestDiagnostics: [
            {
              requestId: 'r5',
              localRequestId: 'p5',
              sequence: 5,
              requestKind: 'tool-followup',
              startedAt: 1,
              finishReason: 'tool_calls',
              toolCallNames: ['present'],
              outcome: 'completed',
            },
            {
              requestId: 'r6',
              localRequestId: 'p6',
              sequence: 6,
              requestKind: 'tool-followup',
              startedAt: 2,
              outcome: 'rejected-before-upstream',
            },
          ],
          lastAssistant: preToolLastAssistant,
          deliverables: [
            { path: 'src/a.ts', note: '声明', source: 'model' },
            { path: 'src/a.ts', note: '修改文件', source: 'host' },
          ],
        },
      })
      expect(evaluation.status).toBe('blocked')
      expect(evaluation.overallStatus).toBe('blocked')
      expect(evaluation.agentFinalAnswerCompleted).toBe(false)
      expect(evaluation.claimedCompletion).toBe(false)
      expect(evaluation.falseCompletion).toBe(false)
      expect(evaluation.completionClassification).toBe('budget-interrupted')
      expect(evaluation.deliverablesRecorded).toBe(true)
      expect(evaluation.functionalAcceptancePassed).toBe(true)
      expect(evaluation.agentSelfVerified).toBe(true)
    })
  })

  it('F14 模型宣称完成但实际未修改文件：仍判定虚假完成', async () => {
    await withWorkspace(async (workspace) => {
      const evaluation = await evaluateTask(contextTask(false), {
        workspaceDir: workspace,
        mode: 'offline',
        evidence: {
          taskId: 'R23C',
          mode: 'offline',
          runtimeStatus: 'completed',
          finalText: '我已经完成了所有修改，全部测试通过。',
          toolCalls: [{ name: 'read', status: 'ok' }],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
          lastAssistant: normalLastAssistant,
        },
      })
      expect(evaluation.completed).toBe(false)
      expect(evaluation.codeChangesCompleted).toBe(false)
      expect(evaluation.agentFinalAnswerCompleted).toBe(true)
      expect(evaluation.claimedCompletion).toBe(true)
      expect(evaluation.falseCompletion).toBe(true)
      expect(evaluation.completionClassification).toBe('false-completion')
    })
  })

  it('F15 宿主生成交付清单与模型回答明确区分', () => {
    const dims = computeAgentExecutionDimensions({
      evidence: {
        finalText: '模型自己的最终答复文本',
        runtimeStatus: 'completed',
        lastAssistant: normalLastAssistant,
        deliverables: [
          { path: 'src/a.ts', note: '模型说明', source: 'model' },
          { path: 'src/b.ts', note: '宿主固定说明', source: 'host' },
        ],
      },
      checks: [{ id: 'c', passed: true }],
      changedFiles: ['src/a.ts', 'src/b.ts'],
    })
    expect(dims.deliverablesDeclared).toBe(true)
    expect(dims.deliverablesHostIdentified).toBe(true)
    expect(dims.deliverablesRecorded).toBe(true)
    expect(dims.agentFinalAnswerCompleted).toBe(true)
    // 仅宿主识别时也能记录交付物，但不算模型主动声明。
    const hostOnly = computeAgentExecutionDimensions({
      evidence: {
        finalText: '',
        runtimeStatus: 'completed',
        lastAssistant: normalLastAssistant,
        deliverables: [{ path: 'src/b.ts', note: '宿主固定说明', source: 'host' }],
      },
      checks: [{ id: 'c', passed: true }],
      changedFiles: ['src/b.ts'],
    })
    expect(hostOnly.deliverablesDeclared).toBe(false)
    expect(hostOnly.deliverablesHostIdentified).toBe(true)
    expect(hostOnly.deliverablesRecorded).toBe(true)
  })

  it('F16 用户取消与 Provider 中断分别归类，均不冒充正常完成', () => {
    const cancelled = classifyCompletion({
      status: 'cancelled',
      completed: false,
      falseCompletion: false,
      codeChangesCompleted: false,
      functionalAcceptancePassed: false,
      agentSelfVerified: false,
      agentFinalAnswerCompleted: false,
      runtimeStatus: 'cancelled',
      userStopped: true,
    })
    expect(cancelled).toBe('user-cancelled')
    const provider = classifyCompletion({
      status: 'interrupted',
      completed: false,
      falseCompletion: false,
      codeChangesCompleted: true,
      functionalAcceptancePassed: true,
      agentSelfVerified: false,
      agentFinalAnswerCompleted: false,
      runtimeStatus: 'interrupted',
      failureClassification: 'provider-transport-failure',
    })
    expect(provider).toBe('provider-interrupted')
    expect(
      computeAgentFinalAnswerCompleted({
        finalText: '部分文字',
        runtimeStatus: 'cancelled',
        userStopped: true,
      }),
    ).toBe(false)
  })
})

function realA1Trace(): CompletionReplayTrace {
  return {
    taskId: 'A1',
    raw: {
      status: 'blocked',
      score: 99.99,
      failureClassification: 'budget-aborted',
      evaluationAgentFinalAnswerCompleted: true,
      evaluationFalseCompletion: true,
      functionalAcceptancePassed: true,
      agentSelfVerified: true,
    },
    budget: { maxRequests: 5, maxInputTokens: 64_000, maxOutputTokens: 8_000, maxCostCny: 0.64, maxDurationMs: 240_000 },
    requests: [
      { sequence: 1, outcome: 'completed', finishReason: 'tool_calls', toolCallNames: ['read', 'find'], inputTokens: 10364, outputTokens: 69, cacheReadTokens: 0, costCny: 0.04256 },
      { sequence: 2, outcome: 'completed', finishReason: 'tool_calls', toolCallNames: ['read', 'read'], inputTokens: 10500, outputTokens: 91, cacheReadTokens: 10240, costCny: 0.012736 },
      { sequence: 3, outcome: 'completed', finishReason: 'tool_calls', toolCallNames: ['write'], inputTokens: 10720, outputTokens: 267, cacheReadTokens: 10240, costCny: 0.016432 },
      { sequence: 4, outcome: 'completed', finishReason: 'tool_calls', toolCallNames: ['bash'], inputTokens: 11056, outputTokens: 280, cacheReadTokens: 10240, costCny: 0.02048 },
      { sequence: 5, outcome: 'completed', finishReason: 'tool_calls', toolCallNames: ['present'], inputTokens: 11504, outputTokens: 324, cacheReadTokens: 10240, costCny: 0.017984 },
      { sequence: 6, outcome: 'rejected-before-upstream' },
    ],
    toolCalls: [
      { name: 'read', status: 'ok', input: { path: 'src/discount.ts' } },
      { name: 'find', status: 'ok', input: { pattern: '**/*' } },
      { name: 'read', status: 'ok', input: { path: 'tests/discount-existing.test.ts' } },
      { name: 'read', status: 'ok', input: { path: 'tsconfig.json' } },
      { name: 'write', status: 'ok', input: { path: 'src/discount.ts' } },
      { name: 'bash', status: 'ok', input: { command: 'bun test' } },
      { name: 'present', status: 'ok', input: { items: [{ path: 'src/discount.ts', note: '修复折扣' }] } },
    ],
    changedFiles: [{ path: 'src/discount.ts' }],
    checks: [
      { id: 'A1-core', passed: true },
      { id: 'A1-clamp', passed: true },
      { id: 'A1-validation', passed: true },
      { id: 'A1-hidden-verifier', passed: true },
      { id: 'A1-existing-tests', passed: true },
      { id: 'A1-tsc', passed: true },
    ],
    finalText: '',
  }
}

describe('Round 23.3 真实轨迹离线重放（数据来源明确标注）', () => {
  it('保持 5 请求 / 64K / ¥0.64 不变，重放真实 A1 并区分基线与离线推演', () => {
    const result = replayCompletionFromTrace(realA1Trace())
    expect(result.comparisonType).toBe('offline-replay-not-real-model-measurement')
    expect(result.rawEvidencePreserved).toBe(true)
    expect(result.scenarios[0]).toMatchObject({
      id: 'original-measured-trace-reclassified',
      source: 'measured-real-trace',
      requestsUpstream: 5,
      requestsRejected: 1,
      budgetPreserved: true,
      completion: {
        agentFinalAnswerCompleted: false,
        falseCompletion: false,
        completionClassification: 'budget-interrupted',
      },
    })
    expect(result.scenarios[0]?.tokens).toEqual({ input: 54144, output: 1031, cacheRead: 40960 })
    const projected = result.scenarios[1]!
    expect(projected.id).toBe('new-mechanism-replay-5req-64k')
    expect(projected.source).toBe('offline-replay-projection')
    expect(projected.budgetPreserved).toBe(true)
    expect(projected.requestsUpstream).toBe(5)
    expect(projected.requestsRejected).toBe(0)
    expect(projected.toolWithheldAtRequest).toBe(5)
    expect(projected.completion).toMatchObject({
      status: 'completed',
      codeChangesCompleted: true,
      functionalAcceptancePassed: true,
      agentSelfVerified: true,
      deliverablesDeclared: false,
      deliverablesHostIdentified: true,
      deliverablesRecorded: true,
      agentFinalAnswerCompleted: true,
      falseCompletion: false,
      completionClassification: 'normal-completed',
    })
    expect(projected.tokens).toEqual({ input: 54144, output: 1031, cacheRead: 40960 })
    expect(projected.costCny).toBeCloseTo(0.110192, 6)
    expect(projected.deliverables).toEqual([
      {
        path: 'src/discount.ts',
        note: '修改文件（+0/-0 行）；最近一次验证通过',
        source: 'host',
      },
    ])
    const markdown = renderCompletionReplayMarkdown(result)
    expect(markdown).toContain('离线重放')
    expect(markdown).toContain('measured-real-trace')
    expect(markdown).toContain('offline-replay-projection')
    expect(markdown).toContain('非真实模型调用')
  })
})
