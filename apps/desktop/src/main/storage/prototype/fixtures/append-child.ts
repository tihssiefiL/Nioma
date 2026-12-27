import { appendFileSync, existsSync, writeFileSync } from 'node:fs'
import { FileKeyProvider, MockSystemKeyring } from '../key-provider.ts'
import { EncryptedAppendLog } from '../encrypted-append-store.ts'

/**
 * 追加加密日志子进程夹具（隔离临时目录 + 模拟钥匙串）：
 * 支持在写入 N 条后真实退出（可选留下残缺尾部帧），以及持锁等待并发测试。
 */
const options = JSON.parse(process.argv[2] ?? '{}') as {
  dataDir: string
  filePath: string
  sessionId: string
  keyringAccount: string
  rootKeyHex: string
  records?: Array<Record<string, unknown>>
  exitAfter?: number
  partialTailBytes?: number
  hold?: { readyFile: string; goFile: string }
  useCreate?: boolean
}

const keyring = new MockSystemKeyring(options.keyringAccount, Buffer.from(options.rootKeyHex, 'hex'))
const provider = new FileKeyProvider({ dataDir: options.dataDir, keyring })
const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

try {
  const log = EncryptedAppendLog.open({
    filePath: options.filePath,
    sessionId: options.sessionId,
    provider,
    create: true,
    hooks: {
      onCheckpoint: (point, detail) => {
        if (point !== 'appended') return
        if (options.exitAfter !== undefined && detail === options.exitAfter) {
          if ((options.partialTailBytes ?? 0) > 0) {
            const total = options.partialTailBytes!
            const lenPrefix = Buffer.alloc(4)
            lenPrefix.writeUInt32BE(4096, 0)
            const partial = Buffer.alloc(Math.max(0, total - 4), 0x7b)
            appendFileSync(options.filePath, Buffer.concat([lenPrefix, partial]).subarray(0, total))
          }
          process.exit(70)
        }
      },
    },
  })
  if (options.hold) {
    writeFileSync(options.hold.readyFile, 'ready')
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline && !existsSync(options.hold.goFile)) sleep(20)
    log.close()
    process.stdout.write(JSON.stringify({ ok: true }))
  } else {
    const records = options.records ?? []
    for (const record of records) {
      log.append(record)
    }
    log.close()
    process.stdout.write(JSON.stringify({ ok: true, count: log.info.recordCount }))
  }
} catch (error) {
  const err = error as { code?: string; message?: string }
  process.stdout.write(JSON.stringify({ ok: false, code: err.code ?? 'ERROR', message: err.message }))
  process.exitCode = 2
}
