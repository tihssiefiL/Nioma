import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it } from 'vitest'
import { allocateLocalPluginId, clonePluginArchiveToProject, pluginIdSlug } from './clone'

const roots: string[] = []

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-plugin-clone-'))
  roots.push(dir)
  return dir
}

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'com.nioma.demo',
    name: '演示插件',
    version: '1.0.0',
    description: '演示插件描述',
    contributes: { skills: ['skills/demo'] },
    ...overrides,
  }
}

function archiveOf(
  manifestValue: Record<string, unknown>,
  files: Record<string, string> = {},
): Uint8Array {
  const entries: Record<string, Uint8Array> = {
    'plugin.json': strToU8(JSON.stringify(manifestValue)),
  }
  for (const [rel, content] of Object.entries(files)) {
    entries[rel] = strToU8(content)
  }
  return zipSync(entries)
}

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

describe('pluginIdSlug / allocateLocalPluginId', () => {
  it('derives a slug from the last id segment', () => {
    expect(pluginIdSlug('com.nioma.code-review')).toBe('code-review')
    expect(pluginIdSlug('local.weekly')).toBe('weekly')
    expect(pluginIdSlug('com.acme.weird__name!')).toBe('weird-name')
    expect(pluginIdSlug('com.acme.___')).toBe('plugin')
  })

  it('allocates local.<slug> ids and avoids taken ids', () => {
    expect(allocateLocalPluginId('com.nioma.code-review', [])).toBe('local.code-review')
    expect(allocateLocalPluginId('com.nioma.code-review', ['local.code-review'])).toBe(
      'local.code-review-2',
    )
    expect(
      allocateLocalPluginId('com.nioma.code-review', ['local.code-review', 'local.code-review-2']),
    ).toBe('local.code-review-3')
  })
})

describe('clonePluginArchiveToProject', () => {
  it('writes a whitelist copy into <project>/plugins/<dir> with a new local id and name', () => {
    const projectRoot = tempDir()
    const archive = archiveOf(manifest(), {
      'README.md': '# 说明',
      'skills/demo/SKILL.md': '---\nname: demo\ndescription: d\n---\n\n# Steps\n',
    })

    const result = clonePluginArchiveToProject({
      archive,
      sourceId: 'com.nioma.demo',
      projectId: 'p1',
      projectRoot,
      takenIds: ['com.nioma.demo'],
    })

    expect(result).toEqual({
      id: 'local.demo',
      path: join(projectRoot, 'plugins', 'demo'),
      relativePath: 'plugins/demo',
      projectId: 'p1',
    })
    expect(existsSync(join(result.path, 'README.md'))).toBe(true)
    expect(existsSync(join(result.path, 'skills/demo/SKILL.md'))).toBe(true)
    const written = JSON.parse(readFileSync(join(result.path, 'plugin.json'), 'utf8')) as {
      id: string
      name: string
      version: string
    }
    expect(written.id).toBe('local.demo')
    expect(written.name).toBe('演示插件（副本）')
    expect(written.version).toBe('1.0.0')
  })

  it('picks a fresh id and folder when both are already taken', () => {
    const projectRoot = tempDir()
    mkdirSync(join(projectRoot, 'plugins', 'demo'), { recursive: true })
    writeFileSync(join(projectRoot, 'plugins', 'demo', 'keep.txt'), 'existing')
    const result = clonePluginArchiveToProject({
      archive: archiveOf(manifest()),
      sourceId: 'com.nioma.demo',
      projectId: 'p1',
      projectRoot,
      takenIds: ['local.demo'],
    })
    expect(result.id).toBe('local.demo-2')
    expect(result.relativePath).toBe('plugins/demo-2')
    // 原有目录不受影响。
    expect(readFileSync(join(projectRoot, 'plugins', 'demo', 'keep.txt'), 'utf8')).toBe('existing')
  })

  it('rejects unsafe archive paths and missing plugin.json', () => {
    const projectRoot = tempDir()
    expect(() =>
      clonePluginArchiveToProject({
        archive: archiveOf(manifest(), { '../evil.txt': 'x' }),
        sourceId: 'com.nioma.demo',
        projectId: 'p1',
        projectRoot,
        takenIds: [],
      }),
    ).toThrow(/PLUGIN_ZIP_UNSAFE/)

    const noManifest = zipSync({ 'README.md': strToU8('only readme') })
    expect(() =>
      clonePluginArchiveToProject({
        archive: noManifest,
        sourceId: 'com.nioma.demo',
        projectId: 'p1',
        projectRoot,
        takenIds: [],
      }),
    ).toThrow(/PLUGIN_ZIP_INVALID/)
    expect(existsSync(join(projectRoot, 'plugins'))).toBe(false)
  })
})
