import { randomBytes } from 'node:crypto'
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import {
  decryptRecord,
  encryptRecord,
  validateEnvelopeShape,
  type EncryptedEnvelope,
  type EnvelopeContext,
} from './envelope.ts'
import type { DataKey, FileKeyProvider } from './key-provider.ts'

/**
 * 隔离的加密文件存储原型（M9 第一阶段，不接入生产默认路径）。
 *
 * - 目录内每个受保护文件都保存为 AES-256-GCM 信封（JSON），文件权限 0600、
 *   目录 0700；写入使用临时文件 + rename 原子替换。
 * - JSON 文档整份加密；JSONL 记录逐条独立加密（一行一个信封），每条绑定额外
 *   认证数据中的记录序号，因此支持只解密单条、并能检出记录被交换/篡改。
 * - 内容不进入文件名、日志或错误信息。
 */

const JSONL_HEADER = { format: 'nioma-encrypted-jsonl', v: 1 } as const

export interface JsonlWriter {
  append(record: unknown): void
  count(): number
}

export interface EncryptedStoreOptions {
  /** 该实例加密数据根目录（与明文目录分离，例如 dataDir/encrypted）。 */
  dir: string
  provider: FileKeyProvider
  purpose?: string
}

export class EncryptedStore {
  readonly dir: string
  readonly purpose: string
  private readonly provider: FileKeyProvider

  constructor(options: EncryptedStoreOptions) {
    this.dir = resolve(options.dir)
    this.provider = options.provider
    this.purpose = options.purpose ?? 'storage'
  }

  private toPath(relativePath: string): string {
    const target = resolve(this.dir, relativePath)
    const rel = relative(this.dir, target)
    if (rel.startsWith('..') || rel === '' || rel.startsWith('/')) {
      throw new Error('路径超出加密存储目录')
    }
    return target
  }

  private context(relativePath: string): EnvelopeContext {
    return {
      purpose: this.purpose,
      instanceId: this.provider.instanceId,
      recordId: `file:${relativePath}`,
    }
  }

  private key(): DataKey {
    return this.provider.getOrCreateKey(this.purpose, { create: false })
  }

  private writeEnvelope(relativePath: string, envelope: EncryptedEnvelope): void {
    const target = this.toPath(relativePath)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, `${JSON.stringify(envelope)}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, target)
  }

  writeJson(relativePath: string, value: unknown): void {
    const key = this.key()
    const plaintext = JSON.stringify(value)
    this.writeEnvelope(relativePath, encryptRecord(key, plaintext, this.context(relativePath)))
  }

  readJsonOrNull<T>(relativePath: string): T | null {
    const target = this.toPath(relativePath)
    if (!existsSync(target)) return null
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown
    const buffer = decryptRecord(parsed, (kid) => this.provider.getKeyById(kid), this.context(relativePath))
    return JSON.parse(buffer.toString('utf8')) as T
  }

  readJson<T>(relativePath: string): T {
    const value = this.readJsonOrNull<T>(relativePath)
    if (value === null) throw new Error(`加密文件不存在：${relativePath}`)
    return value
  }

  writeFile(relativePath: string, data: Buffer): void {
    const key = this.key()
    this.writeEnvelope(relativePath, encryptRecord(key, data, this.context(relativePath)))
  }

  readFileOrNull(relativePath: string): Buffer | null {
    const target = this.toPath(relativePath)
    if (!existsSync(target)) return null
    const parsed = JSON.parse(readFileSync(target, 'utf8')) as unknown
    return decryptRecord(parsed, (kid) => this.provider.getKeyById(kid), this.context(relativePath))
  }

  writeJsonl(relativePath: string, records: unknown[]): void {
    const key = this.key()
    const lines = [JSON.stringify(JSONL_HEADER)]
    records.forEach((record, index) => {
      const envelope = encryptRecord(key, JSON.stringify(record), this.jsonlContext(relativePath, index))
      lines.push(JSON.stringify(envelope))
    })
    const target = this.toPath(relativePath)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    const tmp = `${target}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, `${lines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, target)
  }

  private jsonlContext(relativePath: string, index: number): EnvelopeContext {
    return {
      purpose: this.purpose,
      instanceId: this.provider.instanceId,
      recordId: `jsonl:${relativePath}#${index}`,
    }
  }

  private readJsonlEnvelopes(relativePath: string): EncryptedEnvelope[] {
    const target = this.toPath(relativePath)
    if (!existsSync(target)) return []
    const text = readFileSync(target, 'utf8')
    const lines = text.split('\n').filter((line) => line.trim() !== '')
    if (lines.length === 0) return []
    const header = JSON.parse(lines[0]!) as { format?: unknown; v?: unknown }
    if (header.format !== JSONL_HEADER.format || header.v !== JSONL_HEADER.v) {
      throw new Error('加密 JSONL 文件头格式不支持')
    }
    return lines.slice(1).map((line) => validateEnvelopeShape(JSON.parse(line) as unknown))
  }

  readJsonl<T>(relativePath: string): T[] {
    const envelopes = this.readJsonlEnvelopes(relativePath)
    return envelopes.map((envelope, index) => {
      const buffer = decryptRecord(
        envelope,
        (kid) => this.provider.getKeyById(kid),
        this.jsonlContext(relativePath, index),
      )
      return JSON.parse(buffer.toString('utf8')) as T
    })
  }

  readJsonlRecord<T>(relativePath: string, index: number): T | null {
    const envelopes = this.readJsonlEnvelopes(relativePath)
    const envelope = envelopes[index]
    if (!envelope) return null
    const buffer = decryptRecord(
      envelope,
      (kid) => this.provider.getKeyById(kid),
      this.jsonlContext(relativePath, index),
    )
    return JSON.parse(buffer.toString('utf8')) as T
  }

  /**
   * 追加式 JSONL 写入器原型：打开时统计已有行数确定序号，之后每次 append
   * 只追加一行密文（O(1) 写入）。序号进入 AAD，因此记录被调换/删除可检出。
   */
  createJsonlWriter(relativePath: string): JsonlWriter {
    const target = this.toPath(relativePath)
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    if (!existsSync(target)) {
      writeFileSync(target, `${JSON.stringify(JSONL_HEADER)}\n`, { encoding: 'utf8', mode: 0o600 })
      chmodSync(target, 0o600)
    }
    const existing = readFileSync(target, 'utf8').split('\n').filter((line) => line.trim() !== '')
    const nextIndex = Math.max(0, existing.length - 1)
    const key = this.key()
    let index = nextIndex
    return {
      append: (record: unknown): void => {
        const envelope = encryptRecord(
          key,
          JSON.stringify(record),
          this.jsonlContext(relativePath, index),
        )
        appendFileSync(target, `${JSON.stringify(envelope)}\n`, { encoding: 'utf8', mode: 0o600 })
        index += 1
      },
      count: () => index,
    }
  }

  /** 加密存储目录内所有受保护文件的相对路径与体积（诊断用，不含内容）。 */
  listFiles(): Array<{ path: string; bytes: number }> {
    if (!existsSync(this.dir)) return []
    const result: Array<{ path: string; bytes: number }> = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.isFile()) {
          result.push({ path: relative(this.dir, full), bytes: statSync(full).size })
        }
      }
    }
    walk(this.dir)
    return result.sort((a, b) => a.path.localeCompare(b.path))
  }
}
