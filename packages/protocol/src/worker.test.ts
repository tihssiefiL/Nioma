import { describe, expect, it } from 'vitest'
import {
  buildWorkerAgentsSnippet,
  buildWorkerClientSnippet,
  buildWorkerSkillTemplate,
  composeWorkerPrompt,
  DEFAULT_WORKER_CONFIG,
  normalizeWorkerTaskInput,
  sanitizeWorkerConfig,
  sanitizeWorkerSourceLabel,
  validateWorkerConfig,
  validateWorkerTaskInput,
  WORKER_SOURCE_LABEL_LIMIT,
  type WorkerMessage,
} from './worker'

const validTask = {
  projectId: 'p1',
  title: '实现登录页面',
  description: '按设计稿实现登录页',
  acceptanceCriteria: ['支持邮箱密码登录', '通过单元测试'],
}

describe('validateWorkerTaskInput', () => {
  it('accepts a well-formed task', () => {
    expect(validateWorkerTaskInput(validTask)).toBeNull()
  })

  it('rejects missing fields and bad enums', () => {
    expect(validateWorkerTaskInput({ ...validTask, projectId: '' })).toContain('projectId')
    expect(validateWorkerTaskInput({ ...validTask, title: '  ' })).toContain('title')
    expect(validateWorkerTaskInput({ ...validTask, description: '' })).toContain('description')
    expect(validateWorkerTaskInput({ ...validTask, priority: 'urgent' })).toContain('priority')
    expect(validateWorkerTaskInput({ ...validTask, mode: 'read' })).toContain('mode')
    expect(validateWorkerTaskInput({ ...validTask, timeoutSeconds: 5 })).toContain('timeoutSeconds')
    expect(validateWorkerTaskInput({ ...validTask, acceptanceCriteria: [1] })).toContain('acceptanceCriteria')
  })

  it('normalizes optional fields and defaults to write mode', () => {
    const normalized = normalizeWorkerTaskInput({ ...validTask, title: '  t  ' })
    expect(normalized.title).toBe('t')
    expect(normalized.mode).toBe('write')
    expect(normalized.acceptanceCriteria).toEqual(validTask.acceptanceCriteria)
  })
})

describe('worker config', () => {
  it('sanitizes unknown values back to safe defaults', () => {
    const config = sanitizeWorkerConfig({ enabled: 'yes', port: 0, allowedProjectIds: ['a', 'a', 3] })
    expect(config.enabled).toBe(false)
    expect(config.approvalPolicy).toBe('restricted_auto')
    expect(config.allowExternalMcp).toBe(false)
    expect(config.allowedProjectIds).toEqual(['a'])
    expect(config.port).toBe(0)
    expect(validateWorkerConfig(config)).toContain('端口')
  })

  it('default config is valid', () => {
    expect(validateWorkerConfig(DEFAULT_WORKER_CONFIG)).toBeNull()
  })
})

describe('composeWorkerPrompt', () => {
  it('includes description, criteria and follow-up messages for the attempt', () => {
    const messages: WorkerMessage[] = [
      { id: 'm1', at: 1, content: '把错误提示改成中文', attempt: 2 },
      { id: 'm2', at: 2, content: '上一轮的要求', attempt: 1 },
    ]
    const prompt = composeWorkerPrompt({ ...validTask, mode: 'readonly' }, messages, 2)
    expect(prompt).toContain('按设计稿实现登录页')
    expect(prompt).toContain('- 支持邮箱密码登录')
    expect(prompt).toContain('只读任务')
    expect(prompt).toContain('把错误提示改成中文')
    expect(prompt).not.toContain('上一轮的要求')
  })
})

describe('buildWorkerClientSnippet', () => {
  const address = 'http://127.0.0.1:18881/mcp'
  it('separates Codex desktop headers and CLI environment names into pure TOML', () => {
    const desktop = buildWorkerClientSnippet('codex', address, 'secret')
    expect(desktop.split('\n')).toEqual([
      '[mcp_servers.nioma]',
      `url = "${address}"`,
      'http_headers = { Authorization = "Bearer secret" }',
    ])
    expect(buildWorkerClientSnippet('codex', address)).toContain('Bearer <YOUR_TOKEN>')
    const cli = buildWorkerClientSnippet('codex-cli', address, 'secret')
    expect(cli.split('\n')).toEqual([
      '[mcp_servers.nioma]',
      `url = "${address}"`,
      'bearer_token_env_var = "NIOMA_WORKER_TOKEN"',
    ])
  })

  it('keeps JSON parseable and shell instructions separate', () => {
    const cursor = JSON.parse(buildWorkerClientSnippet('cursor', address, 'secret'))
    expect(cursor.mcpServers.nioma.url).toBe(address)
    expect(cursor.mcpServers.nioma.headers.Authorization).toBe('Bearer ${NIOMA_WORKER_TOKEN}')
    const generic = JSON.parse(buildWorkerClientSnippet('generic', address, 'secret'))
    expect(generic.mcpServers.nioma.headers.Authorization).toBe('Bearer secret')
    const claude = buildWorkerClientSnippet('claude-code', address, 'secret')
    expect(claude).toContain('$NIOMA_WORKER_TOKEN')
    expect(claude).not.toMatch(/export|secret/)
  })
})

describe('worker skill templates', () => {
  const context = {
    address: 'http://127.0.0.1:17890/mcp',
    projects: [{ id: 'p1', name: '牛马 Agent 测试2' }],
  }

  it('builds a skill that pins the tool contract and forbids UI automation', () => {
    const skill = buildWorkerSkillTemplate(context)
    expect(skill).toContain('name: nioma-worker')
    expect(skill).toContain(context.address)
    expect(skill).toContain('牛马 Agent 测试2：`p1`')
    expect(skill).toContain('不要用 shell、AppleScript、界面自动化')
    expect(skill).toContain('等价于 `create_task`')
    expect(skill).toContain('get_task_result')
    expect(skill).toContain('## 接入前置')
    expect(skill).toContain('不要写进本 Skill')
  })

  it('builds a short AGENTS.md snippet for controllers without a skill directory', () => {
    const snippet = buildWorkerAgentsSnippet(context)
    expect(snippet).toContain(context.address)
    expect(snippet).toContain('禁止用 shell、AppleScript')
    expect(snippet).toContain('create_task')
  })

  it('explains how to authorize when no project is available', () => {
    const skill = buildWorkerSkillTemplate({ address: context.address, projects: [] })
    expect(skill).toContain('设置 → 外部接管')
  })
})

describe('worker source label', () => {
  it('keeps short names and abbreviations as-is', () => {
    expect(sanitizeWorkerSourceLabel('codex')).toBe('codex')
    expect(sanitizeWorkerSourceLabel('  Claude Code  ')).toBe('Claude Code')
    expect(sanitizeWorkerSourceLabel('手机')).toBe('手机')
  })

  it('strips control characters, folds whitespace and clamps overlong labels', () => {
    expect(sanitizeWorkerSourceLabel('a\u0000b\n\tc')).toBe('a b c')
    expect(sanitizeWorkerSourceLabel('x'.repeat(WORKER_SOURCE_LABEL_LIMIT + 8))).toBe(
      'x'.repeat(WORKER_SOURCE_LABEL_LIMIT),
    )
  })

  it('returns undefined for empty or non-string input so the UI falls back to 外部', () => {
    expect(sanitizeWorkerSourceLabel(undefined)).toBeUndefined()
    expect(sanitizeWorkerSourceLabel('')).toBeUndefined()
    expect(sanitizeWorkerSourceLabel('   \n ')).toBeUndefined()
    expect(sanitizeWorkerSourceLabel(42)).toBeUndefined()
  })

  it('asks controllers to self-report a sourceLabel in the scheduler skill template', () => {
    const text = buildWorkerSkillTemplate({ address: 'http://127.0.0.1:17890/mcp', projects: [] })
    expect(text).toContain('sourceLabel')
  })
})
