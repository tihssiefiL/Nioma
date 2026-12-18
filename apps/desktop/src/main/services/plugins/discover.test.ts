import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { DISCOVER_MAX_SOURCES, discoverProjectPlugins } from './discover'

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-plugin-discover-'))
  roots.push(dir)
  return dir
}

function writePlugin(root: string, folder: string, manifest: Record<string, unknown>): string {
  const dir = join(root, 'plugins', folder)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'plugin.json'), JSON.stringify(manifest))
  return dir
}

function manifest(id: string, name = 'Demo'): Record<string, unknown> {
  return { schemaVersion: 1, id, name, version: '1.0.0', description: `${name} 描述` }
}

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

describe('discoverProjectPlugins', () => {
  it('finds valid plugin directories under <project>/plugins and ignores the rest', () => {
    const root = tempDir()
    const valid = writePlugin(root, 'weekly-report', manifest('com.acme.weekly', '周报'))
    // 非插件目录、非法清单、隐藏目录、多余层级的目录都不算候选。
    mkdirSync(join(root, 'plugins', 'not-a-plugin'), { recursive: true })
    const broken = join(root, 'plugins', 'broken')
    mkdirSync(broken, { recursive: true })
    writeFileSync(join(broken, 'plugin.json'), '{"schemaVersion": 1}')
    writePlugin(root, '.hidden', manifest('com.acme.hidden'))
    writePlugin(root, 'nested/deeper', manifest('com.acme.nested'))

    const found = discoverProjectPlugins([{ id: 'p1', name: '项目一', root }])
    expect(found.map((item) => item.relativePath)).toEqual([
      'plugins/broken',
      'plugins/weekly-report',
    ])
    expect(found.find((item) => item.relativePath === 'plugins/weekly-report')).toEqual({
      path: valid,
      projectId: 'p1',
      projectName: '项目一',
      relativePath: 'plugins/weekly-report',
      manifest: {
        id: 'com.acme.weekly',
        name: '周报',
        version: '1.0.0',
        description: '周报 描述',
      },
    })
    // 有 plugin.json 但清单不合法的目录仍列出，并给出原因，便于用户知道
    // Agent 生成的插件哪里不对。
    const brokenItem = found.find((item) => item.relativePath === 'plugins/broken')
    expect(brokenItem?.problem).toMatch(/PLUGIN_MANIFEST_INVALID/)
    expect(brokenItem?.manifest).toEqual({
      id: 'plugins/broken',
      name: 'broken',
      version: '',
      description: '',
    })
  })

  it('lists a directory whose plugin.json is not valid JSON with a problem', () => {
    const root = tempDir()
    const dir = join(root, 'plugins', 'bad-json')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'plugin.json'), '{ not json')
    const found = discoverProjectPlugins([{ id: 'p1', name: '项目一', root }])
    expect(found).toHaveLength(1)
    expect(found[0]?.relativePath).toBe('plugins/bad-json')
    expect(found[0]?.problem).toMatch(/PLUGIN_MANIFEST_INVALID/)
    expect(found[0]?.problem).toMatch(/JSON/)
    expect(found[0]?.manifest.name).toBe('bad-json')
  })

  it('returns nothing for projects without a plugins directory and tolerates missing roots', () => {
    const root = tempDir()
    expect(discoverProjectPlugins([{ id: 'p1', name: '空项目', root }])).toEqual([])
    expect(
      discoverProjectPlugins([{ id: 'p2', name: '不存在', root: join(root, 'missing') }]),
    ).toEqual([])
  })

  it('collects from several projects sorted by project name then path', () => {
    const rootA = tempDir()
    const rootB = tempDir()
    writePlugin(rootA, 'z-plugin', manifest('com.acme.z', 'Z'))
    writePlugin(rootA, 'a-plugin', manifest('com.acme.a', 'A'))
    writePlugin(rootB, 'b-plugin', manifest('com.acme.b', 'B'))

    const found = discoverProjectPlugins([
      { id: 'pb', name: '乙项目', root: rootB },
      { id: 'pa', name: '甲项目', root: rootA },
    ])
    expect(found.map((item) => `${item.projectName}:${item.relativePath}`)).toEqual([
      '乙项目:plugins/b-plugin',
      '甲项目:plugins/a-plugin',
      '甲项目:plugins/z-plugin',
    ])
  })

  it('caps the number of candidates', () => {
    const root = tempDir()
    for (let index = 0; index < DISCOVER_MAX_SOURCES + 5; index += 1) {
      writePlugin(root, `p-${String(index).padStart(3, '0')}`, manifest(`com.acme.p${index}`))
    }
    expect(discoverProjectPlugins([{ id: 'p1', name: '项目', root }])).toHaveLength(
      DISCOVER_MAX_SOURCES,
    )
  })
})
