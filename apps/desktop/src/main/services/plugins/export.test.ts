import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { unzipSync } from 'fflate'
import { readPluginSource } from './import'
import {
  buildPluginArchive,
  pluginArchiveFileName,
  sanitizePluginFileName,
} from './export'

const roots: string[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nioma-plugin-export-'))
  roots.push(root)
  return root
}

function makePlugin(files: Record<string, string | Uint8Array>): string {
  const dir = join(makeRoot(), 'plugin')
  mkdirSync(dir, { recursive: true })
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}

function manifestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    id: 'com.example.demo',
    name: 'Demo Plugin',
    version: '1.0.0',
    description: 'A demo plugin',
    ...overrides,
  })
}

function skillMd(name = 's1'): string {
  return `---\nname: ${name}\ndescription: Skill ${name}\n---\n\nBody\n`
}

function decode(data: Uint8Array): string {
  return Buffer.from(data).toString('utf8')
}

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

describe('sanitizePluginFileName / pluginArchiveFileName', () => {
  it('strips invalid characters, collapses whitespace to dashes and truncates', () => {
    expect(sanitizePluginFileName('Demo Plugin', 'com.example.demo')).toBe('Demo-Plugin')
    expect(sanitizePluginFileName('  My  Plugin / v1  ', 'id')).toBe('My-Plugin-v1')
    expect(sanitizePluginFileName('a<b>c:d"e/f\\g|h?i*j', 'id')).toBe('abcdefghij')
    expect(sanitizePluginFileName('a\nb\tc', 'id')).toBe('a-b-c')
    expect(sanitizePluginFileName('a'.repeat(80), 'id')).toBe('a'.repeat(60))
    expect(sanitizePluginFileName('   ', 'com.example.demo')).toBe('com.example.demo')
    expect(sanitizePluginFileName('///', 'com.example.demo')).toBe('com.example.demo')
  })

  it('builds <name>-<version>.nioma-plugin and falls back to id when name is empty', () => {
    expect(
      pluginArchiveFileName({ id: 'com.example.demo', name: 'Demo', version: '1.2.3-beta.1' }),
    ).toBe('Demo-1.2.3-beta.1.nioma-plugin')
    expect(
      pluginArchiveFileName({ id: 'com.example.demo', name: '///', version: '1.0.0' }),
    ).toBe('com.example.demo-1.0.0.nioma-plugin')
  })
})

describe('buildPluginArchive', () => {
  it('repackages only whitelisted files and drops configs/data/unknown entries', () => {
    const pluginJson = manifestJson({
      icon: 'icon.png',
      contributes: {
        skills: ['skills/s1'],
        commands: [{ name: 'run', title: 'Run', entry: 'commands/run.md' }],
        mcpServers: 'mcp.json',
      },
      configuration: {
        properties: { token: { type: 'secret', title: 'Token' } },
      },
    })
    const mcpJson = JSON.stringify({
      mcpServers: { api: { command: 'node', args: ['srv.js'] } },
    })
    const dir = makePlugin({
      'plugin.json': pluginJson,
      'README.md': '# Demo Plugin\n',
      LICENSE: 'MIT',
      'icon.png': new Uint8Array([137, 80, 78, 71]),
      'skills/s1/SKILL.md': skillMd(),
      'skills/s1/refs/guide.md': 'guide',
      'skills/s1/__pycache__/x.pyc': 'junk',
      'skills/s1/.DS_Store': 'junk',
      'skills/s1/scripts/gen.py': 'print(1)',
      'commands/run.md': 'do $ARGUMENTS',
      'mcp.json': mcpJson,
      'assets/logo.png': new Uint8Array([1, 2, 3]),
      'assets/nested/data.bin': new Uint8Array([4, 5]),
      'assets/.DS_Store': 'junk',
      'configs/com.example.demo.json': JSON.stringify({
        version: 1,
        values: { token: 'sk-should-not-export' },
      }),
      'data/runtime.log': 'log',
      'secrets.txt': 'sk-should-not-export',
      'notes/extra.md': 'extra',
    })

    const pkg = readPluginSource(dir).package
    const archive = buildPluginArchive(pkg)
    expect(archive.fileName).toBe('Demo-Plugin-1.0.0.nioma-plugin')

    const entries = unzipSync(archive.data)
    expect(Object.keys(entries).sort()).toEqual([
      'LICENSE',
      'README.md',
      'assets/logo.png',
      'assets/nested/data.bin',
      'commands/run.md',
      'icon.png',
      'mcp.json',
      'plugin.json',
      'skills/s1/SKILL.md',
      'skills/s1/refs/guide.md',
      'skills/s1/scripts/gen.py',
    ])
    expect(decode(entries['plugin.json'] as Uint8Array)).toBe(pluginJson)
    expect(decode(entries['README.md'] as Uint8Array)).toBe('# Demo Plugin\n')
    expect(decode(entries['commands/run.md'] as Uint8Array)).toBe('do $ARGUMENTS')
    expect(decode(entries['mcp.json'] as Uint8Array)).toBe(mcpJson)
    expect(decode(entries['skills/s1/SKILL.md'] as Uint8Array)).toBe(skillMd())
    expect(Array.from(entries['assets/logo.png'] as Uint8Array)).toEqual([1, 2, 3])

    const allText = Object.values(entries)
      .map((bytes) => decode(bytes))
      .join('\n')
    expect(allText).not.toContain('sk-should-not-export')
    expect(Object.keys(entries).some((name) => name.startsWith('configs/'))).toBe(false)
    expect(Object.keys(entries).some((name) => name.startsWith('data/'))).toBe(false)
  })

  it('includes top-level README/LICENSE case-insensitively and minimal plugins', () => {
    const dir = makePlugin({
      'plugin.json': manifestJson(),
      'readme.md': '# lower',
      'LICENSE.md': 'MIT',
      'extra.md': 'no',
    })
    const pkg = readPluginSource(dir).package
    const entries = unzipSync(buildPluginArchive(pkg).data)
    expect(Object.keys(entries).sort()).toEqual(['LICENSE.md', 'plugin.json', 'readme.md'])
  })

  it('does not include configs values or secrets even when config files exist nearby', () => {
    const dir = makePlugin({
      'plugin.json': manifestJson(),
      'configs/com.example.demo.json': JSON.stringify({ version: 1, values: { x: 'secret' } }),
      '.nioma/local.json': '/Users/someone/secret',
      'data/state.json': '{}',
    })
    const entries = unzipSync(buildPluginArchive(readPluginSource(dir).package).data)
    expect(Object.keys(entries)).toEqual(['plugin.json'])
  })
})
