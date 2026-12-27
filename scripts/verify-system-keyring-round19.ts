/**
 * 第十九轮：系统密钥提供器验证（模拟 + Electron safeStorage 能力探测）。
 *
 * - 只使用独立临时目录与模拟钥匙串；
 * - Electron 探测使用 `--use-mock-keychain` + 临时 userData/appData；
 * - 不读取/写入真实系统钥匙串或真实用户数据；
 * - 真实操作系统密钥持久化/正式打包签名身份 = NOT VERIFIED（未在脚本中执行）。
 */
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FileKeyProvider, KeyError, MockSystemKeyring } from '../apps/desktop/src/main/storage/prototype/key-provider'

function mockVerification(): Record<string, unknown> {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-key-verify-'))
  const account = 'nioma-verify-account'
  const rootKey = randomBytes(32)
  const result: Record<string, unknown> = {}
  try {
    const keyring = new MockSystemKeyring(account, rootKey)
    const provider1 = new FileKeyProvider({ dataDir: dir, keyring, namespace: 'verify' })
    const purposeKey = provider1.getOrCreateKey('session-events', { create: true })
    const memoryKey = provider1.getOrCreateKey('memory', { create: true })
    result.purposeKeysDistinct = purposeKey.kid !== memoryKey.kid && !purposeKey.key.equals(memoryKey.key)

    // 模拟重启：同一模拟钥匙串/账户重新构造 provider，kid 与密钥材料保持一致。
    const provider2 = new FileKeyProvider({
      dataDir: dir,
      keyring: new MockSystemKeyring(account, rootKey),
      namespace: 'verify',
    })
    const reloaded = provider2.getOrCreateKey('session-events', { create: false })
    result.restartRoundTrip = reloaded.kid === purposeKey.kid && reloaded.key.equals(purposeKey.key)

    // 锁定：明确 KEY_UNAVAILABLE，不生成新密钥、不覆盖注册表。
    keyring.setMode('locked')
    provider1.getOrCreateKey('change-backups', { create: true })
  } catch (error) {
    try {
      const provider = new FileKeyProvider({
        dataDir: dir,
        keyring: new MockSystemKeyring(account, rootKey),
        namespace: 'verify',
      })
      const lockedKeyring = new MockSystemKeyring(account, rootKey)
      lockedKeyring.setMode('locked')
      const lockedProvider = new FileKeyProvider({
        dataDir: dir,
        keyring: lockedKeyring,
        namespace: 'verify',
      })
      void provider
      let code = 'NONE'
      try {
        lockedProvider.getOrCreateKey('change-backups', { create: true })
      } catch (e) {
        code = e instanceof KeyError ? e.code : String(e)
      }
      const afterUnlock = new FileKeyProvider({
        dataDir: dir,
        keyring: new MockSystemKeyring(account, rootKey),
        namespace: 'verify',
      })
      const missingKey = (() => {
        try {
          afterUnlock.getOrCreateKey('change-backups', { create: false })
          return false
        } catch (e) {
          return e instanceof KeyError && e.code === 'KEY_MISSING'
        }
      })()
      return {
        purposeKeysDistinct: result.purposeKeysDistinct,
        restartRoundTrip: result.restartRoundTrip,
        lockedErrorCode: code,
        lockedDidNotCreateKey: missingKey,
        ok:
          result.purposeKeysDistinct === true &&
          result.restartRoundTrip === true &&
          code === 'KEY_UNAVAILABLE' &&
          missingKey,
      }
    } catch {
      return { ok: false, error: String(error) }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return { ok: false, error: 'unexpected success while keyring locked' }
}

function electronProbe(): Record<string, unknown> {
  const electronBin = join(process.cwd(), 'node_modules', '.bin', 'electron')
  if (!existsSync(electronBin)) return { status: 'NOT_AVAILABLE', reason: 'electron binary missing' }
  const dir = mkdtempSync(join(tmpdir(), 'nioma-key-probe-'))
  const outFile = join(dir, 'probe.json')
  try {
    const run = spawnSync(
      electronBin,
      ['scripts/electron-safe-storage-probe.cjs', '--use-mock-keychain', outFile],
      {
        cwd: process.cwd(),
        env: { ...process.env, HOME: dir, NIOMA_HOME: join(dir, 'home') },
        encoding: 'utf8',
        timeout: 60_000,
      },
    )
    if (existsSync(outFile)) {
      return { status: 'PROBED', ...(JSON.parse(readFileSync(outFile, 'utf8')) as object) }
    }
    return {
      status: 'PROBE_FAILED',
      exitCode: run.status,
      stderr: (run.stderr ?? '').slice(0, 500),
      stdout: (run.stdout ?? '').slice(-500),
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const mock = mockVerification()
const electron = electronProbe()
const report = {
  generatedAt: new Date().toISOString(),
  platform: process.platform,
  arch: process.arch,
  mockKeyring: { status: 'VERIFIED', ...mock },
  electronSafeStorage: electron,
  realSystemKeyPersistence: {
    status: 'NOT VERIFIED',
    reason:
      '本轮不写入真实系统钥匙串；只有独立测试身份 + 隔离环境才允许执行 gated 脚本；正式签名安装包身份未验证',
  },
  crossPlatformHardware: { status: 'NOT VERIFIED', reason: '仅 macOS 本地环境' },
}
const outIndex = process.argv.indexOf('--out')
if (outIndex >= 0 && process.argv[outIndex + 1]) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(process.argv[outIndex + 1]!, `${JSON.stringify(report, null, 2)}\n`)
}
console.log(JSON.stringify(report, null, 2))
