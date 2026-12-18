import { existsSync, readFileSync } from 'node:fs'
import { safeStorage } from 'electron'
import { getSecretsPath } from '../config-paths'
import { writeJsonFileAtomic } from './safe-file'
import type { SecretStore } from './secret-store'

type SecretMap = Record<string, string>

export class SafeStorageSecretStore implements SecretStore {
  private readonly values: SecretMap

  constructor() {
    this.values = this.load()
  }

  get(id: string): string | null {
    const cipher = this.values[id]
    if (!cipher) return null

    try {
      return safeStorage.decryptString(Buffer.from(cipher, 'base64'))
    } catch (error) {
      console.warn(
        '[SecretStore] decrypt failed:',
        error instanceof Error ? error.message : String(error),
      )
      return null
    }
  }

  set(id: string, value: string): void {
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error('系统密钥存储不可用，无法保存 API Key')
    }

    this.values[id] = safeStorage.encryptString(value).toString('base64')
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

  private load(): SecretMap {
    const path = getSecretsPath()
    if (!existsSync(path)) return {}

    try {
      const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (typeof parsed !== 'object' || parsed === null) return {}

      const values: SecretMap = {}
      for (const [key, value] of Object.entries(parsed)) {
        if (typeof value === 'string') values[key] = value
      }
      return values
    } catch {
      return {}
    }
  }

  private flush(): void {
    writeJsonFileAtomic(getSecretsPath(), this.values)
  }
}
