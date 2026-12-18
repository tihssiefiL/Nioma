export interface SecretStore {
  get(id: string): string | null
  set(id: string, value: string): void
  delete(id: string): void
  /** 删除所有以 prefix 开头的条目（例如插件卸载时清理 `plugin.<id>.` 前缀）。 */
  deleteByPrefix(prefix: string): void
}

export class MemorySecretStore implements SecretStore {
  private readonly values = new Map<string, string>()

  get(id: string): string | null {
    return this.values.get(id) ?? null
  }

  set(id: string, value: string): void {
    this.values.set(id, value)
  }

  delete(id: string): void {
    this.values.delete(id)
  }

  deleteByPrefix(prefix: string): void {
    for (const key of [...this.values.keys()]) {
      if (key.startsWith(prefix)) this.values.delete(key)
    }
  }
}
