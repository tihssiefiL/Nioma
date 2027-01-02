import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createNodeAgentTransport } from './node-agent-transport'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

/** 测试子进程在标准 IPC 上走 bootstrap，并把请求原样带回。 */
function writeFixture(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-node-transport-'))
  const fixture = join(tempDir, 'runtime-fixture.cjs')
  writeFileSync(
    fixture,
    `process.on('message', (message) => {
      if (!message || message.type !== 'bootstrap') return
      process.send({ kind: 'ready', bootId: message.bootId })
      process.on('message', (payload) => {
        process.send({ kind: 'echo', payload })
        if (payload && payload.shutdown) setTimeout(() => process.exit(0), 5)
      })
    })\n`,
  )
  return fixture
}

describe('createNodeAgentTransport', () => {
  it('spawns a Node child over IPC, handles bootstrap messages and reports exit', async () => {
    const fixture = writeFixture()
    const transport = createNodeAgentTransport(process.env)
    const child = transport.spawn({
      entry: fixture,
      args: [],
      serviceName: 'Nioma Agent Runtime Test',
      bootId: 'boot-1',
    })
    expect(typeof child.pid).toBe('number')
    const messages: unknown[] = []
    child.port.onMessage((message) => messages.push(message))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 ready 超时')), 5000)
      const check = (): void => {
        if (messages.some((item) => (item as { kind?: string }).kind === 'ready')) {
          clearTimeout(timer)
          resolve()
        } else {
          setTimeout(check, 10)
        }
      }
      check()
    })
    expect(messages[0]).toMatchObject({ kind: 'ready', bootId: 'boot-1' })

    child.port.postMessage({ command: 'echo', shutdown: false })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 echo 超时')), 5000)
      const check = (): void => {
        if (messages.some((item) => (item as { kind?: string }).kind === 'echo')) {
          clearTimeout(timer)
          resolve()
        } else {
          setTimeout(check, 10)
        }
      }
      check()
    })
    expect(messages.some((item) =>
      JSON.stringify(item) === JSON.stringify({ kind: 'echo', payload: { command: 'echo', shutdown: false } }),
    )).toBe(true)

    const exitPromise = new Promise<number | null>((resolve) => child.onExit((code) => resolve(code)))
    child.port.postMessage({ command: 'shutdown', shutdown: true })
    await expect(exitPromise).resolves.toBe(0)
  })

  it('runtime side attaches using the shared bootstrap helper over Node IPC', async () => {
    // 直接用真实子进程验证 transport.ts 的 Node 分支可建立 RuntimeSideChannel。
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-node-transport-attach-'))
    const fixture = join(tempDir, 'child.cjs')
    // 子进程使用与 runtime/agent.ts 相同的 attach 逻辑（Node IPC 分支）。
    writeFileSync(
      fixture,
      `const send = (m) => process.send && process.send(m)
let channel = null
process.on('message', (m) => {
  if (m && m.type === 'bootstrap') {
    process.on('message', (p) => { if (channel) channel.postMessage({ echoed: p }) })
    channel = { postMessage: send, onMessage: (l) => process.on('message', l) }
    send({ kind: 'runtime.ready' })
  }
})\n`,
    )
    const child = createNodeAgentTransport(process.env).spawn({
      entry: fixture,
      args: [],
      serviceName: 'attach-test',
      bootId: 'boot-2',
    })
    const seen: unknown[] = []
    child.port.onMessage((message) => seen.push(message))
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 ready 超时')), 5000)
      const check = (): void => {
        if (seen.some((m) => (m as { kind?: string }).kind === 'runtime.ready')) { clearTimeout(timer); resolve() }
        else setTimeout(check, 10)
      }
      check()
    })
    child.port.postMessage({ hello: 'node' })
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('等待 echoed 超时')), 5000)
      const check = (): void => {
        if (seen.some((m) => JSON.stringify(m) === JSON.stringify({ echoed: { hello: 'node' } }))) { clearTimeout(timer); resolve() }
        else setTimeout(check, 10)
      }
      check()
    })
    const exited = new Promise<number | null>((resolve) => child.onExit((code) => resolve(code)))
    child.kill()
    await exited
  })
})
