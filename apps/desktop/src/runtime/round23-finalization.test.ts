import { describe, expect, it } from 'vitest'
import {
  checkDeliverables,
  deriveHostDeliverables,
  mergeDeliverables,
  type TurnDeliverable,
} from '@nioma/protocol'
import { TurnBudgetTracker } from './turn-budget'
import { stripToolDeclarationsForFinalAnswer } from './tool-set'
import { buildSystemPreamble } from '../main/services/prompt-context'
import { collectDelegatedDeliverables } from '../main/services/delegation-deliverables'
import { computeAgentExecutionDimensions } from '../../../../scripts/lib/agent-eval/round22/execution-dimensions'

function advance(tracker: TurnBudgetTracker, usage?: { input?: number; output?: number; cacheRead?: number; costCny?: number }) {
  tracker.onRequestStarted()
  tracker.onUsage(usage)
}

describe('Round 23 第三阶段：交付收尾与预算冲突回归（F1-F9/F17-F18）', () => {
  it('F1 修改完成且剩余一次请求：隐藏工具并要求最终答复', () => {
    const tracker = new TurnBudgetTracker({ maxRequests: 3, maxInputTokens: 64_000, maxOutputTokens: 8_000 })
    advance(tracker, { input: 10_000, output: 100 })
    tracker.onToolExecuted('read', { path: 'src/a.ts' }, false)
    tracker.onToolExecuted('write', { path: 'src/a.ts' }, false)
    advance(tracker, { input: 10_500, output: 200 })
    const snap = tracker.snapshot()
    expect(snap.remainingRequests).toBe(1)
    expect(snap.phase).toBe('final-answer-only')
    expect(tracker.shouldWithholdToolsForNextRequest()).toBe(true)
    const reminder = tracker.formatReminder() ?? ''
    expect(reminder).toContain('不要再调用任何工具')
    expect(reminder).toContain('验证未执行')
  })

  it('F2 已验证且剩余一次请求：不再为交付声明消耗最后一次请求', () => {
    const tracker = new TurnBudgetTracker({ maxRequests: 3 })
    advance(tracker, { input: 1000, output: 100 })
    tracker.onToolExecuted('write', { path: 'src/a.ts' }, false)
    advance(tracker, { input: 1200, output: 100 })
    tracker.onToolExecuted('bash', { command: 'bun test' }, false)
    expect(tracker.snapshot().remainingRequests).toBe(1)
    expect(tracker.snapshot().verificationPassed).toBe(true)
    expect(tracker.shouldWithholdToolsForNextRequest()).toBe(true)
    const reminder = tracker.formatReminder() ?? ''
    expect(reminder).toContain('已有最近一次成功验证证据')
    expect(reminder).toContain('交付物由宿主按真实改动记录')
    expect(reminder).not.toContain('验证未执行')
  })

  it('F3 present 调用后仍有模型预算：保留声明且不重置验证状态', () => {
    const tracker = new TurnBudgetTracker({ maxRequests: 5 })
    advance(tracker, { input: 1000, output: 100 })
    tracker.onToolExecuted('write', { path: 'src/a.ts' }, false)
    advance(tracker, { input: 1200, output: 100 })
    tracker.onToolExecuted('bash', { command: 'bun test' }, false)
    advance(tracker, { input: 1400, output: 100 })
    tracker.onToolExecuted('present', { items: [{ path: 'src/a.ts', note: '说明' }] }, false)
    const snap = tracker.snapshot()
    expect(snap.remainingRequests).toBe(2)
    expect(snap.phase).toBe('conserve')
    expect(snap.deliverablesDeclared).toBe(true)
    expect(snap.verificationPassed).toBe(true)
    expect(snap.followupRequestFeasible).toBe(true)
    expect(tracker.shouldWithholdToolsForNextRequest()).toBe(false)
    expect(tracker.formatReminder()).toContain('保留剩余请求空间')
  })

  it('F4 present 调用将耗尽最后一次请求：剥离工具声明并由宿主补交付物', () => {
    const tracker = new TurnBudgetTracker({ maxRequests: 2 })
    advance(tracker, { input: 1000, output: 100 })
    tracker.onToolExecuted('write', { path: 'src/a.ts' }, false)
    expect(tracker.shouldWithholdToolsForNextRequest()).toBe(true)
    const payload = {
      model: 'x',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ type: 'function', function: { name: 'present' } }],
      tool_choice: 'auto',
    }
    const stripped = stripToolDeclarationsForFinalAnswer(payload) as Record<string, unknown>
    expect(stripped).not.toBe(payload)
    expect('tools' in stripped).toBe(false)
    expect('tool_choice' in stripped).toBe(false)
    expect(stripped.messages).toEqual(payload.messages)
    // 原始对象不被就地修改。
    expect(payload.tools).toHaveLength(1)

    const deliverables = mergeDeliverables(
      [],
      deriveHostDeliverables([{ path: 'src/a.ts', added: 4, removed: 1 }]),
    )
    expect(deliverables).toEqual([
      { path: 'src/a.ts', note: '修改文件（+4/-1 行）', source: 'host' },
    ])
  })

  it('F5 文件已修改但验证失败：不伪造通过，不把宿主清单写成已验证', () => {
    const tracker = new TurnBudgetTracker({ maxRequests: 4 })
    advance(tracker, { input: 1000, output: 100 })
    tracker.onToolExecuted('write', { path: 'src/a.ts' }, false)
    advance(tracker, { input: 1200, output: 100 })
    tracker.onToolExecuted('bash', { command: 'bun test' }, true)
    const snap = tracker.snapshot()
    expect(snap.verificationAttempted).toBe(true)
    expect(snap.verificationPassed).toBe(false)
    advance(tracker, { input: 1400, output: 100 })
    const reminder = tracker.formatReminder() ?? ''
    expect(reminder).toContain('最近一次验证未通过')
    expect(reminder).not.toContain('成功验证证据')
    const host = deriveHostDeliverables([{ path: 'src/a.ts', added: 2, removed: 1 }], {
      verification: 'failed',
    })
    expect(host[0]?.note).not.toContain('验证通过')
    const dims = computeAgentExecutionDimensions({
      evidence: {
        finalText: '已完成',
        toolCalls: [
          { name: 'write', status: 'ok' },
          { name: 'bash', status: 'error', error: true, input: { command: 'bun test' } },
        ],
      },
      checks: [{ id: 'c', passed: true }],
      changedFiles: ['src/a.ts'],
    })
    expect(dims.agentSelfVerified).toBe(false)
  })

  it('F6 用户明确要求交付说明：保留 present 声明与说明，宿主只补未声明文件', () => {
    const preamble = buildSystemPreamble(undefined, 'agent', false)
    expect(preamble).toContain('<deliverables>')
    expect(preamble).toContain('用户明确要求交付说明时，在最终答复中逐项说明')
    expect(preamble).toContain('宿主会自动根据真实改动记录交付物')
    const modelDeclared: TurnDeliverable[] = [
      { path: 'src/a.ts', note: '用户要求的交付说明：修复折扣计算', source: 'model' },
    ]
    const merged = mergeDeliverables(
      modelDeclared,
      deriveHostDeliverables([
        { path: 'src/a.ts', added: 3, removed: 1 },
        { path: 'src/b.ts', added: 2, removed: 0 },
      ]),
    )
    expect(merged.find((item) => item.path === 'src/a.ts')).toEqual(modelDeclared[0])
    expect(merged.find((item) => item.path === 'src/b.ts')?.source).toBe('host')
  })

  it('F7 纯问答无文件产出：不生成宿主交付物，也不强制 present', () => {
    expect(deriveHostDeliverables([])).toEqual([])
    const report = checkDeliverables([], [])
    expect(report.hostIdentified).toBe(0)
    expect(report.items).toEqual([])
    const tracker = new TurnBudgetTracker({ maxRequests: 3 })
    advance(tracker, { input: 500, output: 20 })
    expect(tracker.snapshot().changedFiles).toBe(false)
    expect(tracker.snapshot().deliverablesDeclared).toBe(false)
  })

  it('F8 多文件交付：宿主识别全部真实改动且受清单上限约束', () => {
    const changes = Array.from({ length: 35 }, (_, index) => ({
      path: `src/f${index}.ts`,
      added: index + 1,
      removed: 0,
    }))
    const host = deriveHostDeliverables(changes)
    expect(host).toHaveLength(30)
    expect(host.every((item) => item.source === 'host')).toBe(true)
    const report = checkDeliverables(host, changes)
    expect(report.hostIdentified).toBe(30)
    expect(report.changedOnly).toBe(5)
  })

  it('F9 子 Agent 交付物汇总：只读取真实 changedFiles，去重并保留来源', () => {
    const delegated = collectDelegatedDeliverables({
      details: {
        delegated: true,
        results: [
          {
            title: '模块 A',
            role: 'implement',
            delivery: { changedFiles: ['src/a.ts', 'tests/a.test.ts'] },
          },
          {
            title: '失败子任务',
            role: 'implement',
            delivery: { changedFiles: [] },
          },
          {
            title: '模块 B',
            role: 'implement',
            delivery: { changedFiles: ['src/a.ts'] },
          },
        ],
      },
    })
    expect(delegated.map((item) => item.path)).toEqual(['src/a.ts', 'tests/a.test.ts', 'src/a.ts'])
    expect(delegated[0]?.source).toBe('host')
    const merged = mergeDeliverables(delegated, [
      { path: 'src/a.ts', note: '父会话自己登记', source: 'host' },
      { path: 'src/c.ts', note: '修改文件（+1/-0 行）', source: 'host' },
    ])
    expect(merged.filter((item) => item.path === 'src/a.ts')).toHaveLength(1)
    expect(merged.map((item) => item.path)).toEqual(['src/a.ts', 'tests/a.test.ts', 'src/c.ts'])
  })

  it('F17 最后答复收尾只改请求体工具声明，不影响审批与权限边界', () => {
    const payload = {
      model: 'x',
      tools: [
        { type: 'function', function: { name: 'write' } },
        { type: 'function', function: { name: 'present' } },
      ],
    }
    const once = stripToolDeclarationsForFinalAnswer(payload)
    expect((once as { tools?: unknown }).tools).toBeUndefined()
    expect(payload.tools).toHaveLength(2)
    // 非收尾场景原样返回同一对象，不改变普通会话。
    const noTools = { model: 'x', messages: [] }
    expect(stripToolDeclarationsForFinalAnswer(noTools)).toBe(noTools)
    // 需要审批的会话仍保留方案审批规则（未被收尾策略删除）。
    const approval = buildSystemPreamble(undefined, 'agent', true)
    expect(approval).toContain('<plan-approval>')
    expect(approval).toContain('propose_plan')
  })

  it('F18 无预算配置时普通会话正常工作', () => {
    const tracker = new TurnBudgetTracker()
    expect(tracker.snapshot().phase).toBe('disabled')
    expect(tracker.shouldWithholdToolsForNextRequest()).toBe(false)
    expect(tracker.formatReminder()).toBeUndefined()
    const payload = { model: 'x', tools: [{ type: 'function', function: { name: 'read' } }] }
    const withhold = tracker.shouldWithholdToolsForNextRequest()
    expect(withhold).toBe(false)
    // 运行时只在 withhold 为 true 时调用剥离函数；无预算配置不会触碰工具声明。
    const sent = withhold ? stripToolDeclarationsForFinalAnswer(payload) : payload
    expect(sent).toBe(payload)
    expect((sent as { tools?: unknown }).tools).toHaveLength(1)
  })
})
