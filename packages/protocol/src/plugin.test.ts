import { describe, expect, it } from 'vitest'
import {
  describePluginPermissions,
  emptyPluginRunPlan,
  isNiomaVersionCompatible,
  isSafePluginPath,
  parsePluginCommandInvocation,
  parsePluginManifest,
  pluginMcpServerName,
  pluginNamespace,
  pluginSkillName,
  renderPluginCommandText,
} from './plugin'

function baseManifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    id: 'com.example.demo',
    name: '示例插件',
    version: '1.0.0',
    description: '一个示例插件',
    ...overrides,
  }
}

describe('parsePluginManifest', () => {
  it('accepts a minimal manifest and normalizes optional fields', () => {
    const manifest = parsePluginManifest(
      baseManifest({
        author: { name: 'Nioma', url: 'https://example.com' },
        keywords: [' git ', 'review'],
        engines: { nioma: '>=0.1.0' },
        contributes: {
          skills: ['skills/code-review'],
          commands: [{ name: 'review', title: '审查代码', entry: 'commands/review.md' }],
          mcpServers: 'mcp/servers.json',
        },
        permissions: { workspace: ['write', 'read'], network: ['API.GitHub.com'] },
        configuration: {
          properties: {
            token: { type: 'secret', title: 'Token', required: true },
            days: { type: 'number', title: '天数', default: 7 },
            language: { type: 'select', title: '语言', options: ['中文', 'English'], default: '中文' },
          },
        },
      }),
    )
    expect(manifest.id).toBe('com.example.demo')
    expect(manifest.keywords).toEqual(['git', 'review'])
    expect(manifest.permissions?.workspace).toEqual(['read', 'write'])
    expect(manifest.permissions?.network).toEqual(['api.github.com'])
    expect(manifest.contributes?.commands?.[0]?.entry).toBe('commands/review.md')
    expect(manifest.configuration?.properties.days?.default).toBe(7)
    // 未声明的可选字段不出现（干净副本）。
    expect(manifest.icon).toBeUndefined()
  })

  it('accepts an optional defaultEnabled boolean and rejects other types', () => {
    expect(parsePluginManifest(baseManifest({ defaultEnabled: false })).defaultEnabled).toBe(false)
    expect(parsePluginManifest(baseManifest({ defaultEnabled: true })).defaultEnabled).toBe(true)
    expect(parsePluginManifest(baseManifest()).defaultEnabled).toBeUndefined()
    expect(() => parsePluginManifest(baseManifest({ defaultEnabled: 'no' }))).toThrow(
      /PLUGIN_MANIFEST_INVALID/,
    )
  })

  it('rejects unsupported schemaVersion with its own error code', () => {
    expect(() => parsePluginManifest(baseManifest({ schemaVersion: 2 }))).toThrow(
      /PLUGIN_SCHEMA_UNSUPPORTED/,
    )
  })

  it('rejects malformed identity, version and description fields', () => {
    expect(() => parsePluginManifest(baseManifest({ id: 'Bad ID' }))).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() => parsePluginManifest(baseManifest({ id: 'ab' }))).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() => parsePluginManifest(baseManifest({ version: '1.0' }))).toThrow(
      /PLUGIN_MANIFEST_INVALID/,
    )
    expect(() => parsePluginManifest(baseManifest({ description: '   ' }))).toThrow(
      /PLUGIN_MANIFEST_INVALID/,
    )
    expect(() => parsePluginManifest(null)).toThrow(/PLUGIN_MANIFEST_INVALID/)
  })

  it('rejects unsupported capabilities and unsafe paths', () => {
    expect(() => parsePluginManifest(baseManifest({ contributes: { tools: 'tools/index.js' } }))).toThrow(
      /PLUGIN_MANIFEST_INVALID/,
    )
    expect(() => parsePluginManifest(baseManifest({ contributes: { views: 'ui/index.html' } }))).toThrow(
      /PLUGIN_MANIFEST_INVALID/,
    )
    expect(() =>
      parsePluginManifest(baseManifest({ contributes: { skills: ['../escape'] } })),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() =>
      parsePluginManifest(baseManifest({ icon: '/etc/passwd' })),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
  })

  it('rejects unknown permission keys, bad networks and bad config declarations', () => {
    expect(() =>
      parsePluginManifest(baseManifest({ permissions: { shell: true } })),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() =>
      parsePluginManifest(baseManifest({ permissions: { network: ['not a domain'] } })),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() =>
      parsePluginManifest(
        baseManifest({ configuration: { properties: { x: { type: 'json', title: 'X' } } } }),
      ),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() =>
      parsePluginManifest(
        baseManifest({
          configuration: { properties: { s: { type: 'secret', title: 'S', default: 'x' } } },
        }),
      ),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() =>
      parsePluginManifest(
        baseManifest({
          configuration: {
            properties: { lang: { type: 'select', title: 'L', options: ['a'], default: 'b' } },
          },
        }),
      ),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
  })

  it('rejects duplicate or invalid command names and unsupported engines ranges', () => {
    expect(() =>
      parsePluginManifest(
        baseManifest({
          contributes: {
            commands: [
              { name: 'review', title: 'A', entry: 'commands/a.md' },
              { name: 'review', title: 'B', entry: 'commands/b.md' },
            ],
          },
        }),
      ),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() =>
      parsePluginManifest(
        baseManifest({ contributes: { commands: [{ name: 'Bad Name', title: 'A', entry: 'a.md' }] } }),
      ),
    ).toThrow(/PLUGIN_MANIFEST_INVALID/)
    expect(() => parsePluginManifest(baseManifest({ engines: { nioma: '^1.0.0' } }))).toThrow(
      /PLUGIN_MANIFEST_INVALID/,
    )
  })
})

describe('isSafePluginPath', () => {
  it('accepts relative paths and rejects traversal or absolute paths', () => {
    expect(isSafePluginPath('skills/code-review')).toBe(true)
    expect(isSafePluginPath('skills/../evil')).toBe(false)
    expect(isSafePluginPath('/abs/path')).toBe(false)
    expect(isSafePluginPath('C:/win')).toBe(false)
    expect(isSafePluginPath('a\\b')).toBe(false)
    expect(isSafePluginPath('')).toBe(false)
  })
})

describe('namespacing', () => {
  it('keeps short namespaces stable and hashes long ids', () => {
    // 短 id：直接使用清洗后的 slug（总长 ≤ 16）。
    expect(pluginNamespace('com.a.b')).toBe('plugin_com_a_b')
    // 长 id：截断 + 4 位哈希，长度封顶 16，保证拼接服务器名后 ≤ 40。
    const long = pluginNamespace('com.example.very-long-plugin-identifier')
    expect(long).toHaveLength(16)
    expect(long).toMatch(/^[a-z0-9_]+$/)
    // 确定性：同一 id 永远得到同样的命名空间。
    expect(pluginNamespace('com.example.very-long-plugin-identifier')).toBe(long)
    // 长 id 用哈希后缀区分，不会撞到同一个截断结果。
    expect(pluginNamespace('com.example.very-long-plugin-identifier-2')).not.toBe(long)
  })

  it('namespaces MCP servers and skills under plugin identity', () => {
    const server = pluginMcpServerName('com.nioma.github', 'issues')
    expect(pluginNamespace('com.nioma.github')).toMatch(/^plugin_com__[a-z0-9]{4}$/)
    expect(server).toBe(`${pluginNamespace('com.nioma.github')}__issues`)
    expect(server.length).toBeLessThanOrEqual(40)
    expect(server).toMatch(/^[a-z0-9][a-z0-9_-]*$/)
    expect(pluginSkillName('com.nioma.github', 'code-review')).toBe('com.nioma.github/code-review')
  })
})

describe('command rendering and parsing', () => {
  it('replaces $ARGUMENTS and appends args when no placeholder exists', () => {
    expect(renderPluginCommandText('审查 $ARGUMENTS 的改动', 'src/a.ts')).toBe('审查 src/a.ts 的改动')
    expect(renderPluginCommandText('生成周报', '最近 7 天')).toBe('生成周报\n\n最近 7 天')
    expect(renderPluginCommandText('生成周报', '   ')).toBe('生成周报')
  })

  it('parses /name invocations and ignores other inputs', () => {
    expect(parsePluginCommandInvocation('/weekly')).toEqual({ name: 'weekly', args: '' })
    expect(parsePluginCommandInvocation('/review src/a.ts')).toEqual({
      name: 'review',
      args: 'src/a.ts',
    })
    expect(parsePluginCommandInvocation(' /weekly 最近 7 天 ')).toEqual({
      name: 'weekly',
      args: '最近 7 天',
    })
    expect(parsePluginCommandInvocation('/etc/hosts')).toBeNull()
    expect(parsePluginCommandInvocation('查看 /etc/hosts')).toBeNull()
    expect(parsePluginCommandInvocation('/')).toBeNull()
    expect(parsePluginCommandInvocation('普通消息')).toBeNull()
  })
})

describe('compatibility and permissions', () => {
  it('checks engines.nioma as >=x.y.z', () => {
    expect(isNiomaVersionCompatible(undefined, '0.1.8')).toBe(true)
    expect(isNiomaVersionCompatible({ nioma: '>=0.1.0' }, '0.1.8')).toBe(true)
    expect(isNiomaVersionCompatible({ nioma: '>=1.0.0' }, '0.1.8')).toBe(false)
    expect(isNiomaVersionCompatible({ nioma: '>=0.2.0' }, '0.1.8')).toBe(false)
    expect(isNiomaVersionCompatible({ nioma: '=> bad' }, '0.1.8')).toBe(false)
  })

  it('describes declared permissions for previews', () => {
    expect(describePluginPermissions(undefined)).toEqual([])
    expect(
      describePluginPermissions({ workspace: ['read', 'write'], network: ['api.github.com'] }),
    ).toEqual([
      { kind: 'read', label: '读取项目文件' },
      { kind: 'write', label: '写入项目文件' },
      { kind: 'network', label: '访问外部网络', detail: 'api.github.com' },
    ])
  })
})

describe('emptyPluginRunPlan', () => {
  it('returns fresh empty collections', () => {
    const plan = emptyPluginRunPlan()
    expect(plan).toEqual({ plugins: [], skills: [], mcpServers: [], commands: [], configs: [], warnings: [] })
    expect(emptyPluginRunPlan()).not.toBe(plan)
  })
})
