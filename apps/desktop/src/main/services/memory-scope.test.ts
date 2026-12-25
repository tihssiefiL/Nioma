import { describe, expect, it } from 'vitest'
import type { MemoryItem } from '@nioma/protocol'
import {
  canInferMemory,
  canWriteMemory,
  findDuplicateInScope,
  resolveInferenceScope,
  resolveToolWriteScope,
  scopeKindOf,
  viewerOfSession,
  visibleMemories,
  panelMemories,
  isExplicitGlobalPreference,
} from './memory-scope'

function item(partial: Partial<MemoryItem> & { id: string; text: string }): MemoryItem {
  return {
    source: 'inferred',
    confidence: 0.6,
    createdAt: 1,
    updatedAt: 1,
    version: 1,
    ...partial,
  }
}

describe('memory scope visibility', () => {
  const global = item({ id: 'g', text: '称呼我牛马' })
  const projectA = item({ id: 'a', text: '仅项目 A 使用 Bun', projectId: 'A' })
  const projectB = item({ id: 'b', text: '仅项目 B 使用 pnpm', projectId: 'B' })
  const sessionA = item({ id: 'sa', text: '本次只要草稿', sessionId: 'sess-a' })
  const sessionOther = item({ id: 'so', text: '另一会话的话', sessionId: 'sess-other' })
  const legacy = item({ id: 'old', text: '历史全局推断', legacyInferred: true })
  const all = [global, projectA, projectB, sessionA, sessionOther, legacy]

  it('项目只看到全局、本项目与会话自己的条目', () => {
    const visible = visibleMemories(all, { sessionId: 'sess-a', projectId: 'A' })
    expect(visible.map((entry) => entry.id)).toEqual(['g', 'a', 'sa'])
  })

  it('项目 A 的项目记忆不会进入项目 B 的可见范围', () => {
    const visible = visibleMemories(all, { sessionId: 'sess-b', projectId: 'B' })
    expect(visible.map((entry) => entry.id)).toContain('b')
    expect(visible.map((entry) => entry.text)).not.toContain('仅项目 A 使用 Bun')
  })

  it('只带会话身份（普通 Chat / 通用助手）拿不到任何项目私有记忆', () => {
    const visible = visibleMemories(all, { sessionId: 'sess-chat' })
    expect(visible.map((entry) => entry.id)).toEqual(['g'])
    expect(visible.map((entry) => entry.text)).not.toContain('仅项目 A 使用 Bun')
  })

  it('不凭文本中提到的项目名授予其他项目的访问权限', () => {
    // 会话只绑定了项目 A；条目文本里写着「项目 B」也拿不到 B 的条目。
    const visible = visibleMemories(all, { sessionId: 'sess-a', projectId: 'A' })
    expect(visible.some((entry) => entry.projectId === 'B')).toBe(false)
  })

  it('按 全局 → 项目 → 会话 排序，越具体越靠后', () => {
    const visible = visibleMemories(all, { sessionId: 'sess-a', projectId: 'A' })
    expect(visible.map(scopeKindOf)).toEqual(['global', 'project', 'session'])
  })

  it('待确认的历史无作用域推断条目不再进入模型上下文，但面板仍可见', () => {
    const viewer = { sessionId: 'sess-a', projectId: 'A' }
    expect(visibleMemories(all, viewer).some((entry) => entry.id === 'old')).toBe(false)
    expect(panelMemories(all, viewer).some((entry) => entry.id === 'old')).toBe(true)
  })
})

describe('inference scope resolution', () => {
  it('项目会话里的普通规则绑定当前项目', () => {
    expect(resolveInferenceScope('记住：仅项目 A 使用 Bun', { sessionId: 's', projectId: 'A' })).toEqual({
      kind: 'project',
      projectId: 'A',
    })
  })

  it('明确跨项目偏好才进入全局', () => {
    expect(resolveInferenceScope('以后所有项目都用 pnpm', { sessionId: 's', projectId: 'A' })).toEqual({
      kind: 'global',
    })
    expect(resolveInferenceScope('称呼我牛马即可', { sessionId: 's', projectId: 'A' })).toEqual({ kind: 'global' })
    expect(isExplicitGlobalPreference('这个项目用 pnpm')).toBe(false)
  })

  it('提到其他项目名称不会改变写入目标', () => {
    const scope = resolveInferenceScope('记住：项目 B 使用 pnpm', { sessionId: 's', projectId: 'A' })
    expect(scope).toEqual({ kind: 'project', projectId: 'A' })
  })

  it('技术术语「全局安装」与项目限定不被识别为全局偏好', () => {
    expect(isExplicitGlobalPreference('这个项目不要使用全局安装')).toBe(false)
    expect(isExplicitGlobalPreference('仅这个项目使用中文回复')).toBe(false)
    expect(isExplicitGlobalPreference('项目 A 不使用所有项目的默认规则')).toBe(false)
    expect(isExplicitGlobalPreference('所有项目使用中文')).toBe(true)
    expect(isExplicitGlobalPreference('无论哪个项目都用中文回复')).toBe(true)
    expect(resolveInferenceScope('记住：所有项目使用中文', { sessionId: 's', projectId: 'A' })).toEqual({
      kind: 'global',
    })
  })

  it('没有项目绑定时退到当前会话，不自动写入全局', () => {
    expect(resolveInferenceScope('记住：以后都用 bun 跑测试', { sessionId: 's' })).toEqual({
      kind: 'session',
      sessionId: 's',
    })
  })

  it('敏感凭据不进入任何作用域', () => {
    expect(
      resolveInferenceScope('记住：我的 OpenAI key 是 sk-proj-abcdefghijklmnop1234', {
        sessionId: 's',
        projectId: 'A',
      }),
    ).toBeNull()
    expect(resolveInferenceScope('记住：数据库密码是 hunter2', { sessionId: 's' })).toBeNull()
  })

  it('模型工具写入永不产生全局条目', () => {
    expect(resolveToolWriteScope({ sessionId: 's' })).toEqual({ kind: 'session', sessionId: 's' })
    expect(resolveToolWriteScope({ sessionId: 's', projectId: 'A' })).toEqual({
      kind: 'project',
      projectId: 'A',
    })
    expect(resolveToolWriteScope({})).toBeNull()
  })
})

describe('dedupe stays inside the target scope', () => {
  it('项目 A 的同文记忆不阻止项目 B 创建同文项目记忆', () => {
    const items = [item({ id: 'a', text: '用 Bun', projectId: 'A' })]
    expect(findDuplicateInScope(items, { kind: 'project', projectId: 'A' }, '用 Bun')?.id).toBe('a')
    expect(findDuplicateInScope(items, { kind: 'project', projectId: 'B' }, '用 Bun')).toBeUndefined()
    expect(findDuplicateInScope(items, { kind: 'global' }, '用 Bun')).toBeUndefined()
  })

  it('大小写与空白归一化后比较，但不合并不同文本', () => {
    const items = [item({ id: 'a', text: 'Use  Bun', projectId: 'A' })]
    expect(findDuplicateInScope(items, { kind: 'project', projectId: 'A' }, 'use bun')?.id).toBe('a')
    expect(findDuplicateInScope(items, { kind: 'project', projectId: 'A' }, 'use pnpm')).toBeUndefined()
  })
})

describe('session identity', () => {
  it('项目 Agent 会话带项目，Chat 与通用助手不带项目', () => {
    expect(viewerOfSession({ id: 's1', mode: 'agent', projectId: 'A' })).toEqual({
      sessionId: 's1',
      projectId: 'A',
    })
    expect(viewerOfSession({ id: 's2', mode: 'chat', projectId: 'A' })).toEqual({ sessionId: 's2' })
    expect(viewerOfSession({ id: 's3', mode: 'agent', scope: 'general', projectId: 'A' })).toEqual({
      sessionId: 's3',
    })
  })

  it('通用助手不自动推断长期记忆', () => {
    expect(canInferMemory({ mode: 'agent', scope: 'general' })).toBe(false)
    expect(canInferMemory({ mode: 'chat' })).toBe(false)
    expect(canInferMemory({ mode: 'agent', scope: 'project' })).toBe(true)
    expect(canInferMemory({ mode: 'agent', scope: 'project', childWriteScope: 'readonly' })).toBe(false)
  })

  it('只读子会话不能写记忆，可写子会话与普通会话可以', () => {
    expect(canWriteMemory({ childWriteScope: 'readonly' })).toBe(false)
    expect(canWriteMemory({ childWriteScope: 'project-write' })).toBe(true)
    expect(canWriteMemory({})).toBe(true)
    expect(canWriteMemory(undefined)).toBe(false)
  })
})
