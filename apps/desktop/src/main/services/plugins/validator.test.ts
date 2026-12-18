import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { readPluginSource } from './import'
import {
  collectMcpConfigReferences,
  isSkippedPluginEntry,
  validatePluginPackage,
} from './validator'

const dirs: string[] = []

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'nioma-plugin-validator-'))
  dirs.push(root)
  return root
}

function writeFiles(dir: string, files: Record<string, string | Uint8Array>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
}

function makePlugin(files: Record<string, string | Uint8Array>, name = 'plugin'): string {
  const dir = join(makeRoot(), name)
  mkdirSync(dir, { recursive: true })
  writeFiles(dir, files)
  return dir
}

function manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'com.example.demo',
    name: 'Demo Plugin',
    version: '1.0.0',
    description: 'A demo plugin',
    ...overrides,
  }
}

function pluginJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify(manifest(overrides))
}

function skill(name: string, description = 'Skill description', extra = ''): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# Steps\n\nDo the thing.\n`
}

function bytes(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'utf8'))
}

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  dirs.length = 0
})

describe('validatePluginPackage', () => {
  it('validates a complete plugin and builds capability summaries', () => {
    const mcp = {
      mcpServers: {
        api: {
          command: 'node',
          args: ['srv.js'],
          env: { REGION: '${config.region}' },
          description: 'Demo API',
        },
      },
    }
    const dir = makePlugin({
      'plugin.json': pluginJson({
        icon: 'icon.png',
        author: { name: 'Tester' },
        configuration: {
          properties: {
            token: { type: 'secret', title: 'Token', required: true },
            region: {
              type: 'select',
              title: 'Region',
              options: ['cn', 'us'],
              default: 'cn',
            },
          },
        },
        contributes: {
          skills: ['skills/alpha'],
          commands: [{ name: 'run', title: 'Run', description: 'Run it', entry: 'commands/run.md' }],
          mcpServers: 'mcp.json',
        },
      }),
      'icon.png': bytes('png'),
      'skills/alpha/SKILL.md': skill('alpha', 'Alpha skill', 'category: demo\ntags: a, b\n'),
      'skills/alpha/refs/guide.md': 'guide',
      'commands/run.md': 'do $ARGUMENTS',
      'mcp.json': JSON.stringify(mcp),
      'notes/extra.txt': 'kept',
      '.DS_Store': 'junk',
      '.git/config': 'junk',
      'node_modules/pkg/index.js': 'junk',
    })

    const { package: pkg, sourceKind } = readPluginSource(dir)
    expect(sourceKind).toBe('directory')
    expect(pkg.manifest).toMatchObject({
      id: 'com.example.demo',
      name: 'Demo Plugin',
      version: '1.0.0',
    })
    expect(pkg.capabilities.skills).toEqual([
      { name: 'alpha', namespaced: 'com.example.demo/alpha', description: 'Alpha skill' },
    ])
    expect(pkg.capabilities.commands).toEqual([
      { name: 'run', title: 'Run', description: 'Run it', entry: 'commands/run.md' },
    ])
    expect(pkg.capabilities.mcpServers).toEqual([
      { name: 'api', transport: 'stdio', summary: 'node srv.js', description: 'Demo API' },
    ])
    expect(pkg.hasSecrets).toBe(true)
    expect(pkg.warnings).toEqual([])
    // plugin.json + icon + SKILL.md + refs/guide.md + command + mcp.json + notes = 7
    expect(pkg.fileCount).toBe(7)
    expect(pkg.files.has('notes/extra.txt')).toBe(true)
    expect(pkg.files.has('.DS_Store')).toBe(false)
    expect(pkg.files.has('.git/config')).toBe(false)
    expect(pkg.files.has('node_modules/pkg/index.js')).toBe(false)
    expect(pkg.totalBytes).toBeGreaterThan(0)
    expect(pkg.skills[0]).toMatchObject({
      dir: 'skills/alpha',
      name: 'alpha',
      namespaced: 'com.example.demo/alpha',
      description: 'Alpha skill',
      category: 'demo',
      tags: ['a', 'b'],
    })
    expect(pkg.mcpServers[0]).toMatchObject({ name: 'api', raw: mcp.mcpServers.api })
  })

  it('accepts a minimal plugin with no contributes', () => {
    const dir = makePlugin({ 'plugin.json': pluginJson() })
    const { package: pkg } = readPluginSource(dir)
    expect(pkg.capabilities).toEqual({ skills: [], commands: [], mcpServers: [] })
    expect(pkg.hasSecrets).toBe(false)
    expect(pkg.fileCount).toBe(1)
  })

  it('rejects missing / invalid plugin.json and unsupported schema', () => {
    const noManifest = makePlugin({ 'README.md': 'hi' })
    expect(() => readPluginSource(noManifest)).toThrow(/PLUGIN_ZIP_INVALID/)

    const badJson = makePlugin({ 'plugin.json': '{ nope' })
    expect(() => readPluginSource(badJson)).toThrow(/PLUGIN_MANIFEST_INVALID/)

    const badSchema = makePlugin({ 'plugin.json': pluginJson({ schemaVersion: 2 }) })
    expect(() => readPluginSource(badSchema)).toThrow(/PLUGIN_SCHEMA_UNSUPPORTED/)

    const tools = makePlugin({
      'plugin.json': pluginJson({ contributes: { tools: 'tools.json' } }),
    })
    expect(() => readPluginSource(tools)).toThrow(/PLUGIN_MANIFEST_INVALID/)
  })

  it('validates direct package maps and unsafe root manifest', () => {
    expect(() => validatePluginPackage(new Map())).toThrow(/PLUGIN_ZIP_INVALID/)
    expect(() => validatePluginPackage(new Map(), new Set(['plugin.json']))).toThrow(
      /PLUGIN_PATH_INVALID/,
    )
    const pkg = validatePluginPackage(
      new Map([['plugin.json', bytes(JSON.stringify(manifest()))]]),
    )
    expect(pkg.manifest.id).toBe('com.example.demo')
    expect(pkg.fileCount).toBe(1)
  })
})

describe('contributes validation', () => {
  it('requires declared skill directories to contain a valid SKILL.md', () => {
    const missing = makePlugin({
      'plugin.json': pluginJson({ contributes: { skills: ['skills/alpha'] } }),
    })
    expect(() => readPluginSource(missing)).toThrow(/PLUGIN_FILE_MISSING/)

    const noFrontmatter = makePlugin({
      'plugin.json': pluginJson({ contributes: { skills: ['skills/alpha'] } }),
      'skills/alpha/SKILL.md': '# just markdown',
    })
    expect(() => readPluginSource(noFrontmatter)).toThrow(/SKILL_IMPORT_PARSE/)

    const noDescription = makePlugin({
      'plugin.json': pluginJson({ contributes: { skills: ['skills/alpha'] } }),
      'skills/alpha/SKILL.md': '---\nname: alpha\n---\nbody',
    })
    expect(() => readPluginSource(noDescription)).toThrow(/SKILL_IMPORT_PARSE/)
  })

  it('requires command entry files and caps them at 64 KB', () => {
    const missing = makePlugin({
      'plugin.json': pluginJson({
        contributes: { commands: [{ name: 'run', title: 'Run', entry: 'commands/run.md' }] },
      }),
    })
    expect(() => readPluginSource(missing)).toThrow(/PLUGIN_FILE_MISSING/)

    const tooLarge = makePlugin({
      'plugin.json': pluginJson({
        contributes: { commands: [{ name: 'run', title: 'Run', entry: 'commands/run.md' }] },
      }),
      'commands/run.md': 'x'.repeat(64 * 1024 + 1),
    })
    expect(() => readPluginSource(tooLarge)).toThrow(/PLUGIN_ZIP_TOO_LARGE/)
  })

  it('validates mcpServers files strictly', () => {
    const contributes = { mcpServers: 'mcp.json' }
    const missing = makePlugin({ 'plugin.json': pluginJson({ contributes }) })
    expect(() => readPluginSource(missing)).toThrow(/PLUGIN_FILE_MISSING/)

    const invalidJson = makePlugin({
      'plugin.json': pluginJson({ contributes }),
      'mcp.json': '{ nope',
    })
    expect(() => readPluginSource(invalidJson)).toThrow(/PLUGIN_MANIFEST_INVALID/)

    const wrongShape = makePlugin({
      'plugin.json': pluginJson({ contributes }),
      'mcp.json': JSON.stringify({ servers: { api: { command: 'node' } } }),
    })
    expect(() => readPluginSource(wrongShape)).toThrow(/PLUGIN_MANIFEST_INVALID/)

    const badName = makePlugin({
      'plugin.json': pluginJson({ contributes }),
      'mcp.json': JSON.stringify({ mcpServers: { 'Bad_Name': { command: 'node' } } }),
    })
    expect(() => readPluginSource(badName)).toThrow(/PLUGIN_MANIFEST_INVALID/)

    const tooLongName = makePlugin({
      'plugin.json': pluginJson({ contributes }),
      'mcp.json': JSON.stringify({
        mcpServers: { ['a'.repeat(23)]: { command: 'node' } },
      }),
    })
    expect(() => readPluginSource(tooLongName)).toThrow(/PLUGIN_MANIFEST_INVALID/)

    const badConfig = makePlugin({
      'plugin.json': pluginJson({ contributes }),
      'mcp.json': JSON.stringify({ mcpServers: { api: { transport: 'stdio' } } }),
    })
    expect(() => readPluginSource(badConfig)).toThrow(/PLUGIN_MANIFEST_INVALID/)
  })

  it('warns when mcp servers reference undeclared config keys', () => {
    const dir = makePlugin({
      'plugin.json': pluginJson({ contributes: { mcpServers: 'mcp.json' } }),
      'mcp.json': JSON.stringify({
        mcpServers: {
          api: {
            command: 'node',
            args: ['--token', '${config.token}'],
            env: { REGION: '${config.region}' },
          },
        },
      }),
    })
    const { package: pkg } = readPluginSource(dir)
    expect(pkg.warnings).toEqual(
      expect.arrayContaining([
        expect.stringContaining('config.token'),
        expect.stringContaining('config.region'),
      ]),
    )

    const declared = makePlugin({
      'plugin.json': pluginJson({
        configuration: {
          properties: {
            token: { type: 'secret', title: 'Token' },
            region: { type: 'string', title: 'Region' },
          },
        },
        contributes: { mcpServers: 'mcp.json' },
      }),
      'mcp.json': JSON.stringify({
        mcpServers: {
          api: {
            command: 'node',
            args: ['--token', '${config.token}'],
            env: { REGION: '${config.region}' },
          },
        },
      }),
    })
    expect(readPluginSource(declared).package.warnings).toEqual([])
  })

  it('collects config references across all supported fields', () => {
    const keys = collectMcpConfigReferences({
      command: '${config.commandKey}',
      args: ['--x', '${config.argKey}'],
      env: { A: '${config.envKey}' },
      url: 'https://example.com/${config.urlKey}',
      headers: { Authorization: 'Bearer ${config.headerKey}' },
      cwd: '/tmp/${config.cwdKey}',
    })
    expect(new Set(keys)).toEqual(
      new Set(['commandKey', 'argKey', 'envKey', 'urlKey', 'headerKey', 'cwdKey']),
    )
  })
})

describe('icon handling', () => {
  it('warns when a declared icon is missing', () => {
    const dir = makePlugin({ 'plugin.json': pluginJson({ icon: 'icon.png' }) })
    const { package: pkg } = readPluginSource(dir)
    expect(pkg.warnings).toEqual(['图标文件不存在：icon.png'])
  })

  it('rejects unsupported icon extensions and oversized icons', () => {
    const badExt = makePlugin({
      'plugin.json': pluginJson({ icon: 'icon.gif' }),
      'icon.gif': bytes('gif'),
    })
    expect(() => readPluginSource(badExt)).toThrow(/PLUGIN_MANIFEST_INVALID/)

    const huge = makePlugin({
      'plugin.json': pluginJson({ icon: 'icon.png' }),
      'icon.png': new Uint8Array(512 * 1024 + 1),
    })
    expect(() => readPluginSource(huge)).toThrow(/PLUGIN_ZIP_TOO_LARGE/)

    const ok = makePlugin({
      'plugin.json': pluginJson({ icon: 'assets/icon.webp' }),
      'assets/icon.webp': bytes('webp'),
    })
    expect(readPluginSource(ok).package.warnings).toEqual([])
  })
})

describe('path containment', () => {
  it('rejects skill directories that are symlinks escaping the plugin root', () => {
    const root = makeRoot()
    const outside = join(root, 'outside-skill')
    writeFiles(outside, { 'SKILL.md': skill('evil', 'Outside skill') })
    const plugin = join(root, 'plugin')
    writeFiles(plugin, {
      'plugin.json': pluginJson({ contributes: { skills: ['skills/evil'] } }),
    })
    mkdirSync(join(plugin, 'skills'), { recursive: true })
    symlinkSync(outside, join(plugin, 'skills', 'evil'))
    expect(() => readPluginSource(plugin)).toThrow(/PLUGIN_PATH_INVALID/)
  })

  it('rejects command entries that are symlinks escaping the plugin root', () => {
    const root = makeRoot()
    const outsideFile = join(root, 'outside.md')
    writeFileSync(outsideFile, 'secret outside content')
    const plugin = join(root, 'plugin')
    writeFiles(plugin, {
      'plugin.json': pluginJson({
        contributes: { commands: [{ name: 'run', title: 'Run', entry: 'commands/run.md' }] },
      }),
    })
    mkdirSync(join(plugin, 'commands'), { recursive: true })
    symlinkSync(outsideFile, join(plugin, 'commands', 'run.md'))
    expect(() => readPluginSource(plugin)).toThrow(/PLUGIN_PATH_INVALID/)
  })

  it('ignores unreferenced escaping symlinks during directory import', () => {
    const root = makeRoot()
    const outsideFile = join(root, 'outside.txt')
    writeFileSync(outsideFile, 'outside')
    const plugin = join(root, 'plugin')
    writeFiles(plugin, { 'plugin.json': pluginJson() })
    symlinkSync(outsideFile, join(plugin, 'link.txt'))
    const { package: pkg } = readPluginSource(plugin)
    expect(pkg.files.has('link.txt')).toBe(false)
    expect(pkg.fileCount).toBe(1)
  })
})

describe('isSkippedPluginEntry', () => {
  it('skips build and system artifacts only', () => {
    expect(isSkippedPluginEntry('.DS_Store')).toBe(true)
    expect(isSkippedPluginEntry('.git/config')).toBe(true)
    expect(isSkippedPluginEntry('node_modules/a.js')).toBe(true)
    expect(isSkippedPluginEntry('skills/a/__pycache__/x.pyc')).toBe(true)
    expect(isSkippedPluginEntry('__MACOSX/._plugin.json')).toBe(true)
    expect(isSkippedPluginEntry('.svn/entries')).toBe(true)
    expect(isSkippedPluginEntry('skills/a/scripts/gen.py')).toBe(false)
    expect(isSkippedPluginEntry('notes.md')).toBe(false)
  })
})
