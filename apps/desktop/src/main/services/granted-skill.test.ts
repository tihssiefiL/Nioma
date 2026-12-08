import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as typebox from 'typebox'
import { SkillStore, usageKey } from './skill-store'
import { createSkillTool } from './granted-skill'

let tempDir: string | null = null

function setup(): { store: SkillStore; skillPath: string } {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-skilltool-'))
  const dir = join(tempDir, 'demo')
  mkdirSync(dir, { recursive: true })
  const skillPath = join(dir, 'SKILL.md')
  writeFileSync(
    skillPath,
    '---\nname: demo\ndescription: A demo\n---\n\n# Steps\n1. do it\n',
  )
  const store = new SkillStore({
    skillsDir: tempDir,
    usagePath: join(tempDir, 'usage.jsonl'),
    indexPath: join(tempDir, 'index.json'),
  })
  return { store, skillPath }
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
  it('loads the skill body from the host catalog and records usage by source+name', async () => {
    const { store } = setup()
    const tool = createSkillTool(
      store.list(),
      (source, name) => store.recordUsage(source, name),
      pi,
      typebox,
    )

    const result = await execute(tool, 'demo')
    expect(result.isError).toBeFalsy()
    expect(result.content[0]?.text).toContain('# 技能：demo')
    expect(result.content[0]?.text).toContain('1. do it')
    expect(store.usageStats().get(usageKey('user', 'demo'))?.count).toBe(1)
  })

  it('reports an error result for a name outside the catalog', async () => {
    const { store } = setup()
    const tool = createSkillTool(
      store.list(),
      (source, name) => store.recordUsage(source, name),
      pi,
      typebox,
    )

    const result = await execute(tool, 'missing')
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('未找到技能')
    expect(result.content[0]?.text).toContain('demo')
    expect(store.usageStats().size).toBe(0)
  })

  it('reports a readable error when the skill file vanished after resolution', async () => {
    const { store, skillPath } = setup()
    const tool = createSkillTool(
      store.list(),
      (source, name) => store.recordUsage(source, name),
      pi,
      typebox,
    )
    rmSync(skillPath, { force: true })

    const result = await execute(tool, 'demo')
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('读取失败')
  })
})
/* ------------------------------------------------------------------ */
/* P2: skill(name, resource) 宿主 mediated 资源读取                    */
/* ------------------------------------------------------------------ */

function executeParams(
  tool: ReturnType<typeof createSkillTool>,
  params: { name: string; resource?: string },
): Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }> {
  const g = tool as unknown as {
    execute: (
      id: string,
      params: { name: string; resource?: string },
    ) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>
  }
  return g.execute('t1', params)
}

describe('skill resource reads', () => {
  function setupWithResource(): SkillStore {
    const { store } = setup()
    writeFileSync(join(tempDir as string, 'demo', 'note.txt'), 'resource body')
    return store
  }

  it('reads a resource through the host without recording usage', async () => {
    const store = setupWithResource()
    const tool = createSkillTool(
      store.list(),
      (source, name) => store.recordUsage(source, name),
      pi,
      typebox,
      (name, resource) => store.loadResource(name, resource),
    )

    const result = await executeParams(tool, { name: 'demo', resource: 'note.txt' })
    expect(result.isError).toBeFalsy()
    expect(result.content[0]?.text).toContain('# 技能资源：demo/note.txt')
    expect(result.content[0]?.text).toContain('resource body')
    expect(store.usageStats().size).toBe(0)
  })

  it('reports host errors as readable tool errors', async () => {
    const store = setupWithResource()
    const tool = createSkillTool(
      store.list(),
      (source, name) => store.recordUsage(source, name),
      pi,
      typebox,
      (name, resource) => store.loadResource(name, resource),
    )

    const result = await executeParams(tool, { name: 'demo', resource: '../escape' })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('SKILL_RESOURCE_INVALID')
  })

  it('body load lists available resources and records usage once', async () => {
    const store = setupWithResource()
    const tool = createSkillTool(
      store.list(),
      (source, name) => store.recordUsage(source, name),
      pi,
      typebox,
      (name, resource) => store.loadResource(name, resource),
    )

    const result = await executeParams(tool, { name: 'demo' })
    expect(result.content[0]?.text).toContain('## 可用资源（1）')
    expect(result.content[0]?.text).toContain('- note.txt')
    expect(store.usageStats().get(usageKey('user', 'demo'))?.count).toBe(1)
  })

  it('errors when the host did not wire resource reading', async () => {
    const store = setupWithResource()
    const tool = createSkillTool(
      store.list(),
      (source, name) => store.recordUsage(source, name),
      pi,
      typebox,
    )

    const result = await executeParams(tool, { name: 'demo', resource: 'note.txt' })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('宿主未启用技能资源读取')
  })
})
