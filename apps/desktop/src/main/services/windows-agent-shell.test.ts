import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProfileId } from '@nioma/protocol'
import { authorizeCommand } from './granted-bash'
import { PersistentShell } from './persistent-shell'
import { failureCode, terminalIssue } from './terminal-log'
import { powerShellOperations, windowsAgentShell } from './windows-agent-shell'

let root: string
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'nioma-ps-')))
  vi.stubEnv('NIOMA_HOME', root)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

const resolve = (id: ProfileId) =>
  ({ ok: true as const, profile: { id, file: id + '.exe', args: [], label: id } })

describe('Windows Agent Shell', () => {
  it.each(['System32', 'Sysnative', 'WindowsApps'])('skips %s bash before probing', dir => {
    const probe = vi.fn((file: string) => file === 'powershell.exe')
    const shell = windowsAgentShell('login', () => 'C:/Windows/' + dir + '/BASH.EXE', probe, resolve)
    expect(shell.file).toBe('powershell.exe')
    expect(probe.mock.calls.map(args => args[0])).toEqual(['pwsh.exe', 'powershell.exe'])
  })
  it('keeps working Git Bash but respects explicit PowerShell and fails closed', () => {
    const bash = vi.fn(() => 'C:/Git/bin/bash.exe')
    expect(windowsAgentShell(undefined, bash, () => true, resolve).kind).toBe('bash')
    expect(windowsAgentShell('pwsh', bash, () => true, resolve).file).toBe('pwsh.exe')
    expect(windowsAgentShell('powershell', bash, () => false, resolve).kind).toBe('unavailable')
    expect(bash).toHaveBeenCalledTimes(1)
    expect(windowsAgentShell(undefined, () => { throw Error() }, () => true, resolve).kind).toBe('powershell')
  })
  it('preserves deny rules and requires approval for PowerShell', async () => {
    await expect(authorizeCommand('sudo ls', root, [], undefined, true)).rejects.toThrow('BLOCKED_COMMAND')
    await expect(authorizeCommand('Remove-Item foo', root, [], undefined, true)).rejects.toThrow('APPROVAL_REQUIRED')
  })
  it('records diagnostic categories without command output', () => {
    const output = 'mvn.cmd is not recognized password=private-data'
    terminalIssue({ source: 'bash', exitCode: 1, code: failureCode(output) }, root)
    const log = readFileSync(join(root, readdirSync(root)[0]!), 'utf8')
    expect(JSON.parse(log)).toMatchObject({ code: 'MAVEN_NOT_FOUND', exitCode: 1 })
    expect(log).not.toContain('private-data')
    expect(failureCode('WSL_E_DEFAULT_DISTRO_NOT_FOUND')).toBe('WSL_NO_DISTRO')
    expect(failureCode('JAVA_HOME is not set')).toBe('JAVA_HOME_INVALID')
    expect(() => terminalIssue({ source: 'bash', code: 'TIMEOUT' }, join(root, readdirSync(root)[0]!))).not.toThrow()
  })
})

const file = process.env.NIOMA_TEST_PWSH || (process.platform === 'win32' ? 'powershell.exe' : '')
describe.skipIf(!file)('real PowerShell', () => {
  it('streams output, preserves exit status and checks cwd before the next command', async () => {
    const ops = powerShellOperations(file, [root])
    let output = ''
    // 共享 Windows runner 在高并发测试下 PowerShell 冷启动可能较慢，留足单命令超时。
    const run = (command: string) => ops.exec(command, root, { onData: data => { output += data.toString() }, timeout: 60 })
    expect((await run("Write-Output '中文'")).exitCode).toBe(0)
    expect(output).toContain('中文')
    expect((await run('nioma_missing_executable')).exitCode).toBe(1)
    expect((await run('cd ..; Write-Output forbidden')).exitCode).toBe(126)
    expect(output).not.toContain('forbidden')
  }, 240000)
  it('keeps variables and recovers after errors', async () => {
    const shell = new PersistentShell({ root, allowedRoots: [root], writeRoots: [root],
      shellFile: file, powershell: true, platform: 'win32', defaultTimeoutMs: 15000 })
    try {
      expect((await shell.run("$v = '中文'")).exitCode).toBe(0)
      const fail = process.platform === 'win32' ? 'cmd.exe /d /c exit 7' : "/bin/sh -c 'exit 7'"
      expect((await shell.run(fail)).exitCode).toBe(7)
      expect((await shell.run("throw 'oops'")).exitCode).toBe(1)
      expect(await shell.run('Write-Output $v')).toMatchObject({ exitCode: 0, output: expect.stringContaining('中文') })
    } finally { shell.dispose() }
  }, 60000)
})
