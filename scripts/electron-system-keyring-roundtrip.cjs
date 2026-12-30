/**
 * 独立可运行的真实系统安全存储往返验证脚本（第十九轮准备，默认不执行）。
 *
 * 安全门槛：
 * - 必须显式设置 NIOMA_VERIFY_REAL_KEYRING=1；
 * - 必须显式指定独立临时输出文件（argv 最后一个参数）；
 * - 使用独立应用名与临时 userData，不读取/修改正式 Nioma 业务密钥或 ~/.nioma；
 * - 仅对随机生成的合成 32 字节材料做 safeStorage encrypt/decrypt，不写任何日志密钥。
 *
 * 用法（只有在确认可以接受系统钥匙串出现独立测试条目时）：
 *   NIOMA_VERIFY_REAL_KEYRING=1 ./node_modules/.bin/electron \
 *     scripts/electron-system-keyring-roundtrip.cjs /tmp/nioma-real-keyring-result.json
 */
const { app, safeStorage } = require('electron')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

if (process.env.NIOMA_VERIFY_REAL_KEYRING !== '1') {
  console.error('REFUSED: 设置 NIOMA_VERIFY_REAL_KEYRING=1 且确认隔离环境后才可执行真实系统钥匙串验证')
  process.exit(2)
}
const outFile = process.argv[process.argv.length - 1]
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nioma-keyring-verify-'))
app.setPath('userData', path.join(tmp, 'userData'))
app.setPath('appData', path.join(tmp, 'appData'))
app.setName('NiomaKeyringVerifyIsolated')

app.whenReady().then(async () => {
  const result = {
    runtime: 'electron',
    electronVersion: process.versions.electron,
    platform: process.platform,
    isolatedUserData: true,
    generatedAt: new Date().toISOString(),
  }
  try {
    result.available = await safeStorage.isAsyncEncryptionAvailable()
    result.backend =
      typeof safeStorage.getSelectedStorageBackend === 'function'
        ? safeStorage.getSelectedStorageBackend()
        : 'unknown'
    if (!result.available) {
      result.ok = false
      result.error = '系统安全存储不可用'
    } else {
      const synthetic = require('node:crypto').randomBytes(32).toString('base64')
      const wrapped = await safeStorage.encryptStringAsync(synthetic)
      result.wrappedBytes = wrapped.length
      result.ciphertextContainsPlaintext = wrapped.toString('utf8').includes(synthetic)
      const decrypted = await safeStorage.decryptStringAsync(wrapped)
      const unwrapped = typeof decrypted === 'string' ? decrypted : decrypted && decrypted.result
      result.shouldReEncrypt =
        typeof decrypted === 'object' && decrypted ? Boolean(decrypted.shouldReEncrypt) : false
      result.roundTrip = unwrapped === synthetic
      result.ok = result.roundTrip && !result.ciphertextContainsPlaintext
    }
  } catch (error) {
    result.ok = false
    result.error = String(error && error.message ? error.message : error)
  }
  try {
    fs.mkdirSync(path.dirname(outFile), { recursive: true })
    fs.writeFileSync(outFile, JSON.stringify(result, null, 2))
  } catch {
    /* ignore */
  }
  console.log('REAL_KEYRING_VERIFY_RESULT ' + JSON.stringify(result))
  try {
    fs.rmSync(tmp, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
  app.exit(0)
})
