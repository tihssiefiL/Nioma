import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { KeyError, type DataKey } from './key-provider.ts'

/**
 * 版本化加密信封（M9 第一阶段隔离原型）。
 *
 * 算法使用 Node 标准库的 AES-256-GCM（认证加密），不自行设计任何密码学算法。
 * 每个密文都绑定额外认证数据（AAD）：格式版本、用途、安装实例、记录标识，
 * 因此把密文搬到另一个用途、另一条记录或另一个安装实例都会解密失败。
 */

export const ENVELOPE_FORMAT_VERSION = 1
export const ENVELOPE_ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const TAG_BYTES = 16

export type EnvelopeErrorCode =
  | 'ENVELOPE_FORMAT_UNSUPPORTED'
  | 'ENVELOPE_INTEGRITY_FAILED'
  | 'ENVELOPE_CONTEXT_MISMATCH'

export class EnvelopeError extends Error {
  readonly code: EnvelopeErrorCode
  constructor(code: EnvelopeErrorCode, message: string) {
    super(message)
    this.name = 'EnvelopeError'
    this.code = code
  }
}

export interface EnvelopeContext {
  /** 密钥用途（例如 storage / backup / execution-record）。 */
  purpose: string
  /** 安装实例标识：绑定到实例，跨实例搬运密文会失败。 */
  instanceId: string
  /** 记录标识（文件相对路径 / 记录序号），防止密文在记录之间调换。 */
  recordId: string
}

export interface EncryptedEnvelope {
  v: number
  alg: string
  /** 数据密钥标识：允许密钥轮换后仍能按 kid 找到对应旧密钥。 */
  kid: string
  kv: number
  iv: string
  tag: string
  ct: string
}

export function aadFor(context: EnvelopeContext): Buffer {
  return Buffer.from(
    `nioma-envelope|v${ENVELOPE_FORMAT_VERSION}|${context.purpose}|${context.instanceId}|${context.recordId}`,
    'utf8',
  )
}

export function encryptRecord(
  key: DataKey,
  plaintext: Buffer | string,
  context: EnvelopeContext,
): EncryptedEnvelope {
  if (key.purpose !== context.purpose) {
    throw new EnvelopeError('ENVELOPE_CONTEXT_MISMATCH', '密钥用途与加密上下文不一致')
  }
  const data = typeof plaintext === 'string' ? Buffer.from(plaintext, 'utf8') : plaintext
  const iv = randomBytes(IV_BYTES)
  const cipher = createCipheriv(ENVELOPE_ALGORITHM, key.key, iv)
  cipher.setAAD(aadFor(context))
  const ct = Buffer.concat([cipher.update(data), cipher.final()])
  const tag = cipher.getAuthTag()
  return {
    v: ENVELOPE_FORMAT_VERSION,
    alg: ENVELOPE_ALGORITHM,
    kid: key.kid,
    kv: key.keyVersion,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  }
}

/** 结构校验：不接触密钥，先拒绝不支持/损坏的格式。 */
export function validateEnvelopeShape(value: unknown): EncryptedEnvelope {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new EnvelopeError('ENVELOPE_INTEGRITY_FAILED', '加密信封结构无效')
  }
  const envelope = value as Partial<EncryptedEnvelope>
  if (envelope.v !== ENVELOPE_FORMAT_VERSION) {
    throw new EnvelopeError(
      'ENVELOPE_FORMAT_UNSUPPORTED',
      `不支持的加密数据格式版本：${String(envelope.v)}`,
    )
  }
  if (envelope.alg !== ENVELOPE_ALGORITHM) {
    throw new EnvelopeError(
      'ENVELOPE_FORMAT_UNSUPPORTED',
      `不支持的加密算法标识：${String(envelope.alg)}`,
    )
  }
  if (
    typeof envelope.kid !== 'string' ||
    envelope.kid.length === 0 ||
    typeof envelope.kv !== 'number' ||
    typeof envelope.iv !== 'string' ||
    typeof envelope.tag !== 'string' ||
    typeof envelope.ct !== 'string'
  ) {
    throw new EnvelopeError('ENVELOPE_INTEGRITY_FAILED', '加密信封字段缺失或类型无效')
  }
  return envelope as EncryptedEnvelope
}

export function decryptRecord(
  value: unknown,
  resolveKey: (kid: string) => DataKey,
  context: EnvelopeContext,
): Buffer {
  const envelope = validateEnvelopeShape(value)
  // 密钥缺失时不新建：直接抛 KEY_MISSING，保留原密文。
  const key = resolveKey(envelope.kid)
  if (key.purpose !== context.purpose) {
    throw new EnvelopeError('ENVELOPE_CONTEXT_MISMATCH', '密钥用途与解密上下文不一致')
  }
  const iv = Buffer.from(envelope.iv, 'base64')
  const tag = Buffer.from(envelope.tag, 'base64')
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new EnvelopeError('ENVELOPE_INTEGRITY_FAILED', '加密信封参数长度无效')
  }
  try {
    const decipher = createDecipheriv(ENVELOPE_ALGORITHM, key.key, iv)
    decipher.setAAD(aadFor(context))
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(Buffer.from(envelope.ct, 'base64')), decipher.final()])
  } catch (error) {
    if (error instanceof KeyError) throw error
    throw new EnvelopeError(
      'ENVELOPE_INTEGRITY_FAILED',
      '数据完整性校验失败（密钥错误、内容被修改或上下文不匹配）',
    )
  }
}

/** 把错误映射到稳定错误码文案（不泄露密钥材料）。 */
export function describePrototypeError(error: unknown): string {
  if (error instanceof KeyError) return `${error.code}: ${error.message}`
  if (error instanceof EnvelopeError) return `${error.code}: ${error.message}`
  return error instanceof Error ? error.message : String(error)
}
