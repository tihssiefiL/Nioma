import { FileKeyProvider, MockSystemKeyring } from '../key-provider.ts'
import { StorageMigrator } from '../migration.ts'

/**
 * 隔离迁移/清理/恢复子进程夹具：
 * 由父测试用临时目录、合成数据与独立模拟钥匙串启动；在指定检查点真实退出，
 * 不触碰任何真实用户数据、真实系统钥匙串或真实应用进程。
 */
const [action, optionsJson] = process.argv.slice(2)
const options = JSON.parse(optionsJson ?? '{}') as {
  dataDir: string
  sourceDir: string
  encryptedRoot: string
  keyringAccount: string
  rootKeyHex: string
  exitAt?: string
  exitDetail?: number
  abortAt?: { point: string; detail?: number }
  adoptGeneration?: string
}

const keyring = new MockSystemKeyring(
  options.keyringAccount,
  Buffer.from(options.rootKeyHex, 'hex'),
)
const provider = new FileKeyProvider({ dataDir: options.dataDir, keyring })
const signal = { aborted: false }

const matches = (point: string, detail: number | undefined, target: string, targetDetail?: number): boolean => {
  if (point !== target) return false
  return targetDetail === undefined || detail === targetDetail
}

const hooks = {
  onCheckpoint: (point: string, detail?: number) => {
    if (options.abortAt && matches(point, detail, options.abortAt.point, options.abortAt.detail)) {
      signal.aborted = true
    }
    if (options.exitAt && matches(point, detail, options.exitAt, options.exitDetail)) {
      process.exit(70)
    }
  },
  beforeCleanupDelete: () => {},
  afterCleanupDelete: () => {},
}

const migrator = new StorageMigrator({
  sourceDir: options.sourceDir,
  encryptedRoot: options.encryptedRoot,
  provider,
  signal,
  hooks,
  lockStaleMs: 0,
})

try {
  if (action === 'migrate') {
    const result = await migrator.run()
    process.stdout.write(JSON.stringify({ ok: true, result }))
  } else if (action === 'recover') {
    const result = await migrator.recover()
    process.stdout.write(JSON.stringify({ ok: true, result }))
  } else if (action === 'cleanup') {
    await migrator.cleanupPlaintextBackup({ confirm: true, hooks })
    process.stdout.write(JSON.stringify({ ok: true }))
  } else if (action === 'adopt') {
    const result = await migrator.adoptGeneration(options.adoptGeneration ?? '', { confirm: true })
    process.stdout.write(JSON.stringify({ ok: true, result }))
  } else {
    process.stdout.write(JSON.stringify({ ok: false, error: 'unknown action' }))
    process.exitCode = 2
  }
} catch (error) {
  const err = error as { code?: string; message?: string }
  process.stdout.write(JSON.stringify({ ok: false, code: err.code ?? 'ERROR', message: err.message }))
  process.exitCode = 2
}
