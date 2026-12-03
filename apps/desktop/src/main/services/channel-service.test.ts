import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { MemorySecretStore } from '../storage/secret-store'
import { ChannelService } from './channel-service'

let tempDir: string | null = null

function createService(): { service: ChannelService; path: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-channels-'))
  const path = join(tempDir, 'channels.json')
  const service = new ChannelService(new MemorySecretStore(), path)
  return { service, path }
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
      modelId: 'deepseek-chat',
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
      modelId: 'deepseek-chat',
      apiKey: 'sk-old',
    })

    service.save({
      id: channel.id,
      provider: 'deepseek',
      label: 'DeepSeek 主力',
      baseUrl: 'https://api.deepseek.com/v1',
      modelId: 'deepseek-reasoner',
    })

    expect(service.list()[0]?.label).toBe('DeepSeek 主力')
    expect(service.getTarget(channel.id)?.apiKey).toBe('sk-old')
  })

  it('deletes the channel and its secret', () => {
    const { service } = createService()

    const channel = service.save({
      provider: 'custom',
      label: 'Local',
      baseUrl: 'http://127.0.0.1:11434/v1',
      modelId: 'local-model',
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
        modelId: 'deepseek-chat',
      }),
    ).toThrow('显示名称')

    expect(() =>
      service.save({
        provider: 'deepseek',
        label: 'DeepSeek',
        baseUrl: 'not-a-url',
        modelId: 'deepseek-chat',
      }),
    ).toThrow('Base URL')
  })
})
