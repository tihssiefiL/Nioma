import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { assertSafeCommand, createGrantedBashTool, wrapWithCwdGuard } from './granted-bash'
import type { WorkspaceGrant } from './workspace'

let tempDir: string | null = null

function grants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('assertSafeCommand', () => {
  it('blocks destructive root commands', () => {
    expect(() => assertSafeCommand('rm -rf /')).toThrow('BLOCKED_COMMAND')
    expect(() => assertSafeCommand('sudo rm -rf /')).toThrow('BLOCKED_COMMAND')
    expect(() => assertSafeCommand('mkfs.ext4 /dev/sda1')).toThrow('BLOCKED_COMMAND')
  })

  it('allows ordinary project commands', () => {
    expect(() => assertSafeCommand('rm -rf node_modules')).not.toThrow()
    expect(() => assertSafeCommand('npm test')).not.toThrow()
    expect(() => assertSafeCommand('git status')).not.toThrow()
  })
})

describe('granted bash tool', () => {
  it('runs a command in the granted root', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi)

    const result = await tool.execute('t1', { command: 'echo hello-bash' }, undefined, undefined, undefined as never)
    const text = JSON.stringify(result.content)

    expect(text).toContain('hello-bash')
  })

  it('rejects a blocked command', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi)

    await expect(
      tool.execute('t1', { command: 'rm -rf /' }, undefined, undefined, undefined as never),
    ).rejects.toThrow()
  })

  it('contains cd escapes at the tool level', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi)

    const result = await tool.execute(
      't1',
      { command: 'cd /tmp && echo escaped' },
      undefined,
      undefined,
      undefined as never,
    )
    expect(JSON.stringify(result.content)).toContain('NIOMA_PATH_GUARD')
  })
})

describe('wrapWithCwdGuard (real bash)', () => {
  function run(root: string, command: string): { status: number; stdout: string; stderr: string } {
    const wrapped = wrapWithCwdGuard(command, [root])
    const result = spawnSync('/bin/bash', ['-c', wrapped], { cwd: root, encoding: 'utf8' })
    return {
      status: result.status ?? -1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
  }

  it('allows commands and cd inside the granted root', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-guard-'))
    const root = realpathSync(tempDir)
    mkdirSync(join(root, 'sub'))

    expect(run(root, 'echo inside').status).toBe(0)
    expect(run(root, 'cd sub && pwd').stdout).toContain('sub')
  })

  it('blocks cd escapes including subshells and command substitution', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-guard-'))
    const root = realpathSync(tempDir)

    for (const command of [
      'cd /tmp && echo escaped',
      'cd /tmp; echo escaped',
      '(cd /tmp; echo escaped)',
    ]) {
      const result = run(root, command)
      expect(result.status, command).toBe(126)
      expect(result.stderr, command).toContain('NIOMA_PATH_GUARD')
      expect(result.stdout, command).not.toContain('escaped')
    }

    // Inside command substitution the guard kills the subshell; the outer
    // echo still runs but must not leak the outside path.
    const substitution = run(root, 'echo $(cd /tmp && pwd)')
    expect(substitution.stderr).toContain('NIOMA_PATH_GUARD')
    expect(substitution.stdout.trim()).toBe('')
  })

  it('accepts symlink aliases via the physical-path fallback', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-guard-'))
    const logical = tempDir // /var/folders/... on macOS
    const physical = realpathSync(tempDir) // /private/var/folders/...

    // Grant root is physical; cd through the logical alias must still pass.
    const result = run(physical, `cd ${logical} && pwd`)
    expect(result.status).toBe(0)
  })

  it('handles roots with spaces and dollar signs', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-guard-'))
    mkdirSync(join(tempDir, 'a b$c'))
    const tricky = realpathSync(join(tempDir, 'a b$c'))

    const result = run(tricky, 'echo tricky-ok')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('tricky-ok')
  })
})
