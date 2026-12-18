import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isValidPluginId,
  pluginConfigFilePath,
  PluginRegistry,
  type PluginRegistryData,
} from './store'

let root: string | null = null

function registryPath(): string {
  root = mkdtempSync(join(tmpdir(), 'nioma-plugin-store-'))
  const dir = join(root, 'plugins')
  mkdirSync(dir, { recursive: true })
  return join(dir, 'registry.json')
}

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
})

describe('PluginRegistry', () => {
  it('returns an empty registry when the file is missing', () => {
    const registry = new PluginRegistry(registryPath())
    expect(registry.read()).toEqual({
      data: { installed: {}, builtins: {} },
      errors: [],
      broken: false,
    })
  })

  it('writes and reads installed versions, projects and builtin overrides', () => {
    const filePath = registryPath()
    const registry = new PluginRegistry(filePath)
    const data: PluginRegistryData = {
      installed: {
        'com.example.demo': {
          source: 'local',
          enabled: false,
          activeVersion: '1.2.0',
          installedVersions: ['1.2.0', '1.10.0', '1.2.0'],
          installedAt: 100,
          updatedAt: 200,
          projects: { p1: true, p2: false },
        },
      },
      builtins: {
        'com.nioma.demo': { enabled: false, projects: { p1: true } },
      },
    }
    registry.write(data)
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    expect(raw.version).toBe(1)
    expect(raw.builtins).toBeDefined()

    const read = registry.read()
    expect(read.errors).toEqual([])
    expect(read.broken).toBe(false)
    expect(read.data.installed['com.example.demo']).toEqual({
      source: 'local',
      enabled: false,
      activeVersion: '1.2.0',
      installedVersions: ['1.2.0', '1.10.0'],
      installedAt: 100,
      updatedAt: 200,
      projects: { p1: true, p2: false },
    })
    expect(read.data.builtins['com.nioma.demo']).toEqual({
      enabled: false,
      projects: { p1: true },
    })
  })

  it('omits the builtins key when there are no overrides', () => {
    const filePath = registryPath()
    const registry = new PluginRegistry(filePath)
    registry.write({ installed: {}, builtins: {} })
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>
    expect(raw).toEqual({ version: 1, installed: {} })
    expect('builtins' in raw).toBe(false)
  })

  it('reports broken files and refuses to trust partial parses', () => {
    const filePath = registryPath()
    const registry = new PluginRegistry(filePath)

    writeFileSync(filePath, '{ broken')
    expect(registry.read()).toMatchObject({
      data: { installed: {}, builtins: {} },
      broken: true,
    })
    expect(registry.read().errors[0]).toContain('注册表')

    writeFileSync(filePath, '[]')
    expect(registry.read().broken).toBe(true)
    expect(registry.read().errors[0]).toContain('不是对象')
  })

  it('sanitizes invalid entries with non-fatal errors', () => {
    const filePath = registryPath()
    const registry = new PluginRegistry(filePath)
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        installed: {
          '../evil': { enabled: true, activeVersion: '1.0.0' },
          'com.example.noversion': { enabled: true },
          'com.example.wrong': 'nope',
          'com.example.ok': {
            source: 'marketplace',
            enabled: 'yes',
            activeVersion: '2.0.0-beta.1',
            installedVersions: ['1.0.0', 5, ''],
            installedAt: 'bad',
            updatedAt: 55,
            projects: { p1: true, p2: 'no', '': true },
          },
        },
        builtins: {
          'bad id': { enabled: false },
          'com.nioma.bad': 'nope',
          'com.nioma.ok': { enabled: 'nope', projects: { p1: false } },
          'com.nioma.empty': {},
        },
      }),
    )
    const read = registry.read()
    expect(read.broken).toBe(false)
    expect(read.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining('../evil'),
        expect.stringContaining('com.example.noversion'),
        expect.stringContaining('com.example.wrong'),
        expect.stringContaining('bad id'),
        expect.stringContaining('com.nioma.bad'),
      ]),
    )
    expect(read.data.installed['com.example.ok']).toEqual({
      source: 'marketplace',
      enabled: true,
      activeVersion: '2.0.0-beta.1',
      installedVersions: ['1.0.0', '2.0.0-beta.1'],
      installedAt: 0,
      updatedAt: 55,
      projects: { p1: true },
    })
    expect(read.data.builtins['com.nioma.ok']).toEqual({ projects: { p1: false } })
    expect(read.data.builtins['com.nioma.empty']).toBeUndefined()
  })

  it('adds activeVersion to installedVersions when registry omits it', () => {
    const filePath = registryPath()
    const registry = new PluginRegistry(filePath)
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        installed: {
          'com.example.demo': {
            enabled: true,
            activeVersion: '1.0.0',
            installedVersions: ['0.9.0'],
          },
        },
      }),
    )
    const read = registry.read()
    expect(read.data.installed['com.example.demo']?.installedVersions).toEqual([
      '0.9.0',
      '1.0.0',
    ])
  })
})

describe('plugin storage helpers', () => {
  it('validates plugin ids', () => {
    expect(isValidPluginId('com.example.demo')).toBe(true)
    expect(isValidPluginId('com_a_b')).toBe(true)
    expect(isValidPluginId('ab')).toBe(false)
    expect(isValidPluginId('../evil')).toBe(false)
    expect(isValidPluginId('Bad')).toBe(false)
  })

  it('builds config file paths under configs/', () => {
    expect(pluginConfigFilePath('/tmp/plugins', 'com.example.demo')).toBe(
      join('/tmp/plugins', 'configs', 'com.example.demo.json'),
    )
  })
})
