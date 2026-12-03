export interface SecretStore {
  get(id: string): string | null
  set(id: string, value: string): void
  delete(id: string): void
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
}
