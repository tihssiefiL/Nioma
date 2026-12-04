import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import {
  REPEAT_LIMIT,
  SPILL_PREVIEW,
  SPILL_THRESHOLD,
  cleanSpillDirs,
  createToolGuard,
  withSpill,
} from './tool-governance'
import { extractText } from './tool-events'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function spillDir(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-spill-'))
  return join(tempDir, 'nested', 'spill')
}

/** Fake tool returning a fixed text result, with stable details. */
function fakeTool(
  name: string,
  text: string,
  opts: { isError?: boolean } = {},
): ToolDefinition {
  return pi.defineTool({
    name,
    label: name,
    description: 'test tool',
    parameters: Type.Object({ q: Type.Optional(Type.String()) }),
    execute: async () => ({
      content: [{ type: 'text' as const, text }],
      details: { marker: name },
      ...(opts.isError ? { isError: true } : {}),
    }),
  })
}

function call(tool: ToolDefinition, id: string, args: unknown = {}) {
  return tool.execute(id, args as never, undefined, undefined, undefined as never)
}

describe('withSpill', () => {
  it('passes short outputs through untouched and writes nothing', async () => {
    const dir = spillDir()
    const tool = withSpill(fakeTool('read', 'short output'), dir)

    const result = await call(tool, 't1')

    expect(extractText(result.content)).toBe('short output')
    expect(existsSync(dir)).toBe(false)
  })

  it('passes output exactly at the threshold through', async () => {
    const dir = spillDir()
    const text = 'x'.repeat(SPILL_THRESHOLD)
    const tool = withSpill(fakeTool('read', text), dir)

    const result = await call(tool, 't1')

    expect(extractText(result.content)).toBe(text)
    expect(existsSync(dir)).toBe(false)
  })

  it('spills oversized output to disk with preview + locator', async () => {
    const dir = spillDir()
    const text = 'y'.repeat(SPILL_THRESHOLD + 1)
    const tool = withSpill(fakeTool('read', text), dir)

    const result = await call(tool, 'call-42')
    const inline = extractText(result.content)

    expect(inline.startsWith('y'.repeat(SPILL_PREVIEW))).toBe(true)
    expect(inline).toContain(`完整内容已落盘：${join(dir, 'call-42.txt')}`)
    expect(inline).toContain(String(text.length))
    expect(inline.length).toBeLessThan(text.length)
    expect(readFileSync(join(dir, 'call-42.txt'), 'utf8')).toBe(text)
  })

  it('preserves details and isError on spill', async () => {
    const dir = spillDir()
    const tool = withSpill(fakeTool('bash', 'z'.repeat(SPILL_THRESHOLD + 5), { isError: true }), dir)

    const result = await call(tool, 't1')

    expect(result.details).toEqual({ marker: 'bash' })
    expect(result.isError).toBe(true)
  })

  it('sanitizes unsafe tool call ids in the spill filename', async () => {
    const dir = spillDir()
    const tool = withSpill(fakeTool('read', 'a'.repeat(SPILL_THRESHOLD + 1)), dir)

    const result = await call(tool, '../../evil id')
    const inline = extractText(result.content)

    expect(inline).toContain(join(dir, '______evil_id.txt'))
    expect(existsSync(join(dir, '______evil_id.txt'))).toBe(true)
    expect(inline).not.toContain('..')
  })
})

describe('createToolGuard', () => {
  it('does not remind before the repeat limit', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'ok'))

    for (let i = 1; i < REPEAT_LIMIT; i += 1) {
      const result = await call(tool, `t${i}`, { q: 'same' })
      expect(extractText(result.content)).toBe('ok')
    }
  })

  it('appends a reminder on the Nth consecutive identical call', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'ok'))

    let result = await call(tool, 't1', { q: 'same' })
    result = await call(tool, 't2', { q: 'same' })
    result = await call(tool, 't3', { q: 'same' })

    const text = extractText(result.content)
    expect(text).toContain('ok')
    expect(text).toContain('[系统提醒]')
    expect(text).toContain('连续重复调用 3 次')
    expect(result.details).toEqual({ marker: 'read' })
  })

  it('keeps reminding and counts up beyond the limit', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'ok'))

    for (let i = 0; i < REPEAT_LIMIT; i += 1) await call(tool, `t${i}`, { q: 'same' })
    const result = await call(tool, 't4', { q: 'same' })

    expect(extractText(result.content)).toContain('连续重复调用 4 次')
  })

  it('resets the counter when args change', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'ok'))

    await call(tool, 't1', { q: 'a' })
    await call(tool, 't2', { q: 'a' })
    await call(tool, 't3', { q: 'b' })
    const result = await call(tool, 't4', { q: 'a' })

    expect(extractText(result.content)).not.toContain('[系统提醒]')
  })

  it('shares state across tools: interleaved calls break the streak', async () => {
    const guard = createToolGuard()
    const read = guard(fakeTool('read', 'ok'))
    const grep = guard(fakeTool('grep', 'ok'))

    await call(read, 't1', { q: 'same' })
    await call(read, 't2', { q: 'same' })
    await call(grep, 't3', { q: 'same' })
    const result = await call(read, 't4', { q: 'same' })

    expect(extractText(result.content)).not.toContain('[系统提醒]')
  })

  it('handles non-array content by wrapping the reminder', async () => {
    const guard = createToolGuard()
    const tool = guard({
      ...fakeTool('read', 'ok'),
      execute: async () => ({ content: 'plain string' as never, details: { marker: 'read' } }),
    })

    await call(tool, 't1', {})
    await call(tool, 't2', {})
    const result = await call(tool, 't3', {})

    expect(extractText(result.content)).toContain('[系统提醒]')
  })
})

describe('cleanSpillDirs', () => {
  const DAY = 24 * 60 * 60 * 1000

  function seedDir(root: string, name: string, ageMs: number, now: number): string {
    const path = join(root, name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'out.txt'), 'x')
    const t = (now - ageMs) / 1000
    utimesSync(path, t, t)
    return path
  }

  it('removes only directories older than the max age', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-clean-'))
    const now = Date.now()
    const old = seedDir(tempDir, 'run-old', 8 * DAY, now)
    const recent = seedDir(tempDir, 'run-recent', 1 * DAY, now)

    const removed = cleanSpillDirs(tempDir, 7 * DAY, now)

    expect(removed).toBe(1)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(recent)).toBe(true)
  })

  it('ignores plain files and missing roots', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-clean-'))
    const now = Date.now()
    const file = join(tempDir, 'stray.txt')
    writeFileSync(file, 'x')
    utimesSync(file, (now - 30 * DAY) / 1000, (now - 30 * DAY) / 1000)

    expect(cleanSpillDirs(tempDir, 7 * DAY, now)).toBe(0)
    expect(existsSync(file)).toBe(true)
    expect(cleanSpillDirs(join(tempDir, 'nope'), 7 * DAY, now)).toBe(0)
  })
})