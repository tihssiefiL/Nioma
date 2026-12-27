import { existsSync, writeFileSync } from 'node:fs'
import { FileKeyProvider, MockSystemKeyring } from '../key-provider.ts'
import { StorageMigrator } from '../migration.ts'

/** 迁移持锁子进程夹具：在 preparing 检查点通知父进程并等待放行。 */
const [dataDir, sourceDir, encryptedRoot, account, hex, readyFile, goFile] = process.argv.slice(2)
const sleep = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}
const keyring = new MockSystemKeyring(account!, Buffer.from(hex!, 'hex'))
const provider = new FileKeyProvider({ dataDir: dataDir!, keyring })
let announced = false
const migrator = new StorageMigrator({
  sourceDir: sourceDir!,
  encryptedRoot: encryptedRoot!,
  provider,
  hooks: {
    onCheckpoint: (point) => {
      if (!announced && point === 'preparing') {
        announced = true
        writeFileSync(readyFile!, point)
        const deadline = Date.now() + 15_000
        while (Date.now() < deadline && !existsSync(goFile!)) sleep(20)
      }
    },
  },
})
try {
  await migrator.run()
  process.stdout.write(JSON.stringify({ ok: true }))
} catch (error) {
  const err = error as { code?: string; message?: string }
  process.stdout.write(JSON.stringify({ ok: false, error: { code: err.code, message: err.message } }))
}
