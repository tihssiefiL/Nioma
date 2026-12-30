import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import {
  buildSystemPreamble,
  buildTurnPromptParts,
  dedupePromptSections,
  formatFailureContinuityReminder,
  formatTaskContinuityReminder,
} from './prompt-context'
import { buildSessionToolset, shouldRegisterPlanTool } from '../../runtime/tool-set'
import { createTurnBudgetTracker } from '../../runtime/turn-budget'
import { buildRealToolCatalog } from './real-tool-definitions'
import { resolveChildRoleConfig } from './child-session-policy'
import { TOOL_COPY_OVERRIDES } from './tool-model-copy'
import { MemoryStore } from './memory-store'
import { contextMemories } from './memory-retrieval'
import { visibleMemories } from './memory-scope'
import { withSpill, SPILL_THRESHOLD } from './tool-governance'

function fakeTool(name: string): ToolDefinition {
  return {
    name,
    label: name,
    description: `${name} description`,
    parameters: { type: 'object', properties: {} },
    promptSnippet: '',
    execute: async () => ({ content: [{ type: 'text', text: '' }], details: {} }),
  } as unknown as ToolDefinition
}

describe('Round 24 低风险上下文优化', () => {
  it('静态系统提示前缀稳定：动态记忆/待办/计划只追加在静态规则之后，变更不破坏前缀', () => {
    const base = buildSystemPreamble(undefined, 'agent')
    const withDynamic = buildSystemPreamble(
      {
        memory: [{ id: 'm1', text: '项目使用 Bun', source: 'user', confidence: 1, projectId: 'p1', createdAt: 1, updatedAt: 1, version: 1 }],
        todos: [{ id: 't1', text: '待办一', done: false, createdAt: 1, updatedAt: 1 }],
        tasks: [{ id: 'k1', sessionId: 's1', text: '步骤一', status: 'pending', order: 0, createdAt: 1, updatedAt: 1 }],
      },
      'agent',
    )
    expect(withDynamic.startsWith(base)).toBe(true)
    // 记忆变化只影响 <memory> 之后，不影响更靠前的静态规则与工具协议段。
    const a = buildSystemPreamble(
      { memory: [{ id: 'a', text: '记忆 A', source: 'user', confidence: 1, projectId: 'p1', createdAt: 1, updatedAt: 1, version: 1 }] },
      'agent',
    )
    const b = buildSystemPreamble(
      { memory: [{ id: 'b', text: '记忆 B', source: 'user', confidence: 1, projectId: 'p1', createdAt: 1, updatedAt: 1, version: 1 }] },
      'agent',
    )
    expect(a.slice(0, a.indexOf('<memory>'))).toBe(b.slice(0, b.indexOf('<memory>')))
    expect(a.indexOf('<state-tools>')).toBeLessThan(a.indexOf('<memory>'))
    // 每轮顾问建议不进入系统提示（放入本轮用户上下文）。
    const advisor = buildSystemPreamble(
      { advisorAdvice: { expertName: '专家', advice: '建议' } },
      'agent',
    )
    expect(advisor).not.toContain('advisor-advice')
    expect(buildTurnPromptParts({ advisorAdvice: { expertName: '专家', advice: '建议' } }, '任务').full).toContain(
      'advisor-advice',
    )
  })

  it('优化后安全规则、审批可见性与用户任务原文仍完整保留；无预算配置行为不变', () => {
    const preamble = buildSystemPreamble({ projectInstructions: '项目规则' }, 'agent', true)
    for (const required of [
      '<safety-and-process-rules>',
      '禁止使用 pkill / killall',
      '系统会对高风险命令',
      '<plan-approval>',
      'propose_plan',
      '<browser-rules>',
      '<state-tools>',
      '<project-instructions>',
    ]) {
      expect(preamble).toContain(required)
    }
    expect(shouldRegisterPlanTool({ mode: 'agent', scope: 'project', planApproval: false })).toBe(false)
    expect(shouldRegisterPlanTool({ mode: 'agent', scope: 'project', planApproval: true })).toBe(true)
    expect(shouldRegisterPlanTool({ mode: 'agent', scope: 'project', tools: 'off', planApproval: true })).toBe(false)

    const rawTask = '保留原文：第一行\n  第二行缩进 + 特殊符号 <>&'
    const parts = buildTurnPromptParts(undefined, rawTask)
    expect(parts.full.endsWith(`用户任务：\n${rawTask}`)).toBe(true)

    const budget = createTurnBudgetTracker()
    expect(budget.snapshot().configured).toBe(false)
    expect(budget.shouldWithholdToolsForNextRequest()).toBe(false)
    expect(budget.formatReminder()).toBeUndefined()
  })

  it('同来源语义完全相同的重复注入只保留一次', () => {
    const deduped = dedupePromptSections([
      { label: 'a', text: '相同内容' },
      { label: 'b', text: ' 相同内容 ' },
      { label: 'c', text: '另一段' },
    ])
    expect(deduped.map((section) => section.label)).toEqual(['a', 'c'])
  })

  it('工具描述与系统状态工具规则不重复说明同一约束', () => {
    // 系统提示保留完整行为规则。
    const preamble = buildSystemPreamble(undefined, 'agent')
    expect(preamble).toContain('必须先调用对应的 list 工具再回答')
    expect(preamble).toContain('用户纠正了旧结论时用 memory_update')
    // 工具描述不再重复整段规则，只保留功能说明与引用，避免同一约束两份正文。
    expect(TOOL_COPY_OVERRIDES.memory_list!.description).not.toContain('必须先调用')
    expect(TOOL_COPY_OVERRIDES.memory_update!.description).not.toContain('不要新增相互冲突')
    expect(TOOL_COPY_OVERRIDES.todo_list!.description).not.toContain('必须')
    expect(TOOL_COPY_OVERRIDES.task_plan!.description).not.toContain('3 个以上')
    expect(TOOL_COPY_OVERRIDES.task_plan!.description).toContain('state-tools')
  })

  it('工具 Schema 顺序稳定且子会话隐藏不可用的 ask_user', () => {
    const orderA = buildRealToolCatalog().effective.map((tool) => tool.name)
    const orderB = buildRealToolCatalog().effective.map((tool) => tool.name)
    expect(orderA).toEqual(orderB)
    expect(orderA).toEqual([...orderA].sort((a, b) => a.localeCompare(b, 'en')))

    const shuffled = buildSessionToolset(
      { base: [fakeTool('write'), fakeTool('read'), fakeTool('bash')] },
      { mode: 'agent', scope: 'project' },
    )
    const ordered = buildSessionToolset(
      { base: [fakeTool('bash'), fakeTool('write'), fakeTool('read')] },
      { mode: 'agent', scope: 'project' },
    )
    expect(shuffled.effective.map((tool) => tool.name)).toEqual(['bash', 'read', 'write'])
    expect(ordered.effective.map((tool) => tool.name)).toEqual(['bash', 'read', 'write'])

    const child = resolveChildRoleConfig({ policy: { writeScope: 'project-write' } })
    const childCatalog = buildRealToolCatalog({ toolPolicy: child.toolPolicy })
    expect(childCatalog.effective.map((tool) => tool.name)).not.toContain('ask_user')
    expect(childCatalog.effective.map((tool) => tool.name)).not.toContain('delegate_agents')
  })

  it('多轮追加需求与压缩后：原始目标、未完成步骤、失败证据与新增需求都不丢失', () => {
    const tasks = [
      { id: 's1', sessionId: 'sess', text: '保留原有接口不变', status: 'completed' as const, order: 0, createdAt: 1, updatedAt: 1 },
      { id: 's2', sessionId: 'sess', text: '补充新过滤条件（新）', status: 'in_progress' as const, order: 1, createdAt: 1, updatedAt: 1 },
      { id: 's3', sessionId: 'sess', text: '验证共享引用隔离', status: 'blocked' as const, blockReason: '等待测试环境', order: 2, createdAt: 1, updatedAt: 1 },
    ]
    const reminder = formatTaskContinuityReminder([
      ...tasks,
      { ...tasks[0]!, id: 's0', goal: '原有需求 + 新增过滤 + 用户纠正：返回深拷贝', status: 'pending' as const, text: '占位', order: 3 },
    ])
    expect(reminder).toContain('原有需求 + 新增过滤 + 用户纠正')
    expect(reminder).toContain('补充新过滤条件（新）')
    expect(reminder).toContain('受阻：验证共享引用隔离')
    expect(reminder).toContain('等待测试环境')

    const failures = formatFailureContinuityReminder([
      { toolName: 'bash', target: 'bun test', message: 'AssertionError: 返回对象与原对象共享引用' },
    ])
    expect(failures).toContain('bun test')
    expect(failures).toContain('AssertionError')

    // 新增追加需求进入当前用户任务原文，原有上下文部分（引用/约束）仍然保留。
    const parts = buildTurnPromptParts(
      { selectedQuotes: [{ text: '原始需求：返回新数组且不修改原数组', role: 'user', turnNumber: 1 }] },
      '追加需求：返回项也必须与原对象隔离；旧的“只返回浅拷贝”要求作废。',
    )
    expect(parts.full).toContain('原始需求：返回新数组且不修改原数组')
    expect(parts.full).toContain('追加需求：返回项也必须与原对象隔离')
    expect(parts.full).toContain('旧的“只返回浅拷贝”要求作废')
  })

  it('超长工具输出复用 spill 截断与按需恢复，完整错误证据可从落盘文件恢复', async () => {
    const root = mkdtempSync(join(tmpdir(), 'nioma-r24-spill-'))
    try {
      const fullError = `${'普通日志行\n'.repeat(2000)}FATAL_ERROR: 断言失败，需要查看完整错误证据\n`
      expect(fullError.length).toBeGreaterThan(SPILL_THRESHOLD)
      // 用替换 execute 的假工具返回超长错误文本，走默认落盘路径（真实写文件）。
      const parsedTool = {
        ...fakeTool('bash'),
        execute: async () => ({ content: [{ type: 'text' as const, text: fullError }], details: {} }),
      }
      const result = await withSpill(parsedTool, root).execute('call-1', {}, undefined, undefined, {} as never)
      const text = (result.content?.[0] as { text?: string } | undefined)?.text ?? ''
      expect(text.length).toBeLessThan(fullError.length)
      expect(text).toContain('输出过长')
      expect(text).toContain('FATAL_ERROR')
      const saved = readFileSync(join(root, 'call-1.txt'), 'utf8')
      expect(saved).toBe(fullError)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})

describe('Round 24 长期记忆隔离与重启后召回（合成数据）', () => {
  it('项目级记忆跨重启仍可召回、跨项目不泄漏、删除后立即失效', () => {
    const dir = mkdtempSync(join(tmpdir(), 'nioma-r24-memory-'))
    try {
      const path = join(dir, 'memory.json')
      const store = new MemoryStore(path)
      const a = store.add({ text: '合成项目 A：只使用 Bun 运行测试', projectId: 'project-a', source: 'user' })
      store.add({ text: '合成项目 B：使用 npm 运行测试', projectId: 'project-b', source: 'user' })
      store.add({ text: '全局偏好：中文回复', source: 'user' })

      // 重启后重新从磁盘加载。
      const reloaded = new MemoryStore(path)
      const viewerA = { sessionId: 'sess-a', projectId: 'project-a' }
      const itemsA = contextMemories(reloaded, viewerA, '').items.map((item) => item.text)
      expect(itemsA).toContain('合成项目 A：只使用 Bun 运行测试')
      expect(itemsA).toContain('全局偏好：中文回复')
      expect(itemsA).not.toContain('合成项目 B：使用 npm 运行测试')

      const viewerB = { sessionId: 'sess-b', projectId: 'project-b' }
      const itemsB = visibleMemories(reloaded.all(), viewerB).map((item) => item.text)
      expect(itemsB).toContain('合成项目 B：使用 npm 运行测试')
      expect(itemsB).not.toContain('合成项目 A：只使用 Bun 运行测试')

      // 删除后不再进入模型上下文。
      reloaded.remove(a.id)
      const afterDelete = contextMemories(new MemoryStore(path), viewerA, '').items.map((item) => item.text)
      expect(afterDelete).not.toContain('合成项目 A：只使用 Bun 运行测试')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
