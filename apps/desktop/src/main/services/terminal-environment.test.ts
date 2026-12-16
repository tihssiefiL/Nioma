import { describe, expect, it } from 'vitest'
import { buildTerminalEnv } from './terminal-environment'

describe('buildTerminalEnv', () => {
  it('strips Nioma, Electron, Vite and debug injection variables', () => {
    const env = buildTerminalEnv(
      {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/test',
        NIOMA_HOME: '/tmp/home',
        NIOMA_DEV: '1',
        ELECTRON_RUN_AS_NODE: '1',
        ELECTRON_RENDERER_URL: 'http://127.0.0.1:5273',
        VITE_DEV_SERVER_URL: 'http://127.0.0.1:5273',
        NODE_OPTIONS: '--inspect=9229',
        NODE_ENV: 'test',
      },
      'darwin',
    )

    expect(env).toEqual({
      PATH: '/usr/bin:/bin',
      HOME: '/Users/test',
      TERM: 'xterm-256color',
      LANG: 'en_US.UTF-8',
    })
  })

  it('keeps an existing locale and does not set LANG on Windows', () => {
    const mac = buildTerminalEnv({ LANG: 'zh_CN.UTF-8' }, 'darwin')
    expect(mac.LANG).toBe('zh_CN.UTF-8')

    const win = buildTerminalEnv({ SystemRoot: 'C:\\Windows', Path: 'C:\\Windows\\System32' }, 'win32')
    expect(win).toEqual({
      SystemRoot: 'C:\\Windows',
      Path: 'C:\\Windows\\System32',
      TERM: 'xterm-256color',
    })
  })

  it('always overrides TERM to xterm-256color', () => {
    expect(buildTerminalEnv({ TERM: 'dumb' }, 'darwin').TERM).toBe('xterm-256color')
  })
})
