import { isAbsolute, join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { pluginMcpServerName } from '@nioma/protocol'
import { readPluginSource } from './import'
import {
  isPluginActiveForRun,
  resolvePluginRunPlan,
  type PluginRunCandidate,
} from './plan'

const roots: string[] = []

function makePlugin(
  id: string,
  files: Record<string, string | Uint8Array>,
  manifestOverrides: Record<string, unknown> = {},
): string {
  const root = mkdtempSync(join(tmpdir(), 'nioma-plugin-plan-'))
  roots.push(root)
  const dir = join(root, 'plugin')
  mkdirSync(dir, { recursive: true })
  const manifest = {
    schemaVersion: 1,
    id,
    name: 'Demo Plugin',
    version: '1.2.3',
    description: 'Demo plugin',
    ...manifestOverrides,
  }
  const all: Record<string, string | Uint8Array> = {
    'plugin.json': JSON.stringify(manifest),
    ...files,
  }
  for (const [rel, content] of Object.entries(all)) {
    const target = join(dir, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  return dir
}

function candidate(
  dir: string,
  overrides: Partial<PluginRunCandidate> = {},
): PluginRunCandidate {
  const pkg = readPluginSource(dir).package
  return {
    id: pkg.manifest.id,
    name: pkg.manifest.name,
    version: pkg.manifest.version,
    enabled: true,
    projects: {},
    status: 'enabled',
    contentDir: dir,
    pkg,
    configValues: {},
    getSecret: () => null,
    ...overrides,
  }
}

function skillMd(name: string, description: string, extra = ''): string {
  return `---\nname: ${name}\ndescription: ${description}\n${extra}---\n\n# Steps\n`
}

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  roots.length = 0
})

describe('resolvePluginRunPlan', () => {
  it('returns an empty plan for chat mode', () => {
    const dir = makePlugin('com.example.demo', {
      'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill'),
      'commands/run.md': 'do it',
    }, {
      contributes: {
        skills: ['skills/alpha'],
        commands: [{ name: 'run', title: 'Run', entry: 'commands/run.md' }],
      },
    })
    const plan = resolvePluginRunPlan(
      { mode: 'chat', projectId: 'p1', sessionPlugins: ['com.example.demo'] },
      [candidate(dir)],
    )
    expect(plan).toEqual({
      plugins: [],
      skills: [],
      mcpServers: [],
      commands: [],
      configs: [],
      warnings: [],
    })
  })

  it('expands skills, commands and resources with namespace metadata', () => {
    const dir = makePlugin(
      'com.example.demo',
      {
        'skills/alpha/SKILL.md': skillMd(
          'alpha',
          'Alpha skill',
          'category: docs\ntags: x, y\n',
        ),
        'skills/alpha/refs/guide.md': 'guide',
        'skills/alpha/refs/.DS_Store': 'junk',
        'skills/alpha/__pycache__/x.pyc': 'junk',
        'skills/alpha/scripts/gen.py': 'print(1)',
        'commands/run.md': 'do $ARGUMENTS',
      },
      {
        name: 'Demo Plugin',
        version: '1.2.3',
        contributes: {
          skills: ['skills/alpha'],
          commands: [{ name: 'run', title: 'Run', description: 'Run it', entry: 'commands/run.md' }],
        },
      },
    )
    const plan = resolvePluginRunPlan({ mode: 'agent' }, [candidate(dir)])
    expect(plan.plugins).toEqual([
      { id: 'com.example.demo', name: 'Demo Plugin', version: '1.2.3' },
    ])
    expect(plan.skills).toHaveLength(1)
    const skill = plan.skills[0]
    expect(skill).toMatchObject({
      name: 'com.example.demo/alpha',
      description: 'Alpha skill',
      location: join(dir, 'skills', 'alpha', 'SKILL.md'),
      source: 'plugin',
      pluginId: 'com.example.demo',
      category: 'docs',
      tags: ['x', 'y'],
      resources: ['refs/guide.md', 'scripts/gen.py'],
    })
    expect(isAbsolute(skill?.location ?? '')).toBe(true)
    expect(plan.commands).toEqual([
      {
        pluginId: 'com.example.demo',
        pluginName: 'Demo Plugin',
        name: 'run',
        title: 'Run',
        description: 'Run it',
        content: 'do $ARGUMENTS',
      },
    ])
    expect(plan.mcpServers).toEqual([])
    expect(plan.warnings).toEqual([])
  })

  it('evaluates global enabled → project override → session plugins', () => {
    const dir = makePlugin('com.example.demo', {
      'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill'),
    }, { contributes: { skills: ['skills/alpha'] } })
    const base = candidate(dir)

    const active = (input: { projectId?: string; sessionPlugins?: string[] }, overrides: Partial<PluginRunCandidate>) =>
      isPluginActiveForRun(input, { ...base, ...overrides })

    expect(active({}, { enabled: true })).toBe(true)
    expect(active({}, { enabled: false })).toBe(false)

    expect(active({ projectId: 'p1' }, { enabled: false, projects: { p1: true } })).toBe(true)
    expect(active({ projectId: 'p1' }, { enabled: true, projects: { p1: false } })).toBe(false)
    // 未覆盖的项目跟随全局
    expect(active({ projectId: 'p2' }, { enabled: true, projects: { p1: false } })).toBe(true)
    expect(active({ projectId: 'p2' }, { enabled: false, projects: { p1: true } })).toBe(false)

    // 会话显式指定即使全局/项目未启用也生效，且优先于项目关闭
    expect(active({ sessionPlugins: ['com.example.demo'] }, { enabled: false })).toBe(true)
    expect(
      active(
        { projectId: 'p1', sessionPlugins: ['com.example.demo'] },
        { enabled: true, projects: { p1: false } },
      ),
    ).toBe(true)

    // 空 projectId 不查覆盖
    expect(active({ projectId: '' }, { enabled: false, projects: { '': true } })).toBe(false)

    const plan = resolvePluginRunPlan(
      { mode: 'agent', projectId: 'p1' },
      [
        candidate(dir, { enabled: true, projects: { p1: false } }),
        candidate(dir, { id: 'com.example.other', enabled: false }),
      ],
    )
    expect(plan.plugins).toEqual([])

    const sessionPlan = resolvePluginRunPlan(
      { mode: 'agent', projectId: 'p1', sessionPlugins: ['com.example.demo', 'missing.id'] },
      [candidate(dir, { enabled: true, projects: { p1: false } })],
    )
    expect(sessionPlan.plugins).toEqual([
      { id: 'com.example.demo', name: 'Demo Plugin', version: '1.2.3' },
    ])
    expect(sessionPlan.skills).toHaveLength(1)
    expect(sessionPlan.warnings).toEqual([])
  })

  it('skips error / incompatible plugins but keeps unconfigured ones', () => {
    const dir = makePlugin('com.example.demo', {
      'skills/alpha/SKILL.md': skillMd('alpha', 'Alpha skill'),
    }, { contributes: { skills: ['skills/alpha'] } })

    expect(
      resolvePluginRunPlan({ mode: 'agent', sessionPlugins: ['com.example.demo'] }, [
        candidate(dir, { status: 'incompatible' }),
      ]),
    ).toEqual({ plugins: [], skills: [], mcpServers: [], commands: [], configs: [], warnings: [] })

    expect(
      resolvePluginRunPlan({ mode: 'agent' }, [candidate(dir, { status: 'error' })]).plugins,
    ).toEqual([])

    const unconfigured = resolvePluginRunPlan({ mode: 'agent' }, [
      candidate(dir, { status: 'unconfigured' }),
    ])
    expect(unconfigured.plugins).toHaveLength(1)
    expect(unconfigured.skills).toHaveLength(1)
  })

  it('substitutes ${config.key} across MCP fields and resolves secrets', () => {
    const mcp = {
      mcpServers: {
        local: {
          command: 'tool-${config.region}',
          args: ['--region', '${config.region}', '--port', '${config.port}', '--tls', '${config.useTls}'],
          env: { API_TOKEN: '${config.token}', REGION: '${config.region}' },
          cwd: '/work/${config.region}',
        },
        remote: {
          type: 'http',
          url: 'https://api.example.com/${config.region}/mcp',
          headers: { Authorization: 'Bearer ${config.token}' },
          enabled: false,
        },
      },
    }
    const dir = makePlugin(
      'com.example.demo',
      { 'mcp.json': JSON.stringify(mcp) },
      {
        configuration: {
          properties: {
            region: { type: 'string', title: 'Region' },
            token: { type: 'secret', title: 'Token', required: true },
            port: { type: 'number', title: 'Port', default: 8080 },
            useTls: { type: 'boolean', title: 'TLS', default: false },
          },
        },
        contributes: { mcpServers: 'mcp.json' },
      },
    )
    const plan = resolvePluginRunPlan({ mode: 'agent' }, [
      candidate(dir, {
        configValues: { region: 'cn', port: 8080, useTls: false },
        getSecret: (key) => (key === 'token' ? 's3cr3t' : null),
      }),
    ])
    expect(plan.warnings).toEqual([])
    expect(plan.mcpServers).toHaveLength(2)

    const localName = pluginMcpServerName('com.example.demo', 'local')
    const remoteName = pluginMcpServerName('com.example.demo', 'remote')
    const local = plan.mcpServers.find((server) => server.name === localName)
    expect(local).toMatchObject({
      name: localName,
      transport: 'stdio',
      command: 'tool-cn',
      args: ['--region', 'cn', '--port', '8080', '--tls', 'false'],
      env: { API_TOKEN: 's3cr3t', REGION: 'cn' },
      cwd: '/work/cn',
      enabled: true,
    })
    const remote = plan.mcpServers.find((server) => server.name === remoteName)
    expect(remote).toMatchObject({
      name: remoteName,
      transport: 'http',
      url: 'https://api.example.com/cn/mcp',
      headers: { Authorization: 'Bearer s3cr3t' },
      enabled: true,
    })
  })

  it('skips MCP servers with missing or undeclared config references and warns', () => {
    const mcp = {
      mcpServers: {
        undeclared: { command: 'node', args: ['--x', '${config.undeclared}'] },
        'missing-secret': { command: 'node', env: { TOKEN: '${config.token}' } },
        'missing-value': { command: 'node', args: ['${config.required}'] },
        'empty-value': { command: 'node', args: ['${config.region}'] },
        ok: { command: 'node', args: ['--ok'] },
      },
    }
    const dir = makePlugin(
      'com.example.demo',
      { 'mcp.json': JSON.stringify(mcp) },
      {
        configuration: {
          properties: {
            token: { type: 'secret', title: 'Token', required: true },
            required: { type: 'string', title: 'Required', required: true },
            region: { type: 'string', title: 'Region' },
          },
        },
        contributes: { mcpServers: 'mcp.json' },
      },
    )
    const plan = resolvePluginRunPlan({ mode: 'agent' }, [
      candidate(dir, {
        status: 'unconfigured',
        configValues: { region: '  ' },
        getSecret: () => null,
      }),
    ])
    expect(plan.plugins).toHaveLength(1)
    expect(plan.mcpServers).toHaveLength(1)
    expect(plan.mcpServers[0]?.name).toBe(pluginMcpServerName('com.example.demo', 'ok'))
    const warnings = plan.warnings.join('\n')
    expect(warnings).toContain('config.undeclared')
    expect(warnings).toContain('config.token')
    expect(warnings).toContain('config.required')
    expect(warnings).toContain('config.region')
    expect(plan.warnings.some((item) => item.includes('未声明'))).toBe(true)
  })

  it('skips duplicate namespaced MCP server names and warns', () => {
    const mcp = JSON.stringify({ mcpServers: { api: { command: 'node' } } })
    const dirA = makePlugin('com.a.b', { 'mcp.json': mcp }, {
      name: 'Plugin A',
      contributes: { mcpServers: 'mcp.json' },
    })
    const dirB = makePlugin('com_a_b', { 'mcp.json': mcp }, {
      name: 'Plugin B',
      contributes: { mcpServers: 'mcp.json' },
    })
    // 两个 id 归一化后是同一个命名空间
    expect(pluginMcpServerName('com.a.b', 'api')).toBe(pluginMcpServerName('com_a_b', 'api'))
    const plan = resolvePluginRunPlan({ mode: 'agent' }, [candidate(dirA), candidate(dirB)])
    expect(plan.mcpServers).toHaveLength(1)
    expect(plan.mcpServers[0]?.name).toBe(pluginMcpServerName('com.a.b', 'api'))
    expect(plan.warnings.some((item) => item.includes('冲突'))).toBe(true)
  })

  it('exposes non-secret config values with titles in the plan', () => {
    const dir = makePlugin('com.example.demo', { 'README.md': 'demo' }, {
      configuration: {
        properties: {
          days: { type: 'number', title: '统计天数', default: 7 },
          language: {
            type: 'select',
            title: '输出语言',
            options: ['中文', 'English'],
            default: '中文',
          },
          token: { type: 'secret', title: 'Token', required: true },
          verbose: { type: 'boolean', title: '详细输出', default: false },
        },
      },
    })
    const plan = resolvePluginRunPlan({ mode: 'agent' }, [
      candidate(dir, {
        configValues: { days: 14, language: 'English', verbose: false },
        getSecret: (key) => (key === 'token' ? 's3cret' : null),
      }),
    ])
    expect(plan.configs).toEqual([
      {
        pluginId: 'com.example.demo',
        pluginName: 'Demo Plugin',
        entries: [
          { key: 'days', title: '统计天数', value: 14 },
          { key: 'language', title: '输出语言', value: 'English' },
          { key: 'verbose', title: '详细输出', value: false },
        ],
      },
    ])
    // secret 永远不进入运行计划的配置摘要。
    expect(JSON.stringify(plan.configs)).not.toContain('s3cret')
  })

  it('omits config summary for inactive plugins and blank values', () => {
    const dir = makePlugin('com.example.demo', { 'README.md': 'demo' }, {
      configuration: { properties: { note: { type: 'string', title: '备注' } } },
    })
    expect(
      resolvePluginRunPlan({ mode: 'agent' }, [candidate(dir, { configValues: { note: '  ' } })])
        .configs,
    ).toEqual([])
    expect(
      resolvePluginRunPlan({ mode: 'agent' }, [candidate(dir, { enabled: false })]).configs,
    ).toEqual([])
  })
})
