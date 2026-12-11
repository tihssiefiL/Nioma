import { describe, expect, it } from 'vitest'
import type { RuntimePayloadMap } from '@nioma/protocol'
import { buildRunOptions } from './run-options'

/** A payload with every optional field set, so a dropped field is visible. */
function fullPayload(): RuntimePayloadMap['startRun'] {
  return {
    sessionId: 's-1',
    input: '你好',
    channel: { provider: 'openai', baseUrl: 'https://x', modelId: 'm-1', apiKey: 'k' },
    grants: [{ root: '/project', mode: 'read', source: 'project' }],
    mode: 'agent',
    mcp: { mode: 'auto', servers: [], toolEntries: [], registrations: [] } as never,
    planApproval: false,
    rolePrompt: '你是前端专家',
    toolPolicy: { allow: ['read'], deny: ['bash'] },
    piStartLeafId: 'leaf-1',
    piStartBeforeIndex: 3,
  }
}

describe('buildRunOptions', () => {
  it('carries every payload field through', () => {
    const options = buildRunOptions(fullPayload())

    expect(options.grants).toHaveLength(1)
    expect(options.mode).toBe('agent')
    expect(options.rolePrompt).toBe('你是前端专家')
    expect(options.toolPolicy).toEqual({ allow: ['read'], deny: ['bash'] })
    expect(options.piStartLeafId).toBe('leaf-1')
    expect(options.piStartBeforeIndex).toBe(3)
  })

  it('keeps an explicit false planApproval instead of collapsing it to undefined', () => {
    // 这一条是回归测试：门禁曾经因为字段没被抄过去而整段失效，而 `false`
    // 与 `undefined` 的区分正是「用户选了不用再问」与「宿主没说」的分界。
    expect(buildRunOptions({ ...fullPayload(), planApproval: false }).planApproval).toBe(false)
    expect(buildRunOptions({ ...fullPayload(), planApproval: true }).planApproval).toBe(true)
  })

  it('leaves absent optional fields undefined', () => {
    const options = buildRunOptions({
      sessionId: 's-2',
      input: 'hi',
      channel: { provider: 'openai', baseUrl: 'https://x', modelId: 'm-1', apiKey: 'k' },
      grants: [],
    })

    expect(options.rolePrompt).toBeUndefined()
    expect(options.toolPolicy).toBeUndefined()
    expect(options.planApproval).toBeUndefined()
  })
})
