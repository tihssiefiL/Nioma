import { describe, expect, it } from 'vitest'
import {
  buildMcpConfig,
  createEmptyMcpForm,
  entriesFromRecord,
  entriesToRecord,
  formFromServer,
  normalizeArgs,
} from './mcp-form'

describe('entriesFromRecord', () => {
  it('keeps insertion order and turns each pair into a row', () => {
    expect(entriesFromRecord({ TOKEN: '${TOKEN}', MODE: 'fast' })).toEqual([
      { key: 'TOKEN', value: '${TOKEN}' },
      { key: 'MODE', value: 'fast' },
    ])
    expect(entriesFromRecord(undefined)).toEqual([])
  })
})

describe('entriesToRecord', () => {
  it('drops blank rows the editor leaves behind', () => {
    expect(
      entriesToRecord(
        [
          { key: 'TOKEN', value: 'abc' },
          { key: '', value: '' },
          { key: '  ', value: '   ' },
        ],
        '环境变量',
      ),
    ).toEqual({ TOKEN: 'abc' })
  })

  it('keeps an empty value and trims both sides', () => {
    expect(entriesToRecord([{ key: ' MODE ', value: ' fast ' }], '环境变量')).toEqual({
      MODE: 'fast',
    })
    expect(entriesToRecord([{ key: 'EMPTY', value: '' }], '环境变量')).toEqual({ EMPTY: '' })
  })

  it('names the row that has a value but no key', () => {
    expect(() =>
      entriesToRecord([{ key: '', value: 'orphan' }], '环境变量'),
    ).toThrow('第 1 行缺少名称')
  })

  it('refuses keys with spaces or an equals sign', () => {
    expect(() => entriesToRecord([{ key: 'A B', value: '1' }], 'Header ')).toThrow('不能包含空格或等号')
    expect(() => entriesToRecord([{ key: 'A=B', value: '1' }], 'Header ')).toThrow('不能包含空格或等号')
  })

  it('refuses a duplicate key instead of overwriting it', () => {
    expect(() =>
      entriesToRecord(
        [
          { key: 'TOKEN', value: '1' },
          { key: 'TOKEN', value: '2' },
        ],
        '环境变量',
      ),
    ).toThrow('重复')
  })
})

describe('normalizeArgs', () => {
  it('trims and drops blank arguments', () => {
    expect(normalizeArgs([' -y ', '', '  ', 'server-memory'])).toEqual(['-y', 'server-memory'])
  })
})

describe('form <-> config', () => {
  it('builds a stdio config from the structured rows', () => {
    const form = {
      ...createEmptyMcpForm(),
      name: ' memory ',
      command: ' npx ',
      args: ['-y', 'server-memory'],
      cwd: ' /tmp ',
      env: [{ key: 'TOKEN', value: '${TOKEN}' }],
      description: ' 记忆 ',
      timeout: '30',
    }

    expect(buildMcpConfig(form)).toEqual({
      name: 'memory',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server-memory'],
      cwd: '/tmp',
      env: { TOKEN: '${TOKEN}' },
      description: '记忆',
      enabled: true,
      timeout: 30,
    })
  })

  it('builds an HTTP config and drops empty optional groups', () => {
    const config = buildMcpConfig({
      ...createEmptyMcpForm(),
      name: 'docs',
      transport: 'http',
      url: ' https://example.com/mcp ',
      timeout: '',
      enabled: false,
    })

    expect(config).toEqual({
      name: 'docs',
      transport: 'http',
      url: 'https://example.com/mcp',
      enabled: false,
    })
  })

  it('rejects a non-numeric timeout', () => {
    expect(() => buildMcpConfig({ ...createEmptyMcpForm(), name: 'x', timeout: 'abc' })).toThrow(
      '数字',
    )
  })

  it('round-trips a saved server through the form', () => {
    const config = {
      name: 'memory',
      transport: 'stdio' as const,
      command: 'npx',
      args: ['-y', 'server-memory'],
      env: { TOKEN: '${TOKEN}' },
      description: '记忆',
      enabled: true,
      timeout: 30,
    }

    const form = formFromServer(config)
    expect(form.original).toBe('memory')
    expect(form.args).toEqual(['-y', 'server-memory'])
    expect(form.env).toEqual([{ key: 'TOKEN', value: '${TOKEN}' }])
    expect(buildMcpConfig(form)).toEqual({
      name: 'memory',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'server-memory'],
      env: { TOKEN: '${TOKEN}' },
      description: '记忆',
      enabled: true,
      timeout: 30,
    })
  })
})
