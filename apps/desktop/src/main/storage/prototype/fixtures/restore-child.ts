import { existsSync, writeFileSync } from 'node:fs'
import { restoreEncryptedBackup } from '../backup.ts'

/**
 * 隔离恢复子进程夹具：仅操作测试传入的临时目录，用于真实进程退出与并发锁测试。
 */
const [backupFile, targetDir, passphrase, optionsJson] = process.argv.slice(2)
const options = JSON.parse(optionsJson ?? '{}') as {
  exitAt?: string
  exitDetail?: number
  holdAt?: string
  readyFile?: string
  goFile?: string
  holdMs?: number
}

const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

try {
  const result = restoreEncryptedBackup({
    backupFile: backupFile!,
    targetDir: targetDir!,
    passphrase: passphrase!,
    ...(options.holdAt || options.exitAt
      ? {
          hooks: {
            onCheckpoint: (point: string, detail?: number) => {
              if (
                options.exitAt === point &&
                (options.exitDetail === undefined || options.exitDetail === detail)
              ) {
                process.exit(70)
              }
              if (options.holdAt === point) {
                if (options.readyFile) writeFileSync(options.readyFile, 'ready')
                const deadline = Date.now() + (options.holdMs ?? 10_000)
                while (Date.now() < deadline) {
                  if (options.goFile && existsSync(options.goFile)) break
                  sleep(20)
                }
              }
            },
          },
        }
      : {}),
  })
  process.stdout.write(JSON.stringify({ ok: true, restored: result.restoredFiles.length }))
} catch (error) {
  const err = error as { code?: string; message?: string }
  process.stdout.write(JSON.stringify({ ok: false, code: err.code ?? 'ERROR', message: err.message }))
  process.exitCode = 2
}
