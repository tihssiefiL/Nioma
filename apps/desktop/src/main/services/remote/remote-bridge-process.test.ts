import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemorySecretStore } from '../../storage/secret-store'
import { RemoteBridgeAuth } from './remote-auth'
import { RemoteBridgeProcess, resolveBridgeBinary } from './remote-bridge-process'
import { RemoteConfigStore } from './remote-config-store'

let dir: string | undefined

afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true })
  dir = undefined
  delete process.env.NIOMA_TEST_BRIDGE_DUMP
})

function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const timer = setInterval(() => {
      if (condition()) {
        clearInterval(timer)
        resolve()
        return
      }
      if (Date.now() - startedAt > timeoutMs) {
        clearInterval(timer)
        reject(new Error('waitFor timeout'))
      }
    }, 20)
  })
}

function makeFakeBridge(root: string): string {
  const script = join(root, 'fake-bridge')
  writeFileSync(
    script,
    `#!/usr/bin/env node
const fs = require('node:fs')
const dump = process.env.NIOMA_TEST_BRIDGE_DUMP
if (dump) {
  fs.writeFileSync(dump, JSON.stringify({ argv: process.argv.slice(2), token: process.env.NIOMA_BRIDGE_TOKEN ?? null }))
}
setInterval(() => {}, 1000)
process.on('SIGTERM', () => process.exit(0))
`,
  )
  chmodSync(script, 0o755)
  return script
}

function makeStores(root: string): {
  configStore: RemoteConfigStore
  auth: RemoteBridgeAuth
  bridgeId: string
  token: string
} {
  const configStore = new RemoteConfigStore(join(root, 'remote-config.json'))
  const auth = new RemoteBridgeAuth(new MemorySecretStore())
  const bridge = configStore.addBridge('测试 Bridge', 1000)
  const token = auth.setToken(bridge.id)
  configStore.saveConfig({ enabled: true, port: 17891 })
  return { configStore, auth, bridgeId: bridge.id, token }
}

describe('resolveBridgeBinary', () => {
  it('finds the sibling Nioma-Remote build and honors NIOMA_BRIDGE_BIN', () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-bridge-resolve-'))
    const binDir = join(dir, 'Nioma-Remote', 'desktop-bridge')
    mkdirSync(binDir, { recursive: true })
    const sibling = join(binDir, 'nioma-bridge')
    writeFileSync(sibling, 'x')
    expect(resolveBridgeBinary([join(dir, 'Nioma', 'apps', 'desktop')], {})).toBe(sibling)

    const explicit = join(dir, 'custom-bridge')
    writeFileSync(explicit, 'x')
    expect(
      resolveBridgeBinary([join(dir, 'Nioma', 'apps', 'desktop')], { NIOMA_BRIDGE_BIN: explicit }),
    ).toBe(explicit)
    const unrelated = mkdtempSync(join(tmpdir(), 'nioma-bridge-empty-'))
    try {
      expect(resolveBridgeBinary([unrelated], {})).toBeUndefined()
    } finally {
      rmSync(unrelated, { recursive: true, force: true })
    }
  })
})

describe('RemoteBridgeProcess', () => {
  it('spawns with env token and args, auto-syncs, honors manual stop and token revoke', async () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-bridge-process-'))
    const script = makeFakeBridge(dir)
    const { configStore, auth, bridgeId, token } = makeStores(dir)
    const dumpPath = join(dir, 'dump.json')
    process.env.NIOMA_TEST_BRIDGE_DUMP = dumpPath
    const url = 'http://127.0.0.1:17891/remote'
    const onChanged = vi.fn()
    const manager = new RemoteBridgeProcess({
      auth,
      configStore,
      configDir: join(dir, 'bridge'),
      niomaUrl: () => url,
      resolveBinary: () => script,
      onChanged,
      stopTimeoutMs: 500,
    })
    try {
      // 启用远程连接且存在凭据：sync 自动启动；Token 通过环境变量传递，不出现在参数里。
      await manager.sync()
      await waitFor(() => existsSync(dumpPath))
      const dump = JSON.parse(readFileSync(dumpPath, 'utf8')) as { argv: string[]; token: string }
      expect(dump.token).toBe(token)
      expect(dump.argv).toEqual(['-config-dir', join(dir, 'bridge'), '-url', url])
      expect(dump.argv.join(' ')).not.toContain(token)

      const running = manager.status()
      expect(running).toMatchObject({ available: true, running: true, bridgeId, binaryPath: script })
      expect(running.pid).toBeGreaterThan(0)
      expect(onChanged).toHaveBeenCalled()

      // 手动停止后本次运行不自动重启
      await manager.stop()
      expect(manager.status().running).toBe(false)
      await manager.sync()
      expect(manager.status().running).toBe(false)

      // 手动启动恢复；撤销凭据后 sync 停止且不再启动
      await manager.start()
      expect(manager.status().running).toBe(true)
      auth.revokeToken(bridgeId)
      await manager.sync()
      expect(manager.status().running).toBe(false)
    } finally {
      await manager.stop()
    }
  })

  it('reports a missing binary without throwing from sync', async () => {
    dir = mkdtempSync(join(tmpdir(), 'nioma-bridge-missing-'))
    const { configStore, auth } = makeStores(dir)
    const manager = new RemoteBridgeProcess({
      auth,
      configStore,
      configDir: join(dir, 'bridge'),
      niomaUrl: () => 'http://127.0.0.1:17891/remote',
      resolveBinary: () => undefined,
    })
    const status = manager.status()
    expect(status.available).toBe(false)
    expect(status.running).toBe(false)
    expect(status.error).toContain('未找到 desktop-bridge')
    await expect(manager.sync()).resolves.toBeUndefined()
    expect(manager.status().running).toBe(false)
  })
})
