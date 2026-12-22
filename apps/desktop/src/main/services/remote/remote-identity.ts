import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { RemoteIdentity } from '@nioma/protocol'
import { getConfigDir } from '../../config-paths'

interface IdentityFile {
  version: 1
  /** Ed25519 私钥（PKCS#8 PEM）。 */
  privateKeyPem: string
  publicKey: string
  fingerprint: string
}

/** 公钥指纹：sha256(raw 32 字节公钥) 的 base64url。 */
export function fingerprintOfPublicKey(publicKeyBase64: string): string {
  return createHash('sha256').update(Buffer.from(publicKeyBase64, 'base64')).digest('base64url')
}

/** raw Ed25519 公钥（base64）转小写十六进制，用于与 iroh EndpointId 比对。 */
export function publicKeyHex(publicKeyBase64: string): string {
  return Buffer.from(publicKeyBase64, 'base64').toString('hex')
}

/** raw Ed25519 公钥（32 字节）；格式不对返回 null。 */
export function isValidDevicePublicKey(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const raw = Buffer.from(value, 'base64')
    return raw.length === 32 && raw.toString('base64') === value
  } catch {
    return false
  }
}

/**
 * 桌面身份密钥：用于生成二维码里的桌面指纹。
 *
 * 首版不依赖桌面证书链，只保存一把 Ed25519 身份密钥及其指纹；
 * 手机校验二维码里的指纹即可确认配对对象。重装或密钥丢失后指纹变化，
 * 手机不会自动接受新指纹，需要重新配对。
 */
export class RemoteIdentityStore {
  private privateKey: KeyObject | undefined
  private own: RemoteIdentity | undefined

  constructor(private readonly file: string = join(getConfigDir(), 'remote-identity.json')) {
    this.load()
  }

  get(): RemoteIdentity {
    if (!this.own) this.create()
    return { ...this.own! }
  }

  /** 用桌面私钥签名（供协议测试 / 后续场景使用）。 */
  sign(text: string): string {
    this.get()
    return sign(null, Buffer.from(text, 'utf8'), this.privateKey!).toString('base64')
  }

  private create(): void {
    const pair = generateKeyPairSync('ed25519')
    const spki = pair.publicKey.export({ type: 'spki', format: 'der' })
    const publicKey = spki.subarray(spki.length - 32).toString('base64')
    const privateKeyPem = pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    const fingerprint = fingerprintOfPublicKey(publicKey)
    this.privateKey = pair.privateKey
    this.own = { fingerprint, publicKey }
    mkdirSync(dirname(this.file), { recursive: true })
    const payload: IdentityFile = { version: 1, privateKeyPem, publicKey, fingerprint }
    writeFileSync(this.file, JSON.stringify(payload, null, 2), { mode: 0o600 })
  }

  private load(): void {
    if (!existsSync(this.file)) {
      this.create()
      return
    }
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<IdentityFile>
      if (
        typeof parsed.privateKeyPem === 'string' &&
        typeof parsed.publicKey === 'string' &&
        typeof parsed.fingerprint === 'string'
      ) {
        this.privateKey = createPrivateKey(parsed.privateKeyPem)
        this.own = { fingerprint: parsed.fingerprint, publicKey: parsed.publicKey }
        return
      }
    } catch {
      // 损坏的身份文件按新建处理：指纹变化后手机需要重新配对。
    }
    this.create()
  }
}

/** 校验设备对给定文本的 Ed25519 签名（设备公钥为 base64 raw 32 字节）。 */
export function verifyDeviceSignature(
  publicKeyBase64: string,
  text: string,
  signatureBase64: string,
): boolean {
  if (!isValidDevicePublicKey(publicKeyBase64)) return false
  try {
    const raw = Buffer.from(publicKeyBase64, 'base64')
    // Ed25519 SubjectPublicKeyInfo 前缀（RFC 8410）：30 2a 30 05 06 03 2b 65 70 03 21 00 + 32 字节公钥。
    const der = Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      raw,
    ])
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' })
    return verify(null, Buffer.from(text, 'utf8'), key, Buffer.from(signatureBase64, 'base64'))
  } catch {
    return false
  }
}
