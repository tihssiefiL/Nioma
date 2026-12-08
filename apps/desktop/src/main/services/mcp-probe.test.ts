import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { McpServerConfig } from '@nioma/protocol'
import { buildProbeTransport, expandEnvRefs } from './mcp-probe'

describe('expandEnvRefs', () => {
  it('replaces known variables and leaves other text alone', () => {
    expect(expandEnvRefs('Bearer ${TOKEN}', { TOKEN: 'abc' })).toEqual({
      value: 'Bearer abc',
      missing: [],
    })
    expect(expandEnvRefs('no refs', {})).toEqual({ value: 'no refs', missing: [] })
  })

  it('reports undefined variables and substitutes an empty string', () => {
    expect(expandEnvRefs('${A}-${B}', { A: '1' })).toEqual({ value: '1-', missing: ['B'] })
  })

  it('ignores shell-style references it does not support', () => {
    expect(expandEnvRefs('$TOKEN ${1BAD}', { TOKEN: 'x' })).toEqual({
      value: '$TOKEN ${1BAD}',
      missing: [],
    })
  })
})

describe('buildProbeTransport', () => {
  const stdio: McpServerConfig = {
    name: 'memory',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '${PACKAGE}'],
    env: { TOKEN: '${TOKEN}' },
    cwd: 'sub/dir',
  }

  it('expands stdio fields and resolves cwd against the session directory', () => {
    const plan = buildProbeTransport(stdio, { cwd: '/work', env: { PACKAGE: 'server', TOKEN: 't' } })

    expect(plan.spec).toEqual({
      kind: 'stdio',
      command: 'npx',
      args: ['-y', 'server'],
      cwd: resolve('/work', 'sub/dir'),
      env: { TOKEN: 't' },
    })
    expect(plan.warnings).toEqual([])
  })

  it('warns about unset variables and unsupported command substitution', () => {
    const plan = buildProbeTransport(
      { ...stdio, command: '!which npx' },
      { cwd: '/work', env: {} },
    )

    expect(plan.spec.command).toBe('!which npx')
    expect(plan.warnings.join('\n')).toContain('!命令替换')
    expect(plan.warnings.join('\n')).toContain('PACKAGE')
    expect(plan.warnings.join('\n')).toContain('TOKEN')
  })

  it('expands header references for HTTP servers', () => {
    const plan = buildProbeTransport(
      {
        name: 'docs',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer ${TOKEN}', 'X-Missing': '${NOPE}' },
      },
      { env: { TOKEN: 'abc' } },
    )

    expect(plan.spec).toEqual({
      kind: 'http',
      url: 'https://example.com/mcp',
      headers: { Authorization: 'Bearer abc', 'X-Missing': '' },
    })
    expect(plan.warnings.join('\n')).toContain('NOPE')
  })

  it('expands a bare home directory in the command', () => {
    const plan = buildProbeTransport(
      { name: 'local', transport: 'stdio', command: '~/bin/server' },
      { env: {} },
    )
    expect(plan.spec.command).toBe(join(homedir(), 'bin/server'))
  })
})
