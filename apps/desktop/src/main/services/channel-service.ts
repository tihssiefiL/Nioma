import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import type {
  ChannelInput,
  ChannelModelsRequest,
  ChannelModelsResult,
  ChannelPublic,
  ChannelTestResult,
  ProviderType,
} from '@nioma/protocol'
import {
  CHANNEL_VENDORS,
  isProviderType,
  providerApi,
  providerRequiresKey,
} from '@nioma/protocol'
import { getChannelsPath } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'
import type { SecretStore } from '../storage/secret-store'


interface ChannelRecord {
  id: string
  provider: ProviderType
  label: string
  baseUrl: string
  /** At least one model id; the first is the default for new sessions. */
  models: string[]
  createdAt: number
  updatedAt: number
}

/**
 * Accept the common /models shapes: OpenAI/Anthropic `{ data: [{ id }] }`,
 * `{ models: [...] }`, or a bare array. Ids are sorted and deduplicated.
 */
function extractModelIds(payload: unknown): string[] {
  const rows = Array.isArray(payload)
    ? payload
    : payload && typeof payload === 'object'
      ? ((payload as Record<string, unknown>).data ?? (payload as Record<string, unknown>).models)
      : undefined
  if (!Array.isArray(rows)) return []

  const seen = new Set<string>()
  for (const row of rows) {
    const id =
      typeof row === 'string'
        ? row
        : row && typeof row === 'object' && typeof (row as { id?: unknown }).id === 'string'
          ? (row as { id: string }).id
          : undefined
    if (id && id.trim()) seen.add(id.trim())
  }
  return [...seen].sort((a, b) => a.localeCompare(b))
}

export interface ChannelTarget {
  provider: ProviderType
  baseUrl: string
  models: string[]
  apiKey: string | null
}

/** Trim, drop blanks and duplicates, keep the author's order. */
function normalizeModels(models: unknown): string[] {
  if (!Array.isArray(models)) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const item of models) {
    if (typeof item !== 'string') continue
    const id = item.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    result.push(id)
  }
  return result
}

export class ChannelService {
  private records: ChannelRecord[]

  constructor(
    private readonly secrets: SecretStore,
    private readonly storePath: string = getChannelsPath(),
    /** Injected so tests can answer /models without touching the network. */
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.records = this.load()
  }

  list(): ChannelPublic[] {
    return this.records.map((record) => this.toPublic(record))
  }

  save(input: ChannelInput): ChannelPublic {
    const provider = input.provider
    if (!isProviderType(provider)) throw new Error('不支持的 Provider')

    const label = input.label.trim()
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    const models = normalizeModels(input.models)

    if (!label) throw new Error('请填写显示名称')
    if (models.length === 0) throw new Error('请至少添加一个模型')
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
      models,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    const apiKey = input.apiKey?.trim()
    if (apiKey) this.secrets.set(record.id, apiKey)
    else if (!providerRequiresKey(provider)) this.secrets.delete(record.id)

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
      models: [...record.models],
      apiKey: this.secrets.get(id),
    }
  }

  /**
   * Ask the endpoint which models it serves. Vendors that do not expose a
   * usable /models route (gateways, some proxies) fall back to the built-in
   * suggestions instead of failing the whole form.
   */
  async fetchModels(input: ChannelModelsRequest): Promise<ChannelModelsResult> {
    const provider = isProviderType(input.provider) ? input.provider : 'openai-compatible'
    const vendor = CHANNEL_VENDORS[provider]
    const baseUrl = input.baseUrl.trim().replace(/\/+$/, '')
    const presets = vendor.modelSuggestions ?? []

    if (!baseUrl) throw new Error('请先填写 Base URL')
    if (!vendor.gateway && presets.length === 0 && !input.apiKey && !input.channelId) {
      throw new Error('请先填写 API Key，或保存渠道后再获取模型')
    }

    if (vendor.gateway) {
      // The gateway routes per model and offers no single model index.
      return {
        models: [...presets],
        source: 'preset',
        message: '网关模型来自内置列表；可在 OpenCode Go 控制台核对可用项。',
      }
    }

    const apiKey = input.apiKey?.trim() || (input.channelId ? this.secrets.get(input.channelId) : null)
    const anthropic = providerApi(provider) === 'anthropic-messages'
    const url = anthropic ? `${baseUrl}/v1/models` : `${baseUrl}/models`
    const headers: Record<string, string> = anthropic
      ? {
          ...(apiKey ? { 'x-api-key': apiKey } : {}),
          'anthropic-version': '2023-06-01',
        }
      : { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) }

    try {
      const response = await this.fetchImpl(url, { headers, signal: AbortSignal.timeout(15_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const models = extractModelIds(await response.json())
      if (models.length === 0) throw new Error('接口没有返回模型')
      return { models, source: 'api' }
    } catch (error) {
      const detail = error instanceof Error ? error.message : '请求失败'
      if (presets.length > 0) {
        return {
          models: [...presets],
          source: 'preset',
          message: `无法从接口获取模型（${detail}），已列出内置建议。`,
        }
      }
      throw new Error(`无法从接口获取模型（${detail}），请手动填写模型 ID`)
    }
  }

  async test(id: string): Promise<ChannelTestResult> {
    const target = this.getTarget(id)
    if (!target) return { ok: false, message: '渠道不存在' }
    if (!target.apiKey && providerRequiresKey(target.provider)) {
      return { ok: false, message: '尚未配置 API Key' }
    }

    if (CHANNEL_VENDORS[target.provider]?.gateway) {
      // The gateway serves each model on its own endpoint; a single probe
      // would test an address that model traffic never uses.
      return { ok: false, message: 'OpenCode Go 由网关按模型路由，请发送一条消息验证' }
    }

    const startedAt = Date.now()
    // Anthropic speaks x-api-key and mounts under /v1; everything else in
    // Nioma is an OpenAI-compatible Bearer endpoint.
    const anthropic = providerApi(target.provider) === 'anthropic-messages'
    const url = anthropic ? `${target.baseUrl}/v1/models` : `${target.baseUrl}/models`

    const headers: Record<string, string> = anthropic
      ? {
          ...(target.apiKey ? { 'x-api-key': target.apiKey } : {}),
          'anthropic-version': '2023-06-01',
        }
      : { ...(target.apiKey ? { Authorization: `Bearer ${target.apiKey}` } : {}) }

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
      models: [...record.models],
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

      const records: ChannelRecord[] = []
      for (const item of parsed) {
        if (typeof item !== 'object' || item === null) continue
        const record = item as Record<string, unknown>
        if (
          typeof record.id !== 'string' ||
          typeof record.label !== 'string' ||
          typeof record.baseUrl !== 'string' ||
          typeof record.createdAt !== 'number' ||
          typeof record.updatedAt !== 'number'
        ) {
          continue
        }
        // Channels used to hold one `modelId`; wrap it into the model list so
        // existing setups keep working without a re-save.
        const models = normalizeModels(record.models)
        if (models.length === 0 && typeof record.modelId === 'string') {
          models.push(...normalizeModels([record.modelId]))
        }
        if (models.length === 0) continue
        // Channels saved before the vendor split stored 'custom'; they all
        // spoke OpenAI chat completions, which is exactly the compatible
        // vendor. Unknown values fall back the same way instead of vanishing.
        const provider: ProviderType = isProviderType(record.provider)
          ? record.provider
          : 'openai-compatible'
        records.push({
          id: record.id,
          provider,
          label: record.label,
          baseUrl: record.baseUrl,
          models,
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
        })
      }
      return records
    } catch {
      return []
    }
  }

  private flush(): void {
    writeJsonFileAtomic(this.storePath, this.records)
  }
}
