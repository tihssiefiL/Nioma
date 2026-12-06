import { describe, expect, it } from 'vitest'
import type { McpServerConfig } from '@nioma/protocol'
import {
  defaultMcpChoiceFor,
  isMcpChoiceEqual,
  mcpActiveServerNames,
  mcpTriggerLabel,
  withMcpServerToggled,
} from './mcp-choice'

const servers: McpServerConfig[] = [
  { name: 'memory', transport: 'stdio', command: 'npx' },
  { name: 'docs', transport: 'http', url: 'https://example.com/mcp' },
]

describe('defaultMcpChoiceFor', () => {
  it('turns MCP on for agent sessions and off for chat', () => {
    expect(defaultMcpChoiceFor('agent')).toEqual({ mode: 'auto' })
    expect(defaultMcpChoiceFor('chat')).toEqual({ mode: 'off' })
  })
})

describe('mcpTriggerLabel', () => {
  it('labels the three states', () => {
    expect(mcpTriggerLabel({ mode: 'off' }, servers)).toBe('MCP 关')
    expect(mcpTriggerLabel({ mode: 'auto' }, servers)).toBe('MCP 自动')
    expect(mcpTriggerLabel({ mode: 'picked', servers: ['memory', 'docs'] }, servers)).toBe('MCP · 2')
  })

  it('does not count servers that were removed', () => {
    expect(mcpTriggerLabel({ mode: 'picked', servers: ['gone'] }, servers)).toBe('MCP 未选')
    expect(mcpTriggerLabel({ mode: 'picked', servers: ['memory', 'gone'] }, servers)).toBe('MCP · 1')
  })
})

describe('mcpActiveServerNames', () => {
  it('only resolves for picked choices', () => {
    expect(mcpActiveServerNames({ mode: 'auto' }, servers)).toEqual([])
    expect(mcpActiveServerNames({ mode: 'picked', servers: ['gone', 'memory'] }, servers)).toEqual([
      'memory',
    ])
  })
})

describe('withMcpServerToggled', () => {
  it('starts a picked list from auto when the first box is ticked', () => {
    expect(withMcpServerToggled({ mode: 'auto' }, 'memory', true)).toEqual({
      mode: 'picked',
      servers: ['memory'],
    })
  })

  it('adds and removes inside an existing pick', () => {
    const picked = { mode: 'picked' as const, servers: ['memory'] }
    expect(withMcpServerToggled(picked, 'docs', true)).toEqual({
      mode: 'picked',
      servers: ['memory', 'docs'],
    })
    expect(withMcpServerToggled(picked, 'memory', false)).toEqual({ mode: 'auto' })
  })

  it('falls back to auto when the last box is cleared', () => {
    expect(withMcpServerToggled({ mode: 'picked', servers: ['memory'] }, 'memory', false)).toEqual({
      mode: 'auto',
    })
  })
})

describe('isMcpChoiceEqual', () => {
  it('compares picked lists without order', () => {
    expect(
      isMcpChoiceEqual(
        { mode: 'picked', servers: ['a', 'b'] },
        { mode: 'picked', servers: ['b', 'a'] },
      ),
    ).toBe(true)
    expect(
      isMcpChoiceEqual({ mode: 'picked', servers: ['a'] }, { mode: 'picked', servers: ['b'] }),
    ).toBe(false)
    expect(isMcpChoiceEqual({ mode: 'auto' }, { mode: 'off' })).toBe(false)
    expect(isMcpChoiceEqual({ mode: 'auto' }, { mode: 'auto' })).toBe(true)
  })
})
