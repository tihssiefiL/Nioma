import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import { buildRealToolCatalog } from './real-tool-definitions'
import {
  CHILD_DENIED_TOOLS,
  CHILD_ROLE_PROFILES,
  intersectToolPolicies,
  resolveChildRole,
  resolveChildRoleConfig,
} from './child-session-policy'
import { buildSystemPreambleSections } from './prompt-context'
import {
  trimChildMemories,
  trimChildSkills,
  trimChildTasks,
  trimChildTodos,
} from './child-context'
import { createDelegationTools } from './granted-delegation'
import type { DelegationTask } from '@nioma/protocol'

function toolsetForRole(role: Parameters<typeof resolveChildRoleConfig>[0]['taskRole']) {
  const config = resolveChildRoleConfig({
    ...(role ? { taskRole: role } : {}),
    policy: { writeScope: 'project-write' },
  })
  const catalog = buildRealToolCatalog({ toolPolicy: config.toolPolicy })
  return { config, names: catalog.effective.map((tool) => tool.name), catalog }
}

describe('子 Agent 确定性角色配置', () => {
  it('general（缺省/旧调用）保留原工具集但隐藏递归委派工具', () => {
    const { config, names } = toolsetForRole(undefined)
    expect(config.role).toBe('general')
    expect(config.writeScope).toBe('project-write')
    expect(names).toContain('read')
    expect(names).toContain('write')
    expect(names).toContain('edit')
    expect(names).toContain('bash')
    for (const denied of CHILD_DENIED_TOOLS) expect(names).not.toContain(denied)
  })

  it('explore：只读分析角色不暴露写/编辑/命令/委派/页面/联网工具', () => {
    const { config, names } = toolsetForRole('explore')
    expect(config.role).toBe('explore')
    expect(config.writeScope).toBe('readonly')
    expect(config.planApproval).toBe(false)
    expect(names).toEqual(expect.arrayContaining(['read', 'grep', 'find']))
    for (const forbidden of [
      'write',
      'edit',
      'bash',
      'bash_background',
      'shell_run',
      'shell_reset',
      'delegate_agent',
      'delegate_agents',
      'memory_add',
      'page_open',
      'web_search',
      'propose_plan',
      'ask_user',
      'present',
    ]) {
      expect(names).not.toContain(forbidden)
    }
    expect(config.toolPolicy.deny).toEqual(expect.arrayContaining([...CHILD_DENIED_TOOLS]))
    expect(config.rolePrompt).toContain('只读')
  })

  it('implement：保留读写与授权命令，不含递归委派和页面/联网工具，保留方案门禁解锁工具', () => {
    const { config, names } = toolsetForRole('implement')
    expect(config.writeScope).toBe('project-write')
    expect(config.planApproval).toBe(true)
    expect(names).toEqual(
      expect.arrayContaining(['read', 'grep', 'find', 'edit', 'write', 'bash', 'propose_plan']),
    )
    for (const forbidden of [
      'delegate_agent',
      'delegate_agents',
      'page_open',
      'web_search',
      'ask_user',
      'shell_reset_unknown',
    ]) {
      expect(names).not.toContain(forbidden)
    }
  })

  it('verify：允许测试/构建命令但不暴露 write/edit/委派；验证型不是天然只读', () => {
    const { config, names } = toolsetForRole('verify')
    expect(config.writeScope).toBe('project-write')
    expect(config.planApproval).toBe(false)
    expect(names).toEqual(expect.arrayContaining(['read', 'grep', 'find', 'bash', 'bash_background']))
    for (const forbidden of ['write', 'edit', 'delegate_agent', 'delegate_agents', 'shell_run', 'propose_plan']) {
      expect(names).not.toContain(forbidden)
    }
    expect(config.rolePrompt).toContain('验证')
  })

  it('未知角色与旧调用回退 general，不抛错', () => {
    expect(resolveChildRole('whatever', undefined, 'explore')).toBe('explore')
    expect(resolveChildRole('bogus')).toBe('general')
    expect(resolveChildRole()).toBe('general')
  })

  it('调用方只读策略不能被角色或允许列表放宽，策略只做交集', () => {
    const readonlyCaller = resolveChildRoleConfig({
      taskRole: 'implement',
      policy: { writeScope: 'readonly', toolPolicy: { allow: ['read', 'write', 'edit', 'bash'] } },
    })
    expect(readonlyCaller.writeScope).toBe('readonly')
    expect(readonlyCaller.planApproval).toBe(false)
    const catalog = buildRealToolCatalog({ toolPolicy: readonlyCaller.toolPolicy })
    const names = catalog.effective.map((tool) => tool.name)
    expect(names).not.toContain('write')
    expect(names).not.toContain('edit')
    expect(names).not.toContain('bash')

    const merged = intersectToolPolicies({ allow: ['read', 'write'], deny: ['edit'] }, { allow: ['read', 'edit'] })
    expect(merged).toEqual({ allow: ['read'], deny: ['edit'] })
  })

  it('普通主 Agent 完整工具集不受角色配置影响', () => {
    const main = buildRealToolCatalog().effective.map((tool) => tool.name)
    expect(main).toEqual(
      expect.arrayContaining(['read', 'write', 'edit', 'bash', 'delegate_agent', 'delegate_agents', 'page_open']),
    )
  })

  it('只读角色工具定义成本显著下降（目标 ≥30%）', () => {
    const general = toolsetForRole(undefined)
    const explore = toolsetForRole('explore')
    const generalJson = JSON.stringify(general.catalog.effective)
    const exploreJson = JSON.stringify(explore.catalog.effective)
    const savedRatio = 1 - exploreJson.length / generalJson.length
    expect(explore.names.length).toBeLessThan(general.names.length)
    expect(savedRatio).toBeGreaterThanOrEqual(0.3)
    expect(Buffer.byteLength(exploreJson, 'utf8')).toBeLessThan(Buffer.byteLength(generalJson, 'utf8') * 0.7)
  })
})

describe('子 Agent 专用系统提示与上下文精简', () => {
  const context = {
    projectInstructions: '项目规则：不改公共接口。',
    memory: [
      { id: 'm1', text: '项目记忆', source: 'user' as const, confidence: 1, projectId: 'p1', createdAt: 1, updatedAt: 5, version: 1 },
      { id: 'm2', text: '全局旧记忆', source: 'user' as const, confidence: 1, createdAt: 1, updatedAt: 1, version: 1 },
      { id: 'm3', text: '全局最新纠正', source: 'user' as const, confidence: 1, createdAt: 1, updatedAt: 9, version: 1 },
    ],
    skills: [{ name: 's', description: 'desc', location: '/x', source: 'project-legacy' as const }],
    todos: [{ id: 't1', text: 'open', done: false, projectId: 'p1', createdAt: 1, updatedAt: 1 }],
  }

  it('child 提示：保留安全规则、完成真实性、项目规则与角色；移除未暴露工具说明', () => {
    const sections = buildSystemPreambleSections(
      context,
      'agent',
      false,
      '只读分析角色',
      {
        profile: 'child',
        toolNames: new Set(['read', 'grep', 'find']),
      },
    )
    const text = sections.map((section) => section.text).join('\n\n')
    expect(sections.some((section) => section.label === '安全与进程规则')).toBe(true)
    expect(text).toContain('<completion-truthfulness>')
    expect(text).toContain('项目规则：不改公共接口。')
    expect(text).toContain('<role>')
    expect(text).toContain('只读分析角色')
    expect(text).toContain('<memory>')
    // 未暴露工具对应的说明段不再出现。
    expect(text).not.toContain('<browser-rules>')
    expect(text).not.toContain('<deliverables>')
    expect(text).not.toContain('<plan-approval>')
    expect(text).not.toContain('长期记忆（跨会话的偏好、身份、项目事实）')
    expect(text).not.toContain('可用技能')
    expect(text).toContain('你是 Nioma 的子 Agent')
    expect(text).not.toContain('可以用 ask_user 向用户提问')
  })

  it('普通主 Agent 提示保持原样（包含状态工具/浏览器/交付说明）', () => {
    const text = buildSystemPreambleSections(context, 'agent', false, undefined, {
      toolNames: new Set(['read', 'write', 'bash', 'memory_list', 'todo_list', 'task_list', 'page_open', 'skill', 'present']),
    })
      .map((section) => section.text)
      .join('\n\n')
    expect(text).toContain('<browser-rules>')
    expect(text).toContain('<deliverables>')
    expect(text).toContain('长期记忆（跨会话的偏好、身份、项目事实）')
    expect(text).not.toContain('<child-capability>')
  })

  it('上下文裁剪保留最新项目记忆、项目规则、未完成待办并限制技能描述', () => {
    const trimmed = trimChildMemories([
      ...Array.from({ length: 30 }, (_, i) => ({
        text: `global-${i}`,
        updatedAt: i,
      })),
      { text: 'project-keep', projectId: 'p1', updatedAt: 1 },
    ])
    expect(trimmed.length).toBeLessThanOrEqual(24)
    expect(trimmed[0]?.text).toBe('project-keep')
    expect(trimmed.some((item) => item.text === 'global-29')).toBe(true)
    const todos = trimChildTodos([
      { done: true, text: 'done' },
      { done: false, text: 'open' },
    ])
    expect(todos.map((todo) => todo.text)).toEqual(['open'])
    expect(trimChildTasks([1, 2, 3]).length).toBe(3)
    const skills = trimChildSkills([{ name: 's', description: 'x'.repeat(500) }])
    expect(skills[0]!.description!.length).toBeLessThan(300)
  })
})

describe('委派工具参数：角色与验收条件', () => {
  it('解析合法角色与验收条件；未知角色回退 general', async () => {
    const received: DelegationTask[][] = []
    const TypeMod = Type
    void TypeMod
    const tools = createDelegationTools(pi, Type, {
      delegate: async (items) => {
        received.push(items)
        return items.map((item) => ({
          childSessionId: 'c1',
          title: item.title ?? 't',
          status: 'done' as const,
          output: 'ok',
          durationMs: 1,
          role: item.role ?? 'general',
        }))
      },
    })
    const delegate = tools[0] as unknown as {
      execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
    }
    await delegate.execute('d1', {
      task: '分析',
      role: 'explore',
      expectedFiles: ['src/a.ts'],
      changedFiles: ['src/b.ts'],
      requireReadOnly: true,
    })
    expect(received[0]?.[0]).toMatchObject({
      role: 'explore',
      acceptance: { expectedFiles: ['src/a.ts'], changedFiles: ['src/b.ts'], requireReadOnly: true },
    })
    await delegate.execute('d2', { task: '旧调用' })
    expect(received[0]?.[1]?.role).toBeUndefined()
    // 未知角色（绕过 schema）不会作为合法角色传下去
    await delegate.execute('d3', { task: '未知角色', role: 'bogus' })
    expect(received[0]?.[2]?.role).toBeUndefined()
  })

  it('父工具结果显式提示未验证/冲突/部分交付并保留失败证据', async () => {
    const tools = createDelegationTools(pi, Type, {
      delegate: async () => [
        {
          childSessionId: 'c1',
          title: '分析',
          status: 'done',
          output: '结论'.repeat(500),
          durationMs: 100,
          role: 'explore',
          delivery: {
            status: 'unverified',
            role: 'explore',
            runStatus: 'done',
            changedFiles: [],
            acceptance: {
              configured: true,
              passed: true,
              checkedFiles: [],
              missingExpectedFiles: [],
              unchangedExpectedFiles: [],
              readOnlyViolations: [],
              verification: 'not-run',
            },
            failures: ['未解决工具失败'],
            truncated: true,
            note: '未验证',
          },
          outcome: {
            toolFailureCount: 1,
            unresolvedFailures: 1,
            unresolvedTools: ['grep'],
            unresolvedDetails: ['grep: failed'],
            verification: 'not-run',
          },
        },
      ],
    })
    const delegate = tools[0] as unknown as {
      execute: (id: string, params: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>
    }
    const result = await delegate.execute('d1', { task: '分析' })
    const text = result.content[0]!.text
    expect(text).toContain('未验证')
    expect(text).toContain('交付证据')
    expect(text).toContain('未解决工具失败')
    expect(text).toContain('截断')
    expect(text).toContain('不要报告全部完成')
  })
})
