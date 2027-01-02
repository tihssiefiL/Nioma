import { describe, expect, it } from 'vitest'
import {
  LOGIN_PATH_MARKER,
  augmentShellPath,
  mergePathValue,
  parseMarkedPath,
  probeArgsForShell,
  resolveLoginShellPath,
  wellKnownToolDirs,
} from './shell-path'

const HOME = '/Users/test'

function allDirs(...extra: string[]): (path: string) => boolean {
  const dirs = new Set([
    '/usr/bin',
    '/bin',
    `${HOME}/.cargo/bin`,
    `${HOME}/.local/bin`,
    `${HOME}/.bun/bin`,
    `${HOME}/.kiri/bin`,
    `${HOME}/.rd/bin`,
    `${HOME}/Library/pnpm`,
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    ...extra,
  ])
  return (path) => dirs.has(path)
}

describe('parseMarkedPath', () => {
  it('takes the PATH after the marker and ignores shell noise', () => {
    const stdout = `Welcome to zsh!\nconda: no such file\n${LOGIN_PATH_MARKER}/usr/bin:/bin\np10k: done\n`
    expect(parseMarkedPath(stdout)).toBe('/usr/bin:/bin')
  })

  it('uses the last marker when the user config echoes it again', () => {
    const stdout = `${LOGIN_PATH_MARKER}stale\n${LOGIN_PATH_MARKER}/opt/homebrew/bin:/usr/bin\n`
    expect(parseMarkedPath(stdout)).toBe('/opt/homebrew/bin:/usr/bin')
  })

  it('returns null without a marker or empty output', () => {
    expect(parseMarkedPath('just noise')).toBeNull()
    expect(parseMarkedPath(`${LOGIN_PATH_MARKER}`)).toBeNull()
    expect(parseMarkedPath(null)).toBeNull()
  })
})

describe('probeArgsForShell', () => {
  it('uses interactive login flags for known shells only', () => {
    expect(probeArgsForShell('/bin/zsh')).toEqual(['-ilc', expect.any(String)])
    expect(probeArgsForShell('/bin/bash')).toEqual(['-ilc', expect.any(String)])
    expect(probeArgsForShell('/opt/homebrew/bin/fish')).toEqual(['-ilc', expect.any(String)])
    expect(probeArgsForShell('/usr/local/bin/nu')).toBeNull()
  })
})

describe('mergePathValue', () => {
  it('appends only absolute existing directories and keeps original order', () => {
    const merged = mergePathValue('/usr/bin:/bin', [
      '/bin',
      `${HOME}/.cargo/bin`,
      'relative/dir',
      '/nope/bin',
      `${HOME}/.cargo/bin`,
    ], { isDirectory: allDirs() })
    expect(merged.value).toBe(`/usr/bin:/bin:${HOME}/.cargo/bin`)
    expect(merged.added).toEqual([`${HOME}/.cargo/bin`])
  })

  it('is idempotent: second pass adds nothing', () => {
    const first = mergePathValue('/usr/bin', [`${HOME}/.cargo/bin`], { isDirectory: allDirs() })
    const second = mergePathValue(first.value, [`${HOME}/.cargo/bin`], { isDirectory: allDirs() })
    expect(second.added).toEqual([])
    expect(second.value).toBe(first.value)
  })
})

describe('resolveLoginShellPath', () => {
  it('returns probed directories and falls back to empty on failure', async () => {
    const ok = await resolveLoginShellPath({
      platform: 'darwin',
      shell: '/bin/zsh',
      probe: async () => `motd\n${LOGIN_PATH_MARKER}/opt/homebrew/bin:/usr/bin\n`,
    })
    expect(ok).toEqual(['/opt/homebrew/bin', '/usr/bin'])

    const failed = await resolveLoginShellPath({
      platform: 'darwin',
      shell: '/bin/zsh',
      probe: async () => null,
    })
    expect(failed).toEqual([])

    const thrown = await resolveLoginShellPath({
      platform: 'darwin',
      shell: '/bin/zsh',
      probe: async () => {
        throw new Error('timeout')
      },
    })
    expect(thrown).toEqual([])
  })

  it('does nothing on Windows or for unknown shells', async () => {
    expect(await resolveLoginShellPath({ platform: 'win32', shell: 'C:/Windows/System32/cmd.exe' })).toEqual([])
    expect(
      await resolveLoginShellPath({ platform: 'darwin', shell: '/usr/local/bin/nu', probe: async () => LOGIN_PATH_MARKER }),
    ).toEqual([])
  })
})

describe('augmentShellPath', () => {
  it('adds login shell dirs plus fallback tool dirs including ~/.cargo/bin', async () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
    const result = await augmentShellPath({
      env,
      platform: 'darwin',
      home: HOME,
      shell: '/bin/zsh',
      probe: async () => `${LOGIN_PATH_MARKER}/opt/homebrew/bin:/usr/bin\n`,
      isDirectory: allDirs(),
    })
    expect(env.PATH).toBe(result.value)
    expect(env.PATH?.split(':').slice(0, 2)).toEqual(['/usr/bin', '/bin'])
    expect(env.PATH).toContain('/opt/homebrew/bin')
    expect(env.PATH).toContain(`${HOME}/.cargo/bin`)
    // 兜底目录里的不存在项不应进入 PATH
    expect(env.PATH).not.toContain('/usr/local/bin')
  })

  it('keeps PATH unchanged when the login shell probe fails', async () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin' }
    const result = await augmentShellPath({
      env,
      platform: 'darwin',
      home: HOME,
      shell: '/bin/zsh',
      probe: async () => null,
      isDirectory: allDirs(),
    })
    expect(result.added).toContain(`${HOME}/.cargo/bin`)
    expect(env.PATH).toContain(`${HOME}/.cargo/bin`)
  })

  it('is idempotent across repeated calls', async () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' }
    const options = {
      env,
      platform: 'darwin' as const,
      home: HOME,
      shell: '/bin/zsh',
      probe: async () => `${LOGIN_PATH_MARKER}/opt/homebrew/bin\n`,
      isDirectory: allDirs(),
    }
    const first = await augmentShellPath(options)
    const valueAfterFirst = env.PATH
    const second = await augmentShellPath(options)
    expect(first.added.length).toBeGreaterThan(0)
    expect(second.added).toEqual([])
    expect(env.PATH).toBe(valueAfterFirst)
  })

  it('skips on Windows and exposes well-known dirs under home', async () => {
    const env: NodeJS.ProcessEnv = { Path: 'C:\\Windows' }
    const result = await augmentShellPath({ env, platform: 'win32', home: HOME })
    expect(result.added).toEqual([])
    expect(env.Path).toBe('C:\\Windows')
    expect(wellKnownToolDirs(HOME)).toContain(`${HOME}/.cargo/bin`)
  })
})
