import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import { assertSafeCommand, createGrantedBashTool } from './granted-bash'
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
})
