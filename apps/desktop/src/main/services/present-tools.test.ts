import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import { MAX_DELIVERABLES, type TurnDeliverable } from '@nioma/protocol'
import { createPresentTool } from './present-tools'
import { extractText } from './tool-events'

function setup() {
  const stored: TurnDeliverable[] = []
  const tool = createPresentTool(pi, Type, {
    onPresent: (items) => {
      for (const item of items) {
        const existing = stored.find((entry) => entry.path === item.path)
        if (existing) existing.note = item.note
        else if (stored.length < MAX_DELIVERABLES) stored.push(item)
      }
      return stored.map((item) => ({ ...item }))
    },
  })
  return { tool, stored }
}

async function run(
  tool: ReturnType<typeof setup>['tool'],
  items: unknown,
): Promise<{ text: string; isError: boolean | undefined }> {
  const result = await (
    tool.execute as unknown as (
      id: string,
      args: Record<string, unknown>,
    ) => Promise<{ content: unknown; isError?: boolean }>
  )('call-1', { items })
  return { text: extractText(result.content as never), isError: result.isError }
}

describe('present', () => {
  it('records the declaration and lists what was saved', async () => {
    const { tool, stored } = setup()
    const { text, isError } = await run(tool, [
      { path: 'src/app.ts', note: '修好了启动' },
      { path: 'src/app.test.ts', note: '补了回归测试' },
    ])

    expect(isError).toBeUndefined()
    expect(stored).toEqual([
      { path: 'src/app.ts', note: '修好了启动', source: 'model' },
      { path: 'src/app.test.ts', note: '补了回归测试', source: 'model' },
    ])
    expect(text).toContain('已记录 2 项交付物')
    expect(text).toContain('src/app.ts：修好了启动')
  })

  it('refuses an empty declaration instead of recording nothing', async () => {
    const { tool, stored } = setup()
    const { text, isError } = await run(tool, [{ path: '   ', note: 'x' }])

    expect(isError).toBe(true)
    expect(text).toContain('items 不能为空')
    expect(stored).toHaveLength(0)
  })

  it('dedupes repeated paths and keeps the latest note', async () => {
    const { tool } = setup()
    await run(tool, [{ path: 'src/a.ts', note: '旧' }])
    const { text } = await run(tool, [{ path: 'src/a.ts', note: '新' }])

    expect(text).toContain('已记录 1 项交付物')
    expect(text).toContain('src/a.ts：新')
  })

  it('bounds paths, notes and list length', async () => {
    const { tool, stored } = setup()
    const many = Array.from({ length: MAX_DELIVERABLES + 3 }, (_, index) => ({
      path: `src/f${index}.ts`,
      note: 'x'.repeat(400),
    }))
    await run(tool, many)

    expect(stored).toHaveLength(MAX_DELIVERABLES)
    expect(stored[0]?.note.length).toBeLessThanOrEqual(200)
  })
})
