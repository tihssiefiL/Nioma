import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from './safe-file'
import type { SecretStore } from './secret-store'

const VERSION = 'v1'
const KEY_BYTES = 32

export class FileSecretStore implements SecretStore {
  private readonly key: Buffer
  private values: Record<string, string>

  constructor(private readonly dir: string = getConfigDir()) {
    this.key = this.loadOrCreateKey()
    this.values = this.load()
  }

  get(id: string): string | null {
    const payload = this.values[id]
    if (!payload) return null

    try {
      return this.decrypt(payload)
    } catch (error) {
      console.warn(
        '[SecretStore] decrypt failed:',
        error instanceof Error ? error.message : String(error),
      )
      return null
    }
  }

  set(id: string, value: string): void {
    this.values[id] = this.encrypt(value)
    this.flush()
  }

  delete(id: string): void {
    delete this.values[id]
    this.flush()
  }

  deleteByPrefix(prefix: string): void {
    let changed = false
    for (const key of Object.keys(this.values)) {
      if (key.startsWith(prefix)) {
        delete this.values[key]
        changed = true
      }
    }
    if (changed) this.flush()
  }

  private loadOrCreateKey(): Buffer {
    const path = join(this.dir, 'master.key')

    if (existsSync(path)) {
      const key = readFileSync(path)
      if (key.length !== KEY_BYTES) throw new Error('master.key 长度不正确')
      return key
    }

    // 首次启动时配置目录还不存在，必须先建目录再写 key。
    mkdirSync(this.dir, { recursive: true })
    const key = randomBytes(KEY_BYTES)
    try {
      writeFileSync(path, key, { mode: 0o600, flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      return readFileSync(path)
    }
    return key
  }

  private encrypt(plain: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()

    return [
      VERSION,
      iv.toString('base64'),
      tag.toString('base64'),
      encrypted.toString('base64'),
    ].join('.')
  }

  private decrypt(payload: string): string {
    const [version, iv, tag, data] = payload.split('.')
    if (version !== VERSION || !iv || !tag || !data) {
      throw new Error('unknown secret format')
    }

    const decipher = createDecipheriv('aes-256-gcm', this.key, Buffer.from(iv, 'base64'))
    decipher.setAuthTag(Buffer.from(tag, 'base64'))

    return Buffer.concat([
      decipher.update(Buffer.from(data, 'base64')),
      decipher.final(),
    ]).toString('utf8')
  }

  private load(): Record<string, string> {
    const path = join(this.dir, 'secrets.json')
    if (!existsSync(path)) return {}

    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return {}

      const values: Record<string, string> = {}
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') values[key] = value
      }
      return values
    } catch {
      return {}
    }
  }

  private flush(): void {
    writeJsonFileAtomic(join(this.dir, 'secrets.json'), this.values)
  }
}
