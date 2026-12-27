import { existsSync, writeFileSync } from 'node:fs'
import { FileKeyProvider, MockSystemKeyring } from '../key-provider.ts'
import { EncryptedSessionLogStorage } from '../encrypted-session-log-storage.ts'

/**
 * G14 子进程夹具：两个进程同时首次创建同一加密会话。
 * 只操作隔离临时目录与模拟钥匙串。
 */
interface Options {
  rootDir: string
  dataDir: string
  keyringAccount: string
  rootKeyHex: string
  sessionId: string
  record: Record<string, unknown>
  barrier?: { readyFile: string; startFile: string }
}

const options = JSON.parse(process.argv[2] ?? '{}') as Options
const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
function waitFile(path: string, timeoutMs = 20_000): boolean {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) return false
    sleep(5)
  }
  return true
}

const output: Record<string, unknown> = { ok: false }
try {
  const keyring = new MockSystemKeyring(options.keyringAccount, Buffer.from(options.rootKeyHex, 'hex'))
  const provider = new FileKeyProvider({
    dataDir: options.dataDir,
    keyring,
    namespace: 'marker-child',
  })
  const storage = new EncryptedSessionLogStorage({ rootDir: options.rootDir, provider })
  if (options.barrier) {
    writeFileSync(options.barrier.readyFile, 'ready')
    if (!waitFile(options.barrier.startFile)) throw new Error('barrier timeout')
  }
  storage.appendEvent(options.sessionId, options.record)
  storage.close()
  output.ok = true
} catch (error) {
  const err = error as { code?: string; message?: string; name?: string }
  output.ok = false
  output.error = { code: err.code ?? err.name ?? 'ERROR', message: err.message ?? String(error) }
}
process.stdout.write(JSON.stringify(output))
