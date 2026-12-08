import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { appendAudit, auditFilePath, redactSecrets, type AuditEntry } from './audit-log'

describe('redactSecrets', () => {
  it('masks key=value and key: value credentials', () => {
    expect(redactSecrets('curl -H "token=abc123" https://x')).toBe('curl -H "token=***" https://x')
    expect(redactSecrets('password: hunter2')).toBe('password: ***')
    expect(redactSecrets('api_key=sk-live-999')).toBe('api_key=***')
    expect(redactSecrets('ACCESS_TOKEN = xyz')).toBe('ACCESS_TOKEN = ***')
    expect(redactSecrets("secret='s3cr3t'")).toBe("secret=***")
  })

  it('masks bearer tokens but keeps the scheme', () => {
    expect(redactSecrets('Authorization: Bearer abc.def-123_x')).toBe('Authorization: ***')
  })

  it('leaves ordinary text untouched', () => {
    const text = 'rm -rf victim && echo done'
    expect(redactSecrets(text)).toBe(text)
  })
})

describe('auditFilePath', () => {
  it('stamps the local date as YYYY-MM-DD.jsonl', () => {
    const ts = new Date(2026, 11, 4, 18, 0, 0).getTime()
    expect(auditFilePath(ts, '/cfg/audit')).toBe(join('/cfg/audit', '2026-12-04.jsonl'))
  })
})

describe('appendAudit', () => {
  let home: string | null = null
  const previousHome = process.env.NIOMA_HOME

  afterEach(() => {
    if (previousHome === undefined) delete process.env.NIOMA_HOME
    else process.env.NIOMA_HOME = previousHome
    if (home) rmSync(home, { recursive: true, force: true })
    home = null
  })

  function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
    return {
      ts: new Date(2026, 11, 4, 12, 0, 0).getTime(),
      sessionId: 's1',
      runId: 'r1',
      tool: 'bash',
      command: 'rm -rf victim',
      cwd: '/proj',
      verdict: 'ask',
      ruleId: 'rm-recursive',
      ruleTitle: '递归删除',
      decision: 'denied-user',
      ...overrides,
    }
  }

  it('appends one redacted JSONL line per decision', () => {
    home = mkdtempSync(join(tmpdir(), 'nioma-audit-'))
    process.env.NIOMA_HOME = home

    appendAudit(entry({ command: 'curl -H "token=abc123" https://x', feedback: 'password=hunter2' }))
    appendAudit(entry({ decision: 'approved-once' }))

    const file = join(home, 'audit', '2026-12-04.jsonl')
    expect(existsSync(file)).toBe(true)
    const lines = readFileSync(file, 'utf8').trim().split('\n')
    expect(lines).toHaveLength(2)

    const first = JSON.parse(lines[0] as string)
    expect(first.command).toBe('curl -H "token=***" https://x')
    expect(first.feedback).toBe('password=***')
    expect(first.decision).toBe('denied-user')
    expect(JSON.parse(lines[1] as string).decision).toBe('approved-once')
  })

  it('truncates long commands to 500 chars', () => {
    home = mkdtempSync(join(tmpdir(), 'nioma-audit-'))
    process.env.NIOMA_HOME = home

    appendAudit(entry({ command: 'echo ' + 'x'.repeat(2000) }))
    const file = join(home, 'audit', '2026-12-04.jsonl')
    const parsed = JSON.parse(readFileSync(file, 'utf8').trim())
    expect(parsed.command.length).toBe(500)
  })

  it('never throws when the audit dir cannot be created', () => {
    home = mkdtempSync(join(tmpdir(), 'nioma-audit-'))
    // A regular file where the config dir should be: mkdir must fail silently.
    const blocker = join(home, 'not-a-dir')
    writeFileSync(blocker, 'x')
    process.env.NIOMA_HOME = blocker

    expect(() => appendAudit(entry())).not.toThrow()
  })
})