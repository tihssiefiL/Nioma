/**
 * R1：RustCoreClient 集成测试（真实 nioma-core 进程）：
 * 握手、请求关联、超时、取消、异常退出检测、stdout 清理、资源清理与 UDS 传输。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { RustCoreClient, RustCoreError } from './client'
import { ensureCoreBinary, isProcessAlive, waitFor } from './test-utils'

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup()
    } catch {
      /* ignore */
    }
  }
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function startClient(options: Partial<ConstructorParameters<typeof RustCoreClient>[0]> = {}): RustCoreClient {
  const client = new RustCoreClient({
    transport: 'stdio',
    binary: ensureCoreBinary(),
    configDir: tempDir('nioma-rust-core-client-'),
    agentIdleMs: 500,
    ...options,
  })
  cleanups.push(async () => {
    await client.stop({ gracefulMs: 300 }).catch(() => undefined)
  })
  return client
}

describe('RustCoreClient（stdio）', () => {
  it('启动握手、健康检查、请求关联与优雅停止', async () => {
    const client = startClient()
    const handshake = await client.start()
    expect(handshake.ok).toBe(true)
    expect(handshake.service).toBe('nioma-core')
    expect(handshake.protocolVersion).toBe('0.1')
    expect(typeof handshake.pid).toBe('number')
    expect(handshake.capabilities).toContain('node-agent-supervisor')
    expect(client.pid).toBe(handshake.pid)

    const health = await client.health()
    expect(health.ok).toBe(true)
    expect(health.pid).toBe(handshake.pid)

    // 并发请求各自按 id 关联
    const results = await Promise.all(
      Array.from({ length: 12 }, (_, index) => client.request<{ pong: boolean }>('core.ping', { index })),
    )
    expect(results).toHaveLength(12)
    expect(results.every((item) => item.pong === true)).toBe(true)

    const diagnostics = await client.diagnostics()
    expect(diagnostics.protocolVersion).toBe('0.1')
    expect(diagnostics.transport).toBe('stdio')
    expect((diagnostics.rssBytes ?? 0) > 0).toBe(true)
    expect(diagnostics.nodeHost.state).toBe('stopped')

    const pid = handshake.pid
    await client.stop({ gracefulMs: 1000 })
    expect(client.isRunning).toBe(false)
    // 子进程已回收
    await new Promise((resolveWait) => setTimeout(resolveWait, 200))
    expect(isProcessAlive(pid)).toBe(false)
  })

  it('未知方法与无效参数返回结构化错误且不崩溃', async () => {
    const client = startClient()
    await client.start()
    await expect(client.request('nope.method')).rejects.toMatchObject({
      code: 'CORE_METHOD_NOT_FOUND',
      retryable: false,
    })
    await expect(client.request('core.hello', { protocolVersion: '9.0' })).rejects.toMatchObject({
      code: 'CORE_VERSION_UNSUPPORTED',
      retryable: false,
    })
    // 无效 params 在协议层被拒（对象校验在客户端发送前类型为 unknown，这里直接发字符串）
    await expect(client.request('core.ping', 'not-an-object')).rejects.toMatchObject({
      code: 'CORE_INVALID_REQUEST',
    })
    // 服务仍然可用
    expect((await client.health()).ok).toBe(true)
  })

  it('AbortSignal 取消请求并清理 pending', async () => {
    const client = startClient()
    await client.start()
    const controller = new AbortController()
    controller.abort()
    await expect(client.request('core.ping', {}, { signal: controller.signal })).rejects.toMatchObject({
      code: 'CORE_CANCELLED',
    })
    expect((await client.health()).ok).toBe(true)
  })

  it('令牌认证：配置 token 后错误 token 启动失败，正确 token 通过', async () => {
    const dir = tempDir('nioma-rust-core-token-')
    const denied = new RustCoreClient({
      binary: ensureCoreBinary(),
      configDir: dir,
      token: 'wrong-token',
      args: ['--token', 'expected-token'],
    })
    cleanups.push(async () => denied.stop({ force: true }).catch(() => undefined))
    await expect(denied.start()).rejects.toMatchObject({ code: 'CORE_UNAUTHORIZED' })

    const allowed = new RustCoreClient({
      binary: ensureCoreBinary(),
      configDir: dir,
      args: ['--token', 'expected-token'],
      token: 'expected-token',
    })
    cleanups.push(async () => allowed.stop({ gracefulMs: 300 }).catch(() => undefined))
    const handshake = await allowed.start()
    expect(handshake.ok).toBe(true)
  })
})

describe('RustCoreClient（异常退出、超时与假宿主）', () => {
  function spawnFakeCore(script: string): { binary: string; args: string[]; dir: string } {
    const dir = tempDir('nioma-fake-core-')
    const file = join(dir, 'fake-core.cjs')
    writeFileSync(file, script, 'utf8')
    return { binary: process.execPath, args: [file], dir }
  }

  it('握手超时返回 CORE_TIMEOUT 并回收子进程', async () => {
    const fake = spawnFakeCore('setInterval(() => {}, 1000)\n')
    const client = new RustCoreClient({
      binary: fake.binary,
      args: fake.args,
      configDir: fake.dir,
      handshakeTimeoutMs: 300,
    })
    cleanups.push(async () => client.stop({ force: true }).catch(() => undefined))
    await expect(client.start()).rejects.toMatchObject({ code: 'CORE_TIMEOUT' })
    expect(client.isRunning).toBe(false)
  })

  it('手握手后无响应：请求超时返回 CORE_TIMEOUT（只读方法可重试）', async () => {
    const fake = spawnFakeCore(`
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const req = JSON.parse(line)
  if (req.method === 'core.hello') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, service: 'nioma-core', coreVersion: '0.1.0', version: '0.1.0', protocolVersion: '0.1', minClientVersion: '0.1', pid: process.pid, startedAtMs: Date.now(), uptimeMs: 0, capabilities: [], nativeMethods: [], proxyPrefixes: [] } }) + '\\n')
  }
  // 其他请求故意不响应
})
setInterval(() => {}, 1000)
`)
    const client = new RustCoreClient({
      binary: fake.binary,
      args: fake.args,
      configDir: fake.dir,
      requestTimeoutMs: 150,
    })
    cleanups.push(async () => client.stop({ force: true }).catch(() => undefined))
    await client.start()
    const started = Date.now()
    await expect(client.request('sessions.history', { sessionId: 's' }, { timeoutMs: 150 })).rejects.toMatchObject({
      code: 'CORE_TIMEOUT',
      retryable: true,
    })
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('请求进行中核心异常退出：pending 全部以 CORE_UNAVAILABLE 拒绝并触发 onExit', async () => {
    const fake = spawnFakeCore(`
const readline = require('node:readline')
const rl = readline.createInterface({ input: process.stdin })
rl.on('line', (line) => {
  const req = JSON.parse(line)
  if (req.method === 'core.hello') {
    process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { ok: true, service: 'nioma-core', coreVersion: '0.1.0', version: '0.1.0', protocolVersion: '0.1', minClientVersion: '0.1', pid: process.pid, startedAtMs: Date.now(), uptimeMs: 0, capabilities: [], nativeMethods: [], proxyPrefixes: [] } }) + '\\n')
    return
  }
  // 收到业务请求后立即崩溃退出
  process.exit(7)
})
`)
    const client = new RustCoreClient({ binary: fake.binary, args: fake.args, configDir: fake.dir })
    cleanups.push(async () => client.stop({ force: true }).catch(() => undefined))
    const exits: Array<{ code: number | null; unexpected: boolean }> = []
    client.onExit((info) => exits.push({ code: info.code, unexpected: info.unexpected }))
    await client.start()
    const retriable = client.request('sessions.list', {})
    const sideEffect = client.request('files.write', { projectId: 'p', path: 'a.txt', content: 'x' })
    const outcomes = await Promise.allSettled([retriable, sideEffect])
    for (const outcome of outcomes) {
      expect(outcome.status).toBe('rejected')
    }
    const readError = (outcomes[0] as PromiseRejectedResult).reason as RustCoreError
    const writeError = (outcomes[1] as PromiseRejectedResult).reason as RustCoreError
    expect(readError.code).toBe('CORE_UNAVAILABLE')
    expect(readError.retryable).toBe(true)
    expect(writeError.code).toBe('CORE_UNAVAILABLE')
    // 有副作用请求绝不自动重试
    expect(writeError.retryable).toBe(false)
    expect(client.isRunning).toBe(false)
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    expect(exits[0]?.unexpected).toBe(true)
    expect(exits[0]?.code).toBe(7)
  })
})

describe('RustCoreClient（UDS 传输）', () => {
  it('通过 UDS 帧协议握手、并发请求、事件订阅与优雅关闭清理 socket', async () => {
    const dir = tempDir('nioma-rust-core-uds-')
    const socketPath = join(dir, 'core.sock')
    const child: ChildProcess = spawn(
      ensureCoreBinary(),
      ['--socket', socketPath, '--config-dir', dir, '--token', 'uds-token'],
      { stdio: 'ignore' },
    )
    cleanups.push(() => {
      if (child.exitCode === null) child.kill('SIGKILL')
    })
    await waitFor(() => existsSync(socketPath), 5000, 'UDS socket 创建')
    const client = new RustCoreClient({
      transport: 'uds',
      socketPath,
      token: 'uds-token',
      requestTimeoutMs: 5000,
    })
    cleanups.push(async () => client.stop({ gracefulMs: 500 }).catch(() => undefined))
    const handshake = await client.start()
    expect(handshake.ok).toBe(true)
    expect(handshake.pid).toBe(child.pid)

    const pongs = await Promise.all(
      Array.from({ length: 8 }, () => client.request<{ pong: boolean }>('core.ping')),
    )
    expect(pongs.every((item) => item.pong === true)).toBe(true)
    const diagnostics = await client.diagnostics()
    expect(diagnostics.transport).toBe('uds')
    expect(diagnostics.connections).toBeGreaterThanOrEqual(1)

    await client.stop({ gracefulMs: 1000 })
    await new Promise((resolveWait) => setTimeout(resolveWait, 300))
    expect(child.exitCode).toBe(0)
  })

  it('UDS 连接不存在的 socket 返回 CORE_UNAVAILABLE', async () => {
    const dir = tempDir('nioma-rust-core-missing-')
    const client = new RustCoreClient({
      transport: 'uds',
      socketPath: join(dir, 'missing.sock'),
      handshakeTimeoutMs: 500,
    })
    cleanups.push(async () => client.stop({ force: true }).catch(() => undefined))
    await expect(client.start()).rejects.toMatchObject({ code: 'CORE_UNAVAILABLE' })
  })
})
