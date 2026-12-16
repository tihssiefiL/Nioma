import { describe, expect, it } from 'vitest'
import {
  listShellProfiles,
  resolveShellProfile,
  type TerminalProfileEnvironment,
} from './terminal-profiles'

function env(overrides: Partial<TerminalProfileEnvironment> = {}): TerminalProfileEnvironment {
  const existing = new Set([
    '/bin/zsh',
    '/bin/bash',
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\System32\\cmd.exe',
  ])
  return {
    platform: 'darwin',
    accountShell: '/bin/zsh',
    isExecutable: (file) => existing.has(file),
    systemRoot: 'C:\\Windows',
    programFiles: 'C:\\Program Files',
    ...overrides,
  }
}

describe('terminal profiles (macOS)', () => {
  it('offers login, zsh and bash with login as default', () => {
    const result = listShellProfiles(env())
    expect(result.profiles.map((profile) => profile.id)).toEqual(['login', 'zsh', 'bash'])
    expect(result.profiles.every((profile) => profile.available)).toBe(true)
    expect(result.defaultProfileId).toBe('login')
  })

  it('resolves the login shell to its executable and fixed args', () => {
    const result = resolveShellProfile('login', env({ accountShell: '/bin/bash' }))
    expect(result).toEqual({
      ok: true,
      profile: {
        id: 'login',
        label: '默认（登录 Shell）',
        file: '/bin/bash',
        args: ['-l'],
      },
    })
  })

  it('does not silently replace an unrecognised login shell', () => {
    const custom = env({
      accountShell: '/opt/homebrew/bin/nu',
      isExecutable: (file) =>
        file === '/opt/homebrew/bin/nu' || file === '/bin/zsh' || file === '/bin/bash',
    })
    const listed = listShellProfiles(custom)
    const login = listed.profiles.find((profile) => profile.id === 'login')
    expect(login?.available).toBe(false)
    expect(login?.reason).toContain('未识别')
    // 默认回退到第一个可用候选，但显式选择 login 仍然报错。
    expect(listed.defaultProfileId).toBe('zsh')
    const resolved = resolveShellProfile('login', custom)
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.code).toBe('TERMINAL_PROFILE_MISSING')
  })

  it('reports a missing explicit profile', () => {
    const result = resolveShellProfile('bash', env({ isExecutable: (file) => file === '/bin/zsh' }))
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('TERMINAL_PROFILE_MISSING')
      expect(result.message).toContain('未安装')
    }
  })
})

describe('terminal profiles (Windows)', () => {
  it('auto-falls back PowerShell 7 → Windows PowerShell → cmd', () => {
    const all = env({ platform: 'win32' })
    expect(listShellProfiles(all).defaultProfileId).toBe('login')
    const loginAll = resolveShellProfile('login', all)
    expect(loginAll.ok && loginAll.profile.file).toBe('C:\\Program Files\\PowerShell\\7\\pwsh.exe')

    const noPwsh = env({ platform: 'win32', isExecutable: (file) => !file.includes('PowerShell\\7') })
    const loginNoPwsh = resolveShellProfile('login', noPwsh)
    expect(loginNoPwsh.ok && loginNoPwsh.profile.file).toBe(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    )

    const onlyCmd = env({ platform: 'win32', isExecutable: (file) => file.endsWith('cmd.exe') })
    const loginCmd = resolveShellProfile('login', onlyCmd)
    expect(loginCmd.ok && loginCmd.profile.file).toBe('C:\\Windows\\System32\\cmd.exe')
  })

  it('uses the fixed argument conventions', () => {
    const pwsh = resolveShellProfile('pwsh', env({ platform: 'win32' }))
    expect(pwsh.ok && pwsh.profile.args).toEqual(['-NoLogo'])
    const cmd = resolveShellProfile('cmd', env({ platform: 'win32' }))
    expect(cmd.ok && cmd.profile.args).toEqual(['/D'])
  })

  it('rejects an explicitly selected shell that is missing', () => {
    const noPwsh = env({ platform: 'win32', isExecutable: (file) => !file.includes('PowerShell\\7') })
    const result = resolveShellProfile('pwsh', noPwsh)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('TERMINAL_PROFILE_MISSING')
  })
})

describe('terminal profiles (unsupported)', () => {
  it('reports TERMINAL_UNAVAILABLE on other platforms', () => {
    const linux = env({ platform: 'linux' })
    expect(listShellProfiles(linux)).toEqual({ profiles: [], defaultProfileId: null })
    const resolved = resolveShellProfile('zsh', linux)
    expect(resolved.ok).toBe(false)
    if (!resolved.ok) expect(resolved.code).toBe('TERMINAL_UNAVAILABLE')
  })
})
