import { existsSync, writeFileSync } from 'node:fs'
import { FileKeyProvider, MockSystemKeyring } from '../key-provider.ts'
import { EncryptedAppendLog } from '../encrypted-append-store.ts'

/**
 * 第十八轮并发/锁所有权子进程夹具：只操作隔离临时目录与模拟钥匙串。
 * 支持开前屏障、打开后等待、失去锁后继续追加、再等待关闭等步骤。
 */
interface Options {
  dataDir: string
  filePath: string
  sessionId: string
  keyringAccount: string
  rootKeyHex: string
  records?: Array<Record<string, unknown>>
  waitBeforeOpen?: { readyFile: string; startFile: string }
  holdAfterOpen?: { readyFile: string; goFile: string }
  appendAfterGo?: Array<Record<string, unknown>>
  holdAfterAppend?: { readyFile: string; goFile: string }
  appendAfterSecondGo?: Array<Record<string, unknown>>
  close?: boolean
  extra?: Record<string, unknown>
}

const options = JSON.parse(process.argv[2] ?? '{}') as Options
const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
function waitFile(path: string, timeoutMs = 20_000): boolean {
  const deadline = Date.now() + timeoutMs
  while (!existsSync(path)) {
    if (Date.now() > deadline) return false
    sleep(10)
  }
  return true
}

const output: Record<string, unknown> = { ok: false }

try {
  if (options.waitBeforeOpen) {
    writeFileSync(options.waitBeforeOpen.readyFile, 'ready')
    if (!waitFile(options.waitBeforeOpen.startFile)) {
      throw new Error('waitBeforeOpen 超时')
    }
  }
  const keyring = new MockSystemKeyring(
    options.keyringAccount,
    Buffer.from(options.rootKeyHex, 'hex'),
  )
  const provider = new FileKeyProvider({ dataDir: options.dataDir, keyring })
  const log = EncryptedAppendLog.open({
    filePath: options.filePath,
    sessionId: options.sessionId,
    provider,
    ...(options.extra ?? {}),
  })
  output.opened = true
  if (options.records) {
    for (const record of options.records) log.append(record)
    output.initialCount = log.info.recordCount
  }
  if (options.holdAfterOpen) {
    writeFileSync(options.holdAfterOpen.readyFile, String(log.info.recordCount))
    if (!waitFile(options.holdAfterOpen.goFile)) throw new Error('holdAfterOpen 超时')
  }
  if (options.appendAfterGo) {
    for (const record of options.appendAfterGo) log.append(record)
    output.afterGoCount = log.info.recordCount
  }
  if (options.holdAfterAppend) {
    writeFileSync(options.holdAfterAppend.readyFile, String(log.info.recordCount))
    if (!waitFile(options.holdAfterAppend.goFile)) throw new Error('holdAfterAppend 超时')
  }
  if (options.appendAfterSecondGo) {
    for (const record of options.appendAfterSecondGo) log.append(record)
    output.afterSecondGoCount = log.info.recordCount
  }
  if (options.close !== false) log.close()
  output.ok = true
  output.recordCount = log.info.recordCount
} catch (error) {
  const err = error as { code?: string; message?: string; name?: string }
  output.ok = false
  output.error = { code: err.code ?? err.name ?? 'ERROR', message: err.message ?? String(error) }
}
process.stdout.write(JSON.stringify(output))
