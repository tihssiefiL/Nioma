import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { evaluateAcceptance, evaluateChildDelivery } from './delegation-delivery'
import type { TurnOutcomeSummary } from '@nioma/protocol'

const dirs: string[] = []
function tempProject(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-delivery-'))
  dirs.push(dir)
  for (const [path, content] of Object.entries(files)) {
    const absolute = join(dir, path)
    mkdirSync(join(absolute, '..'), { recursive: true })
    writeFileSync(absolute, content)
  }
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const cleanOutcome: TurnOutcomeSummary = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
}

function base(overrides: Partial<Parameters<typeof evaluateChildDelivery>[0]> = {}) {
  return {
    role: 'implement' as const,
    runStatus: 'done' as const,
    settledStatus: 'done' as const,
    output: '完成',
    changes: [],
    projectRoot: '/tmp/project',
    truncated: false,
    outcome: cleanOutcome,
    ...overrides,
  }
}

describe('子任务交付验收证据', () => {
  it('运行 done 但没有验收条件时只能是 unverified，不冒充 verified', () => {
    const delivery = evaluateChildDelivery(base())
    expect(delivery.status).toBe('unverified')
  })

  it('写入成功但验收测试失败（内容不符）判为未通过，不视为已验证', () => {
    const delivery = evaluateChildDelivery(
      base({
        role: 'verify',
        outcome: { ...cleanOutcome, verification: 'failed' },
        changes: [{ path: 'src/a.ts' }],
      }),
    )
    expect(delivery.status).toBe('partial')
    expect(delivery.failures.join(' ')).toContain('自动验收未通过')
    expect(delivery.status).not.toBe('verified')
  })

  it('修改了错误文件：预期修改文件缺失则验收失败', () => {
    const projectRoot = tempProject({ 'src/a.ts': 'a', 'src/other.ts': 'o' })
    const delivery = evaluateChildDelivery(
      base({
        projectRoot,
        acceptance: { changedFiles: ['src/a.ts'] },
        changes: [{ path: join(projectRoot, 'src/other.ts') }],
      }),
    )
    expect(delivery.acceptance.passed).toBe(false)
    expect(delivery.acceptance.unchangedExpectedFiles).toEqual(['src/a.ts'])
    expect(delivery.status).toBe('partial')
  })

  it('没有产生预期交付物：expectedFiles 缺失判失败', () => {
    const projectRoot = tempProject({})
    const delivery = evaluateChildDelivery(
      base({ projectRoot, acceptance: { expectedFiles: ['dist/out.js'] } }),
    )
    expect(delivery.acceptance.passed).toBe(false)
    expect(delivery.acceptance.missingExpectedFiles).toEqual(['dist/out.js'])
    expect(delivery.status).toBe('failed')
  })

  it('expectedFiles + changedFiles 全部满足判为 verified', () => {
    const projectRoot = tempProject({ 'src/a.ts': 'new' })
    const delivery = evaluateChildDelivery(
      base({
        projectRoot,
        acceptance: { expectedFiles: ['src/a.ts'], changedFiles: ['src/a.ts'] },
        changes: [{ path: join(projectRoot, 'src/a.ts') }],
      }),
    )
    expect(delivery.acceptance.passed).toBe(true)
    expect(delivery.status).toBe('verified')
  })

  it('验收路径越出项目（../ 或绝对路径）一律判失败，不访问项目外', () => {
    const projectRoot = tempProject({})
    const result = evaluateAcceptance({
      acceptance: { expectedFiles: ['../outside.txt', '/etc/passwd'] },
      role: 'implement',
      changes: [],
      projectRoot,
      verification: 'not-run',
      output: '',
    })
    expect(result.passed).toBe(false)
    expect(result.missingExpectedFiles).toEqual(['../outside.txt', '/etc/passwd'])
  })

  it('只读任务出现文件修改判为失败/违规', () => {
    const projectRoot = tempProject({ 'src/a.ts': 'x' })
    const delivery = evaluateChildDelivery(
      base({
        projectRoot,
        role: 'explore',
        acceptance: { requireReadOnly: true },
        changes: [{ path: join(projectRoot, 'src/a.ts') }],
      }),
    )
    expect(delivery.acceptance.readOnlyViolations).toEqual(['src/a.ts'])
    expect(delivery.acceptance.passed).toBe(false)
    expect(['partial', 'failed']).toContain(delivery.status)
  })

  it('只读分析正常返回且不修改文件：无显式配置时保留未验证但只读断言通过', () => {
    const projectRoot = tempProject({ 'src/a.ts': 'x' })
    const delivery = evaluateChildDelivery(
      base({
        projectRoot,
        role: 'explore',
        output: '结论：a.ts 导出常量 x',
        changes: [],
      }),
    )
    expect(delivery.acceptance.configured).toBe(true)
    expect(delivery.acceptance.readOnlyViolations).toEqual([])
    expect(delivery.acceptance.passed).toBe(true)
    expect(delivery.status).toBe('verified')
  })

  it('只读分析没有结论输出时判为失败', () => {
    const projectRoot = tempProject({})
    const delivery = evaluateChildDelivery(
      base({ projectRoot, role: 'explore', output: '   ', changes: [] }),
    )
    expect(delivery.status).toBe('failed')
    expect(delivery.note).toContain('没有返回结论')
  })

  it('子任务被取消、超时分别标记 cancelled / timeout，并保留已发生证据', () => {
    const cancelled = evaluateChildDelivery(
      base({ runStatus: 'stopped', settledStatus: 'stopped', diagnostic: '批次被取消' }),
    )
    expect(cancelled.status).toBe('cancelled')
    const timeout = evaluateChildDelivery(
      base({ settledStatus: 'timeout', diagnostic: 'DELEGATION_TIMEOUT' }),
    )
    expect(timeout.status).toBe('timeout')
  })

  it('子任务已解决错误后正常交付（验收通过）为 verified', () => {
    const projectRoot = tempProject({ 'out.txt': 'ok' })
    const delivery = evaluateChildDelivery(
      base({
        projectRoot,
        acceptance: { expectedFiles: ['out.txt'] },
        changes: [{ path: join(projectRoot, 'out.txt') }],
        outcome: {
          toolFailureCount: 1,
          unresolvedFailures: 0,
          unresolvedTools: [],
          unresolvedDetails: [],
          verification: 'passed',
        },
      }),
    )
    expect(delivery.status).toBe('verified')
  })

  it('存在未解决错误时即使验收文件存在也不能判 verified', () => {
    const projectRoot = tempProject({ 'out.txt': 'ok' })
    const delivery = evaluateChildDelivery(
      base({
        projectRoot,
        acceptance: { expectedFiles: ['out.txt'] },
        changes: [{ path: join(projectRoot, 'out.txt') }],
        outcome: {
          toolFailureCount: 1,
          unresolvedFailures: 1,
          unresolvedTools: ['edit'],
          unresolvedDetails: ['edit(out.txt): failed'],
          verification: 'not-run',
        },
      }),
    )
    expect(delivery.status).not.toBe('verified')
    expect(delivery.failures.join(' ')).toContain('未解决')
  })

  it('文件写入冲突标记 conflict，便于父 Agent 识别', () => {
    const delivery = evaluateChildDelivery(
      base({
        outcome: {
          toolFailureCount: 1,
          unresolvedFailures: 1,
          unresolvedTools: ['write'],
          unresolvedDetails: ['write(a.txt): FILE_WRITE_CONFLICT: 文件已被其他会话或外部修改'],
          verification: 'not-run',
        },
      }),
    )
    expect(delivery.status).toBe('conflict')
  })

  it('子任务返回长日志被截断但失败证据与状态仍保留', () => {
    const delivery = evaluateChildDelivery(
      base({
        truncated: true,
        output: '很长的输出'.repeat(100),
        outcome: {
          toolFailureCount: 2,
          unresolvedFailures: 1,
          unresolvedTools: ['bash'],
          unresolvedDetails: ['bash(bun test): FAIL'],
          verification: 'failed',
        },
      }),
    )
    expect(delivery.truncated).toBe(true)
    expect(delivery.failures.length).toBeGreaterThan(0)
    expect(delivery.status).not.toBe('verified')
  })
})
