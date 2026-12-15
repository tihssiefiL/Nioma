import { describe, expect, it } from 'vitest'
import type { AgentGrant } from '@nioma/protocol'
import {
  READONLY_CHILD_TOOL_DENY,
  childScopeToolPolicy,
  childSendBlockReason,
  readonlyChildToolPolicy,
  restrictGrantsToRead,
  withPlanGateTools,
} from './child-session-policy'

describe('childSendBlockReason', () => {
  it('blocks follow-up instructions on an execution child', () => {
    const reason = childSendBlockReason({ origin: 'child', childWriteScope: 'project-write' })
    expect(reason).toContain('不接受追加指令')
    // 提示要指向可操作的动作，而不是只说「不行」。
    expect(reason).toContain('修改计划并重新确认')
  })

  it('allows follow-ups on a read-only child', () => {
    // 只读专家改不了代码，追问是安全的，用途也真实（「你为什么这么判断」）。
    expect(childSendBlockReason({ origin: 'child', childWriteScope: 'readonly' })).toBeUndefined()
  })

  it('leaves ordinary sessions and forked peers untouched', () => {
    expect(childSendBlockReason({})).toBeUndefined()
    expect(childSendBlockReason({ origin: 'fork' })).toBeUndefined()
    // 老数据没有档位字段：按普通会话处理，不因为缺字段就锁住对话。
    expect(childSendBlockReason({ origin: 'child' })).toBeUndefined()
  })
})

describe('restrictGrantsToRead', () => {
  it('downgrades project write grants but keeps attachment roots writeable', () => {
    const grants: AgentGrant[] = [
      { root: '/project', mode: 'write', source: 'project' },
      { root: '/uploads', mode: 'read', source: 'session-attachment' },
      { root: '/generated', mode: 'write', source: 'session-attachment' },
    ]

    const result = restrictGrantsToRead(grants)
    expect(result[0]).toMatchObject({ root: '/project', mode: 'read' })
    // 上传/生成目录是会话自己的产物目录，与项目写权限无关。
    expect(result[2]).toMatchObject({ root: '/generated', mode: 'write' })
  })

  it('leaves an already read-only project grant unchanged', () => {
    const grants: AgentGrant[] = [{ root: '/project', mode: 'read', source: 'project' }]
    expect(restrictGrantsToRead(grants)[0]?.mode).toBe('read')
  })
})

describe('tool policy', () => {
  it('always strips the write-capable tools for a read-only scope', () => {
    const policy = childScopeToolPolicy('readonly')
    expect(policy?.deny).toEqual(expect.arrayContaining([...READONLY_CHILD_TOOL_DENY]))
    // bash 不检查 grant 的 mode，所以只读必须连命令类工具一起拿掉。
    expect(policy?.deny).toContain('bash')
  })

  it('cannot be talked out of the deny list by the caller', () => {
    const policy = childScopeToolPolicy('readonly', { allow: ['read', 'bash'] })
    expect(policy?.allow).toEqual(['read', 'bash'])
    expect(policy?.deny).toContain('bash')
  })

  it('does not narrow a project-write child beyond what the caller asked', () => {
    expect(childScopeToolPolicy('project-write')).toBeUndefined()
    expect(childScopeToolPolicy('project-write', { deny: ['web_fetch'] })).toEqual({
      deny: ['web_fetch'],
    })
  })

  it('merges caller deny entries with the built-in ones', () => {
    const policy = readonlyChildToolPolicy({ deny: ['web_fetch'] })
    expect(policy.deny).toEqual(expect.arrayContaining(['web_fetch', 'write', 'edit']))
    // 去重：同一项不能出现两次。
    expect(new Set(policy.deny).size).toBe(policy.deny?.length)
  })
})

describe('withPlanGateTools', () => {
  it('injects propose_plan into a plan-declared allow list', () => {
    // 协调者计划里的 allowedTools 从不包含 propose_plan；门禁开着时
    // 缺了它就是死锁。这里就是那次真实故障的形状。
    const policy = withPlanGateTools({ allow: ['read', 'grep', 'write', 'edit', 'bash'] })
    expect(policy?.allow).toContain('propose_plan')
    expect(policy?.allow).toContain('write')
  })

  it('deduplicates when the caller already listed propose_plan', () => {
    const policy = withPlanGateTools({ allow: ['read', 'propose_plan'] })
    expect(policy?.allow?.filter((tool) => tool === 'propose_plan')).toHaveLength(1)
  })

  it('leaves a policy without an allow list untouched', () => {
    // 没有 allow 就没有白名单收窄，propose_plan 本来就注册可见。
    expect(withPlanGateTools(undefined)).toBeUndefined()
    expect(withPlanGateTools({ deny: ['web_fetch'] })).toEqual({ deny: ['web_fetch'] })
  })
})
