import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { FileSecretStore } from './file-secret-store'

let tempDir: string | null = null

function createStore(): FileSecretStore {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-secret-'))
  return new FileSecretStore(tempDir)
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('FileSecretStore', () => {
  it('encrypts, persists and decrypts across instances', () => {
    const store = createStore()
    store.set('ch-1', 'sk-test-123')

    const raw = readFileSync(join(tempDir!, 'secrets.json'), 'utf8')
    expect(raw).not.toContain('sk-test-123')

    const second = new FileSecretStore(tempDir!)
    expect(second.get('ch-1')).toBe('sk-test-123')
  })

  it('returns null for a missing or tampered secret', () => {
    const store = createStore()
    store.set('ch-1', 'sk-test-123')

    const path = join(tempDir!, 'secrets.json')
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>
    const parts = parsed['ch-1']!.split('.')
    const tag = parts[2]!
    parts[2] = `${tag[0] === 'A' ? 'B' : 'A'}${tag.slice(1)}`
    parsed['ch-1'] = parts.join('.')
    writeFileSync(path, JSON.stringify(parsed))

    const second = new FileSecretStore(tempDir!)
    expect(second.get('ch-1')).toBeNull()
    expect(second.get('missing')).toBeNull()
  })

  it('creates the config directory when it is missing', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'nioma-secret-')), 'nested', 'config')
    tempDir = dirname(dir)
    const store = new FileSecretStore(dir)
    store.set('ch-1', 'sk-test-123')
    expect(store.get('ch-1')).toBe('sk-test-123')
  })

  it('deletes a secret', () => {
    const store = createStore()
    store.set('ch-1', 'sk-test-123')
    store.delete('ch-1')
    expect(store.get('ch-1')).toBeNull()
  })

  it('deletes every secret under a prefix and keeps unrelated keys', () => {
    const store = createStore()
    store.set('plugin.com.acme.demo.token', 'a')
    store.set('plugin.com.acme.demo.other', 'b')
    store.set('plugin.com.acme.other.token', 'c')
    store.set('ch-1', 'd')
    store.deleteByPrefix('plugin.com.acme.demo.')
    expect(store.get('plugin.com.acme.demo.token')).toBeNull()
    expect(store.get('plugin.com.acme.demo.other')).toBeNull()
    expect(store.get('plugin.com.acme.other.token')).toBe('c')
    expect(store.get('ch-1')).toBe('d')

    // 重新打开文件后清理结果仍在。
    const second = new FileSecretStore(tempDir!)
    expect(second.get('plugin.com.acme.demo.token')).toBeNull()
    expect(second.get('ch-1')).toBe('d')
  })
})
