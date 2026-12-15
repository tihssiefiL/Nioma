import { describe, expect, it } from 'vitest'
import {
  buildWorkerClientSnippet,
  composeWorkerPrompt,
  DEFAULT_WORKER_CONFIG,
  normalizeWorkerTaskInput,
  sanitizeWorkerConfig,
  validateWorkerConfig,
  validateWorkerTaskInput,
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
