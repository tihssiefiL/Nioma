import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { UiPrefsStore } from './ui-prefs-store'

let tempDir: string | null = null

function storePath(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-ui-'))
  return join(tempDir, 'ui.json')
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('UiPrefsStore', () => {
  it('defaults to dark when the file is missing', () => {
    expect(new UiPrefsStore(storePath()).get()).toEqual({ theme: 'dark' })
  })

  it('round-trips a valid theme', () => {
    const path = storePath()
    const store = new UiPrefsStore(path)
    expect(store.set({ theme: 'light' })).toEqual({ theme: 'light' })
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'light' })
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ theme: 'light' })
  })

  it('rejects invalid theme values on set', () => {
    const store = new UiPrefsStore(storePath())
    expect(() => store.set({ theme: 'neon' as never })).toThrow('无效的主题模式')
  })

  it('falls back to dark on corrupt or invalid files', () => {
    const path = storePath()
    writeFileSync(path, '{not json')
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
    writeFileSync(path, JSON.stringify({ theme: 'neon' }))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
    writeFileSync(path, JSON.stringify(null))
    expect(new UiPrefsStore(path).get()).toEqual({ theme: 'dark' })
  })
})