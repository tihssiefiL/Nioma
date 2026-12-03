import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type {
  ChannelInput,
  ChannelPublic,
  ChannelTestResult,
  ProviderType,
} from '@nioma/protocol'
import { getChannelsPath } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'
import type { SecretStore } from '../storage/secret-store'

const PROVIDERS: readonly ProviderType[] = ['deepseek', 'openai', 'anthropic', 'custom']

interface ChannelRecord {
  id: string
  provider: ProviderType
  label: string
  baseUrl: string
  modelId: string
  createdAt: number
  updatedAt: number
}

export interface ChannelTarget {
  provider: ProviderType
  baseUrl: string
  modelId: string
  apiKey: string | null
}

export class ChannelService {
  private records: ChannelRecord[]

  constructor(
    private readonly secrets: SecretStore,
    private readonly storePath: string = getChannelsPath(),
  ) {
    this.records = this.load()
  }

  list(): ChannelPublic[] {
    return this.records.map((record) => this.toPublic(record))
  }

  save(input: ChannelInput): ChannelPublic {
    const provider = input.provider
    if (!PROVIDERS.includes(provider)) throw new Error('不支持的 Provider')

    const label = input.label.trim()
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    const modelId = input.modelId.trim()

    if (!label) throw new Error('请填写显示名称')
    if (!modelId) throw new Error('请填写模型 ID')
    if (!baseUrl) throw new Error('请填写 Base URL')

    let parsed: URL
    try {
      parsed = new URL(baseUrl)
    } catch {
      throw new Error('Base URL 格式不正确')
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('Base URL 必须是 http(s) 地址')
    }

    const now = Date.now()
    const existing = input.id ? this.records.find((record) => record.id === input.id) : undefined
    if (input.id && !existing) throw new Error('渠道不存在')

    const record: ChannelRecord = {
      id: existing?.id ?? randomUUID(),
      provider,
      label,
      baseUrl,
      modelId,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    const apiKey = input.apiKey?.trim()
    if (apiKey) this.secrets.set(record.id, apiKey)

    if (existing) {
      this.records = this.records.map((item) => (item.id === record.id ? record : item))
    } else {
      this.records = [...this.records, record]
    }

    this.flush()
    return this.toPublic(record)
  }

  remove(id: string): void {
    const next = this.records.filter((record) => record.id !== id)
    if (next.length === this.records.length) return

    this.records = next
    this.secrets.delete(id)
    this.flush()
  }

  getTarget(id: string): ChannelTarget | null {
    const record = this.records.find((item) => item.id === id)
    if (!record) return null

    return {
      provider: record.provider,
      baseUrl: record.baseUrl,
      modelId: record.modelId,
      apiKey: this.secrets.get(id),
    }
  }

  async test(id: string): Promise<ChannelTestResult> {
    const target = this.getTarget(id)
    if (!target) return { ok: false, message: '渠道不存在' }
    if (!target.apiKey) return { ok: false, message: '尚未配置 API Key' }

    const startedAt = Date.now()
    const url =
      target.provider === 'anthropic'
        ? `${target.baseUrl}/v1/models`
        : `${target.baseUrl}/models`

    const headers: Record<string, string> =
      target.provider === 'anthropic'
        ? { 'x-api-key': target.apiKey, 'anthropic-version': '2023-06-01' }
        : { Authorization: `Bearer ${target.apiKey}` }

    try {
      const response = await fetch(url, {
        headers,
        signal: AbortSignal.timeout(10_000),
      })

      return {
        ok: response.ok,
        message: response.ok ? '连接成功' : `HTTP ${response.status}`,
        latencyMs: Date.now() - startedAt,
      }
    } catch (error) {
      return {
        ok: false,
        message: error instanceof Error ? error.message : '连接失败',
        latencyMs: Date.now() - startedAt,
      }
    }
  }

  private toPublic(record: ChannelRecord): ChannelPublic {
    return {
      id: record.id,
      provider: record.provider,
      label: record.label,
      baseUrl: record.baseUrl,
      modelId: record.modelId,
      hasApiKey: this.secrets.get(record.id) !== null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    }
  }

  private load(): ChannelRecord[] {
    if (!existsSync(this.storePath)) return []

    try {
      const parsed: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      if (!Array.isArray(parsed)) return []

      return parsed.filter((item): item is ChannelRecord => {
        if (typeof item !== 'object' || item === null) return false
        const record = item as Record<string, unknown>
        return (
          typeof record.id === 'string' &&
          typeof record.provider === 'string' &&
          PROVIDERS.includes(record.provider as ProviderType) &&
          typeof record.label === 'string' &&
          typeof record.baseUrl === 'string' &&
          typeof record.modelId === 'string' &&
          typeof record.createdAt === 'number' &&
          typeof record.updatedAt === 'number'
        )
      })
    } catch {
      return []
    }
  }

  private flush(): void {
    writeJsonFileAtomic(this.storePath, this.records)
  }
}
