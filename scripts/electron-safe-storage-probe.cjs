/**
 * 真实 Electron 运行时 safeStorage 能力探针（隔离临时目录 + mock 钥匙串）。
 *
 * 用途：验证 Electron safeStorage API 可用性与后端探测行为。启动时必须传入
 * `--use-mock-keychain` 并把 HOME/NIOMA_HOME/userData 指向临时目录，避免触碰
 * 真实系统钥匙串或现有应用凭据。结果写入 argv 指定 JSON 文件，不输出密钥。
 */
const { app, safeStorage } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const outFile = process.argv[process.argv.length - 1]
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nioma-electron-safe-probe-'))
app.setPath('userData', path.join(tmp, 'userData'))
app.setPath('appData', path.join(tmp, 'appData'))
app.setName('NiomaSafeProbe')

const result = {
  runtime: 'electron',
  electronVersion: process.versions.electron,
  nodeVersion: process.versions.node,
  platform: process.platform,
  isolatedHome: tmp,
  mockKeychainSwitch: process.argv.includes('--use-mock-keychain') || app.commandLine.hasSwitch('use-mock-keychain'),
  apiShape: {
    hasIsAsyncEncryptionAvailable: typeof safeStorage.isAsyncEncryptionAvailable === 'function',
    hasEncryptStringAsync: typeof safeStorage.encryptStringAsync === 'function',
    hasDecryptStringAsync: typeof safeStorage.decryptStringAsync === 'function',
    hasGetSelectedStorageBackend: typeof safeStorage.getSelectedStorageBackend === 'function',
  },
}

app.whenReady().then(async () => {
  try {
    result.available = await safeStorage.isAsyncEncryptionAvailable()
    try {
      result.backend =
        typeof safeStorage.getSelectedStorageBackend === 'function'
          ? safeStorage.getSelectedStorageBackend()
          : 'unknown'
    } catch (error) {
      result.backend = 'unknown'
      result.backendError = String(error && error.message ? error.message : error)
    }
    if (result.available) {
      const plaintext = 'nioma-safe-storage-probe-synthetic-2026'
      const encrypted = await safeStorage.encryptStringAsync(plaintext)
      const first = await safeStorage.decryptStringAsync(encrypted)
      const decrypted = typeof first === 'string' ? first : first && first.result
      result.shouldReEncrypt = typeof first === 'object' && first ? Boolean(first.shouldReEncrypt) : false
      result.roundTrip = decrypted === plaintext
      result.ciphertextBytes = encrypted.length
      result.ciphertextContainsPlaintext = encrypted.toString('utf8').includes(plaintext)
      // 上下文/业务密钥形状（32 字节 base64 文本）往返验证，不写任何真实凭据。
      const syntheticKey = Buffer.alloc(32, 0x5a).toString('base64')
      const wrappedKey = await safeStorage.encryptStringAsync(syntheticKey)
      const dec = await safeStorage.decryptStringAsync(wrappedKey)
      const keyPlain = typeof dec === 'string' ? dec : dec && dec.result
      result.keyRoundTrip = keyPlain === syntheticKey
      result.keyWrappedBytes = wrappedKey.length
    } else {
      result.roundTrip = false
      result.reason = 'safeStorage 不可用（隔离环境/后端不支持）'
    }
  } catch (error) {
    result.error = String(error && error.message ? error.message : error)
  }
  try {
    result.filesInTemp = fs.readdirSync(tmp)
  } catch {
    result.filesInTemp = []
  }
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2))
  } catch (error) {
    result.writeError = String(error)
  }
  console.log('SAFE_PROBE_RESULT ' + JSON.stringify(result))
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  app.exit(0)
})
