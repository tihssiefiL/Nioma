/** R1：桌面实验开关（默认关闭，显式 NIOMA_RUST_CORE=1 启用）。 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {
    isPackaged: false,
    getAppPath: () => process.cwd(),
    on: () => undefined,
  },
}))

import { ensureCoreBinary } from './test-utils'
import {
  activeRustCoreClient,
  resolveRustCoreBinary,
  rustCoreExperimentEnabled,
  rustCoreExperimentState,
  startExperimentalRustCore,
  stopExperimentalRustCore,
} from './experiment'

afterEach(async () => {
  await stopExperimentalRustCore()
})

describe('Rust Core 实验开关', () => {
  it('默认不启用：未设置 NIOMA_RUST_CORE 时不启动核心', async () => {
    expect(rustCoreExperimentEnabled({})).toBe(false)
    expect(rustCoreExperimentEnabled({ NIOMA_RUST_CORE: '1' })).toBe(true)
    const client = await startExperimentalRustCore({ env: {} })
    expect(client).toBeNull()
    expect(activeRustCoreClient()).toBeNull()
    expect(rustCoreExperimentState()).toEqual({ enabled: false, running: false })
  })

  it('可执行文件路径优先级：NIOMA_CORE_BIN → 开发产物', () => {
    expect(resolveRustCoreBinary({ NIOMA_CORE_BIN: '/custom/nioma-core' })).toBe('/custom/nioma-core')
    const fallback = resolveRustCoreBinary({})
    expect(fallback.endsWith(join('target', 'debug', process.platform === 'win32' ? 'nioma-core.exe' : 'nioma-core'))).toBe(true)
  })

  it('显式启用且存在二进制时完成握手，并可优雅停止', async () => {
    const binary = ensureCoreBinary()
    const configDir = mkdtempSync(join(tmpdir(), 'nioma-rust-core-exp-'))
    const logs: string[] = []
    try {
      const client = await startExperimentalRustCore({
        env: { NIOMA_RUST_CORE: '1' },
        binary,
        configDir,
        log: (message) => logs.push(message),
      })
      expect(client).not.toBeNull()
      expect(activeRustCoreClient()).toBe(client)
      const state = rustCoreExperimentState()
      expect(state.enabled).toBe(true)
      expect(state.running).toBe(true)
      expect(state.protocolVersion).toBe('0.1')
      expect(typeof state.pid).toBe('number')
      expect(logs.some((line) => line.includes('实验模式已连接'))).toBe(true)
      expect((await client!.diagnostics()).configDir).toBe(configDir)
    } finally {
      await stopExperimentalRustCore()
      rmSync(configDir, { recursive: true, force: true })
    }
    expect(activeRustCoreClient()).toBeNull()
    expect(rustCoreExperimentState().running).toBe(false)
  })

  it('启用但可执行文件缺失：不抛出异常，记录错误并返回 null', async () => {
    const client = await startExperimentalRustCore({
      env: { NIOMA_RUST_CORE: '1' },
      binary: '/nonexistent/nioma-core-binary',
      log: () => undefined,
    })
    expect(client).toBeNull()
    expect(rustCoreExperimentState().enabled).toBe(true)
    expect(rustCoreExperimentState().running).toBe(false)
    expect(rustCoreExperimentState().error).toContain('不存在')
  })
})
