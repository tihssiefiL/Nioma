import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { extractText } from './tool-events'

/** Tool outputs above this many characters are spilled to disk. */
export const SPILL_THRESHOLD = 8000
/** Characters kept inline when a spill happens. */
export const SPILL_PREVIEW = 2000
/** Consecutive identical calls before the guard reminds the model. */
export const REPEAT_LIMIT = 3
/** Spill directories older than this are removed at app startup. */
export const SPILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Remove per-run spill directories older than maxAgeMs (by mtime).
 * Runs at startup; recent spills stay readable for session restore.
 * Returns the number of directories removed. Never throws.
 */
export function cleanSpillDirs(
  spillRoot: string,
  maxAgeMs: number = SPILL_MAX_AGE_MS,
  now: number = Date.now(),
): number {
  let entries: string[]
  try {
    entries = readdirSync(spillRoot)
  } catch {
    return 0
  }

  let removed = 0
  for (const entry of entries) {
    const path = join(spillRoot, entry)
    try {
      const stat = statSync(path)
      if (!stat.isDirectory()) continue
      if (now - stat.mtimeMs < maxAgeMs) continue
      rmSync(path, { recursive: true, force: true })
      removed += 1
    } catch {
      // Best effort: skip entries we cannot stat or remove.
    }
  }
  return removed
}

type Execute = ToolDefinition['execute']

/**
 * Spill oversized tool outputs to disk and return a preview + locator,
 * keeping the model context small (DSH-style spill). Pure fs + types only,
 * so the runtime can import this statically.
 */
export function withSpill(tool: ToolDefinition, spillDir: string): ToolDefinition {
  const execute: Execute = async (toolCallId, args, signal, onUpdate, ctx) => {
    const result = await tool.execute(toolCallId, args, signal, onUpdate, ctx)
    const text = extractText(result.content)
    if (text.length <= SPILL_THRESHOLD) return result

    mkdirSync(spillDir, { recursive: true })
    const safeId = toolCallId.replace(/[^A-Za-z0-9_-]/g, '_')
    const path = join(spillDir, `${safeId}.txt`)
    writeFileSync(path, text, 'utf8')

    return {
      ...result,
      content: [
        {
          type: 'text' as const,
          text:
            `${text.slice(0, SPILL_PREVIEW)}\n\n` +
            `[输出过长（${text.length} 字符），完整内容已落盘：${path}。需要全文时用 read 工具读取该路径。]`,
        },
      ],
    }
  }
  return { ...tool, execute }
}

/**
 * Shared consecutive-repetition guard. When the model issues the same call
 * (tool name + args) REPEAT_LIMIT times in a row, append a reminder to the
 * result so it changes approach instead of burning tokens (DSH-style guard).
 */
export function createToolGuard(): (tool: ToolDefinition) => ToolDefinition {
  let lastKey: string | null = null
  let repeats = 0

  return (tool) => {
    const execute: Execute = async (toolCallId, args, signal, onUpdate, ctx) => {
      const key = `${tool.name}:${JSON.stringify(args ?? {})}`
      if (key === lastKey) {
        repeats += 1
      } else {
        lastKey = key
        repeats = 1
      }

      const result = await tool.execute(toolCallId, args, signal, onUpdate, ctx)
      if (repeats < REPEAT_LIMIT) return result

      const reminder =
        `\n\n[系统提醒] 工具 ${tool.name} 已连续重复调用 ${repeats} 次（参数相同）。` +
        '请换一种方法，或基于已有结果继续，不要继续空转。'
      const content = Array.isArray(result.content)
        ? [...result.content, { type: 'text' as const, text: reminder }]
        : [{ type: 'text' as const, text: reminder }]
      return { ...result, content }
    }
    return { ...tool, execute }
  }
}