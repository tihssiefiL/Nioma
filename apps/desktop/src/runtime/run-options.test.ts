import { describe, expect, it } from 'vitest'
import type { RuntimePayloadMap } from '@nioma/protocol'
import { buildRunOptions, withCommandAllowlistPolicy } from './run-options'

/** A payload with every optional field set, so a dropped field is visible. */
function fullPayload(): RuntimePayloadMap['startRun'] {
  return {
    interactive: true,
    verification: ['bun test'],
    sessionId: 's-1',
    input: '你好',
    channel: { provider: 'openai', baseUrl: 'https://x', modelId: 'm-1', apiKey: 'k' },
    grants: [{ root: '/project', mode: 'read', source: 'project' }],
    mode: 'agent',
    mcp: { mode: 'auto', servers: [], toolEntries: [], registrations: [] } as never,
    planApproval: false,
    executionRecord: {
      recordTimeline: true,
      requestBodies: false,
      responseBodies: false,
      toolDetails: false,
      redactSensitive: true,
    },
    rolePrompt: '你是前端专家',
    toolPolicy: { allow: ['read'], deny: ['bash'] },
    commandAllowlist: ['bun run test'],
    piStartLeafId: 'leaf-1',
    piStartBeforeIndex: 3,
  }
}

describe('buildRunOptions', () => {
  it('carries every payload field through', () => {
    const options = buildRunOptions(fullPayload())

    expect(options.interactive).toBe(true)
    expect(options.verification).toEqual(['bun test'])
    expect(options.grants).toHaveLength(1)
    expect(options.mode).toBe('agent')
    expect(options.executionRecord).toEqual({
      recordTimeline: true,
      requestBodies: false,
      responseBodies: false,
      toolDetails: false,
      redactSensitive: true,
    })
    expect(options.rolePrompt).toBe('你是前端专家')
    expect(options.toolPolicy).toEqual({ allow: ['read'], deny: ['bash'] })
    // 验收子会话的命令白名单同样必须被带走：漏抄一行不会报错，只会让
    // 「只放行申报命令」变成一句空话。
    expect(options.commandAllowlist).toEqual(['bun run test'])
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
    expect(options.commandAllowlist).toBeUndefined()
    expect(options.planApproval).toBeUndefined()
    expect(options.executionRecord).toBeUndefined()
  })
})

/**
 * 命令白名单必须连持久 shell 一起收窄：`shell_run` 不经 bash 的 exec 校验，
 * 留着它等于给模型一条「换个工具就能跑任意命令」的绕过路径。
 */
describe('withCommandAllowlistPolicy', () => {
  it('denies the persistent shell tools once an allowlist is active', () => {
    const policy = withCommandAllowlistPolicy({ allow: ['read', 'bash'] }, ['bun run test'])
    expect(policy?.deny).toEqual(expect.arrayContaining(['shell_run', 'shell_reset']))
    // 原有的 allow 收窄不能被覆盖掉。
    expect(policy?.allow).toEqual(['read', 'bash'])
  })

  it('keeps existing deny entries and does not duplicate them', () => {
    const policy = withCommandAllowlistPolicy({ deny: ['write', 'shell_run'] }, ['bun run test'])
    expect(policy?.deny).toEqual(['write', 'shell_run', 'shell_reset'])
  })

  it('leaves the policy untouched when no allowlist is set', () => {
    const original = { allow: ['read'] }
    expect(withCommandAllowlistPolicy(original, undefined)).toBe(original)
    expect(withCommandAllowlistPolicy(original, [])).toBe(original)
    expect(withCommandAllowlistPolicy(undefined, undefined)).toBeUndefined()
  })

  it('creates a policy when the host supplied none', () => {
    expect(withCommandAllowlistPolicy(undefined, ['bun run test'])?.deny).toEqual([
      'shell_run',
      'shell_reset',
    ])
  })
})
