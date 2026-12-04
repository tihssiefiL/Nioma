import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as typebox from 'typebox'
import { SkillStore } from './skill-store'
import { createSkillTool } from './granted-skill'

let tempDir: string | null = null

function setup(): { store: SkillStore; usagePath: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-skilltool-'))
  const dir = join(tempDir, 'demo')
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    '---\nname: demo\ndescription: A demo\n---\n\n# Steps\n1. do it\n',
  )
  const usagePath = join(tempDir, 'usage.jsonl')
  return { store: new SkillStore(tempDir, usagePath), usagePath }
}

function execute(
  tool: ReturnType<typeof createSkillTool>,
  name: string,
): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> {
  const g = tool as unknown as {
    execute: (
      id: string,
      params: { name: string },
    ) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>
  }
  return g.execute('t1', { name })
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

describe('createSkillTool', () => {
  it('loads the skill body and records usage', async () => {
    const { store, usagePath } = setup()
    const tool = createSkillTool(store, pi, typebox)

    const result = await execute(tool, 'demo')
    expect(result.isError).toBeFalsy()
    expect(result.content[0]?.text).toContain('# 技能：demo')
    expect(result.content[0]?.text).toContain('1. do it')
    expect(store.usageStats().get('demo')?.count).toBe(1)
    expect(usagePath).toBeTruthy()
  })

  it('reports an error result for an unknown skill without throwing', async () => {
    const { store } = setup()
    const tool = createSkillTool(store, pi, typebox)

    const result = await execute(tool, 'missing')
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('未找到技能')
    expect(result.content[0]?.text).toContain('demo')
  })
})