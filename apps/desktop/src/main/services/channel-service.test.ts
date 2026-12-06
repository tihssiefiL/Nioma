import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemorySecretStore } from '../storage/secret-store'
import { ChannelService } from './channel-service'

let tempDir: string | null = null

function createService(fetchImpl?: typeof fetch): {
  service: ChannelService
  path: string
  secrets: MemorySecretStore
} {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-channels-'))
  const path = join(tempDir, 'channels.json')
  const secrets = new MemorySecretStore()
  const service = new ChannelService(secrets, path, fetchImpl ?? fetch)
  return { service, path, secrets }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('ChannelService', () => {
  it('saves a channel without writing the plaintext key', () => {
    const { service, path } = createService()

    const channel = service.save({
      provider: 'deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1/',
      models: ['deepseek-flash'],
      apiKey: 'sk-test-123',
    })

    expect(channel.hasApiKey).toBe(true)
    expect(channel.baseUrl).toBe('https://api.deepseek.com/v1')
    expect(readFileSync(path, 'utf8')).not.toContain('sk-test-123')
    expect(service.getTarget(channel.id)?.apiKey).toBe('sk-test-123')
  })

  it('keeps the previous key when the update leaves it empty', () => {
    const { service } = createService()

    const channel = service.save({
      provider: 'deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-flash'],
      apiKey: 'sk-old',
    })

    service.save({
      id: channel.id,
      provider: 'deepseek',
      label: 'DeepSeek 主力',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-v4-pro'],
    })

    expect(service.list()[0]?.label).toBe('DeepSeek 主力')
    expect(service.getTarget(channel.id)?.apiKey).toBe('sk-old')
  })

  it('deletes the channel and its secret', () => {
    const { service } = createService()

    const channel = service.save({
      provider: 'ollama',
      label: 'Local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      models: ['local-model'],
      apiKey: 'local-key',
    })

    service.remove(channel.id)

    expect(service.list()).toHaveLength(0)
    expect(service.getTarget(channel.id)).toBeNull()
  })

  it('rejects invalid input', () => {
    const { service } = createService()

    expect(() =>
      service.save({
        provider: 'deepseek',
        label: '',
        baseUrl: 'https://api.deepseek.com/v1',
        models: ['deepseek-flash'],
      }),
    ).toThrow('显示名称')

    expect(() =>
      service.save({
        provider: 'deepseek',
        label: 'DeepSeek',
        baseUrl: 'not-a-url',
        models: ['deepseek-flash'],
      }),
    ).toThrow('Base URL')
  })

  it('migrates channels saved before the vendor split', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-channels-'))
    const path = join(tempDir, 'channels.json')
    writeFileSync(
      path,
      JSON.stringify([
        {
          id: 'legacy-custom',
          provider: 'custom',
          label: '旧自定义端点',
          baseUrl: 'https://example.test/v1',
          modelId: 'legacy-model',
          createdAt: 1,
          updatedAt: 2,
        },
        {
          id: 'legacy-unknown',
          provider: 'some-gone-vendor',
          label: '已下线的供应商',
          baseUrl: 'https://example.test/v1',
          modelId: 'model-x',
          createdAt: 3,
          updatedAt: 4,
        },
      ]),
      'utf8',
    )

    const service = new ChannelService(new MemorySecretStore(), path)
    expect(service.list().map((channel) => channel.provider)).toEqual([
      'openai-compatible',
      'openai-compatible',
    ])
    // The single-model field becomes the first entry of the model list.
    expect(service.list()[0]?.models).toEqual(['legacy-model'])
    expect(service.list()[1]?.models).toEqual(['model-x'])
    // The endpoint itself must survive the migration.
    expect(service.list()[0]?.baseUrl).toBe('https://example.test/v1')
  })

  it('explains why a gateway channel cannot be probed in isolation', async () => {
    const { service } = createService()
    const channel = service.save({
      provider: 'opencode-go',
      label: 'OpenCode Go',
      baseUrl: 'https://opencode.ai/inference/go',
      models: ['kimi-k2.7-code'],
      apiKey: 'sk-oc',
    })

    const result = await service.test(channel.id)
    expect(result.ok).toBe(false)
    expect(result.message).toContain('按模型路由')
    // No network call was attempted for the gateway.
    expect(result.latencyMs).toBeUndefined()
  })

  it('lets a keyless vendor (ollama) save without a key and drops a stale one', () => {
    const { service } = createService()

    const channel = service.save({
      provider: 'ollama',
      label: 'Ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      models: ['qwen2.5:7b'],
    })
    expect(channel.hasApiKey).toBe(false)
    expect(service.getTarget(channel.id)?.apiKey).toBeNull()

    // Saving a key once, then clearing it for a keyless vendor, must not leave
    // the old secret behind.
    service.save({
      id: channel.id,
      provider: 'ollama',
      label: 'Ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      models: ['qwen2.5:7b'],
      apiKey: 'sk-stale',
    })
    expect(service.getTarget(channel.id)?.apiKey).toBe('sk-stale')

    service.save({
      id: channel.id,
      provider: 'ollama',
      label: 'Ollama',
      baseUrl: 'http://127.0.0.1:11434/v1',
      models: ['qwen2.5:7b'],
      apiKey: '',
    })
    expect(service.getTarget(channel.id)?.apiKey).toBeNull()
    expect(service.list()[0]?.hasApiKey).toBe(false)
  })
})

describe('channel models', () => {
  it('keeps several models per channel, trimmed and deduplicated', () => {
    const { service } = createService()
    const channel = service.save({
      provider: 'deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['  deepseek-flash  ', 'deepseek-v4-pro', 'deepseek-flash', ''],
      apiKey: 'sk-test',
    })

    expect(channel.models).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect(service.getTarget(channel.id)?.models).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
  })

  it('requires at least one model', () => {
    const { service } = createService()
    expect(() =>
      service.save({
        provider: 'deepseek',
        label: 'DeepSeek',
        baseUrl: 'https://api.deepseek.com/v1',
        models: [],
      }),
    ).toThrow('至少添加一个模型')
  })

  it('lists models from the endpoint with the saved key', async () => {
    const calls: Array<{ url: string; auth?: string }> = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: (init?.headers as Record<string, string>)?.Authorization })
      return jsonResponse({ data: [{ id: 'z-model' }, { id: 'a-model' }, { id: 'a-model' }] })
    }) as unknown as typeof fetch

    const { service, secrets } = createService(fetchImpl)
    const channel = service.save({
      provider: 'deepseek',
      label: 'DeepSeek',
      baseUrl: 'https://api.deepseek.com/v1',
      models: ['deepseek-flash'],
      apiKey: 'sk-saved',
    })
    expect(secrets.get(channel.id)).toBe('sk-saved')

    const result = await service.fetchModels({
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      channelId: channel.id,
    })

    expect(result.source).toBe('api')
    expect(result.models).toEqual(['a-model', 'z-model'])
    expect(calls[0]?.url).toBe('https://api.deepseek.com/v1/models')
    expect(calls[0]?.auth).toBe('Bearer sk-saved')
  })

  it('uses the Anthropic listing route and header for anthropic vendors', async () => {
    const calls: Array<{ url: string; key?: string }> = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      calls.push({ url, key: (init?.headers as Record<string, string>)?.['x-api-key'] })
      return jsonResponse({ data: [{ id: 'claude-x' }] })
    }) as unknown as typeof fetch

    const { service } = createService(fetchImpl)
    const result = await service.fetchModels({
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant',
    })

    expect(calls[0]?.url).toBe('https://api.anthropic.com/v1/models')
    expect(calls[0]?.key).toBe('sk-ant')
    expect(result.models).toEqual(['claude-x'])
  })

  it('falls back to built-in suggestions when the endpoint refuses', async () => {
    const fetchImpl = (async () => jsonResponse({ error: 'nope' }, 401)) as unknown as typeof fetch
    const { service } = createService(fetchImpl)

    const result = await service.fetchModels({
      provider: 'opencode-go',
      baseUrl: 'https://opencode.ai/inference/go',
      apiKey: 'sk-oc',
    })

    // Gateways never call the endpoint at all.
    expect(result.source).toBe('preset')
    expect(result.models.length).toBeGreaterThan(0)
    expect(result.message).toContain('内置')

    const deepseekFailure = await service.fetchModels({
      provider: 'deepseek',
      baseUrl: 'https://api.deepseek.com/v1',
      apiKey: 'sk-bad',
    })
    expect(deepseekFailure.source).toBe('preset')
    expect(deepseekFailure.message).toContain('无法从接口获取模型')
  })

  it('reports an actionable error when there is nothing to fall back to', async () => {
    const fetchImpl = (async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const { service } = createService(fetchImpl)

    await expect(
      service.fetchModels({
        provider: 'openai-compatible',
        baseUrl: 'https://example.test/v1',
        apiKey: 'sk-x',
      }),
    ).rejects.toThrow(/手动填写模型 ID/)
  })
})
