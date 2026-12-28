/**
 * 记忆工具（memory_list / memory_add / memory_update / memory_delete）的宿主实现。
 *
 * 从 index.ts 抽出来是为了能直接单测权限层：模型能看到、改到、删到哪些条目，
 * 全部由主进程依据可信会话记录判定，而不是由工具参数决定。
 */

import type { ChildWriteScope, HostRequest, MemoryItem, SessionMode, SessionScope } from '@nioma/protocol'
import { containsSensitiveSecret } from './memory-infer'
import {
  canWriteMemory,
  findMemoryDuplicate,
  sameScope,
  scopeFields,
  viewerOfSession,
  visibleMemories,
} from './memory-scope'
import type { MemoryStore } from './memory-store'
import {
  deriveTurnMemoryCeiling,
  narrowerCeiling,
  writeScopeForCeiling,
  type MemoryRunResolution,
  type MemoryWriteCeiling,
} from './memory-turn-policy'

/** 同时取本轮上限与文本自身限定的更窄者；任一缺失时用另一个，都没有则 undefined。 */
function combineCeilings(
  a: MemoryWriteCeiling | undefined,
  b: MemoryWriteCeiling | undefined,
): MemoryWriteCeiling | undefined {
  if (a && b) return narrowerCeiling(a, b)
  return a ?? b
}

/** 无效运行请求的拒绝文案；沿用既有记忆权限文案以保持诊断分类。 */
function invalidRunMessage(method: 'add' | 'update' | 'remove'): string {
  const action = method === 'add' ? '写入' : method === 'update' ? '修改' : '删除'
  return `本轮运行已结束或无效，不能${action}长期记忆`
}

export type MemoryToolRequest = Extract<
  HostRequest,
  { method: 'memoryList' | 'memoryAdd' | 'memoryUpdate' | 'memoryRemove' }
>

export interface MemoryHostDeps {
  memory: MemoryStore
  /** 按会话 ID 读取可信会话记录；null 表示找不到会话。 */
  session: (sessionId: string) =>
    | {
        id: string
        mode: SessionMode
        projectId?: string
        scope?: SessionScope
        childWriteScope?: ChildWriteScope
        workerTaskId?: string
      }
    | undefined
  /** 记忆被工具改动后通知渲染层刷新面板。 */
  notify: (id: string) => void
  /**
   * 本轮（runId）由主进程推导的记忆写入上限（显式状态）。
   *
   * 第五轮 P0：不再用 `undefined` 同时表示「没有 runId」与「runId 无效」。
   * 缺省 resolver 时：显式 runId 一律视为无效（拒绝写入）；没有 runId 视为
   * 旧路径兼容调用（沿用默认范围，永不写全局）。
   */
  resolveRun?: (sessionId: string, runId: string | undefined) => MemoryRunResolution
}

export function createMemoryHostHandler(deps: MemoryHostDeps): (request: MemoryToolRequest) => unknown {
  const { memory } = deps
  return (request) => {
    const session = deps.session(request.payload.sessionId)
    if (!session) throw new Error('会话不存在')
    // 可信身份只从会话记录推导：模型无法指定项目或会话，只能读写当前会话绑定
    // 范围内允许的记忆。只读子会话只能读，不能通过记忆工具绕过写入限制。
    const viewer = viewerOfSession(session)
    const canWrite = canWriteMemory(session)
    const visible = (): MemoryItem[] => visibleMemories(memory.all(), viewer)
    // 本轮写入上限（按 runId 绑定，由主进程在 send() 时推导；模型无法伪造）。
    // 第五轮 P0：显式 runId 必须先验证仍然有效；无效 / 已结束 / 跨会话 / 过期 /
    // 容量淘汰 / 省略但会话仍有活跃运行，都拒绝写入（不退恢复到更宽的默认范围）。
    // memoryList 是只读且只返回可信 viewer 可见的条目，不依赖运行上限，不阻断。
    const resolveRun = (): MemoryRunResolution => {
      if (deps.resolveRun) return deps.resolveRun(session.id, request.payload.runId)
      return request.payload.runId
        ? { status: 'invalid', reason: 'unknown' }
        : { status: 'missing' }
    }
    const runCeilingOf = (method: 'add' | 'update' | 'remove'): MemoryWriteCeiling | undefined => {
      const resolution = resolveRun()
      if (resolution.status === 'invalid') throw new Error(invalidRunMessage(method))
      return resolution.status === 'valid' ? resolution.ceiling : undefined
    }
    const denyMessageFor = (ceiling: MemoryWriteCeiling | undefined): string | null =>
      ceiling === 'deny'
        ? '本轮用户要求不保存长期记忆（仅本次任务 / 明确不要记住），模型不能写入记忆'
        : null
    const writableTarget = (ceiling: MemoryWriteCeiling | undefined, id: string): MemoryItem | undefined => {
      const scope = canWrite ? writeScopeForCeiling(ceiling, viewer) : null
      return scope ? visible().find((item) => item.id === id && sameScope(item, scope)) : undefined
    }
    /** 本轮上限与文本自身限定的更窄者：add 与 update 共用同一作用域约束。 */
    const ceilingForText = (
      runCeiling: MemoryWriteCeiling | undefined,
      text: string,
    ): MemoryWriteCeiling | undefined =>
      combineCeilings(runCeiling, text ? deriveTurnMemoryCeiling(text, viewer) : undefined)

    const ensureEnabled = (action: string): void => {
      if (!memory.isEnabled()) throw new Error(`长期记忆功能已禁用，不能${action}`)
    }

    switch (request.method) {
      case 'memoryList':
        if (!memory.isEnabled()) return { items: [] }
        return { items: visible() }
      case 'memoryAdd': {
        ensureEnabled('写入记忆')
        if (!canWrite) throw new Error('当前会话不能写入长期记忆（只读子会话与后台任务不写入）')
        const runCeiling = runCeilingOf('add')
        const text = request.payload.text.trim()
        // 模型传入的文本自身若明确写了「仅本会话 / 仅本轮 / 不要记住」，即使没有本轮上限
        // 记录也绝不据此扩大到项目；有本轮上限时取两者更窄者（文本检查只是补充下界）。
        const ceiling = ceilingForText(runCeiling, text)
        const denyMessage = denyMessageFor(ceiling)
        if (denyMessage) throw new Error(denyMessage)
        const writableScope = canWrite ? writeScopeForCeiling(ceiling, viewer) : null
        if (!text) throw new Error('记忆内容不能为空')
        if (containsSensitiveSecret(text)) throw new Error('内容包含敏感信息，不能保存为长期记忆')
        // 模型写入只进本轮允许的最大范围（项目会话默认当前项目，会话限定只写
        // 当前会话），永远不会写出全局条目。
        const target = writableScope
        if (!target) throw new Error('当前会话没有可写入的记忆范围')
        // 去重只在目标作用域内（同参 / 仅省略会话限定词的同义文本都视为已存在）：
        // 不重复新建，也不扩大范围、不增加版本。
        const duplicate = findMemoryDuplicate(memory.all(), target, text)
        if (duplicate) return { item: duplicate, duplicated: true }
        const item = memory.add({ text, source: 'inferred', ...scopeFields(target) })
        deps.notify(item.id)
        return { item }
      }
      case 'memoryUpdate': {
        ensureEnabled('修改记忆')
        if (!canWrite) throw new Error('当前会话不能修改长期记忆（只读子会话与后台任务不写入）')
        const runCeiling = runCeilingOf('update')
        const text = request.payload.text.trim()
        // 第五轮 P0-2：与 memory_add 收敛到同一作用域校验——新文本自身声明「仅本会话 /
        // 仅本轮 / 不要记住」时，即使本轮上限更宽也不能把该文本写进项目条目；
        // 于是判定可写目标时取本轮上限与文本限定的更窄者。
        const ceiling = ceilingForText(runCeiling, text)
        const denyMessage = denyMessageFor(ceiling)
        if (denyMessage) throw new Error(denyMessage)
        if (!text) throw new Error('记忆内容不能为空')
        if (containsSensitiveSecret(text)) throw new Error('内容包含敏感信息，不能保存为长期记忆')
        // 只能改当前可写作用域内的条目：其他项目、其他会话、全局记忆，以及
        // 本轮上限之外（如会话限定本轮里的项目条目）都不可改。改写不改变条目原作用域。
        const target = writableTarget(ceiling, request.payload.id)
        if (!target) throw new Error('记忆条目不存在')
        const item = memory.update(target.id, { text })
        deps.notify(item.id)
        return { item }
      }
      case 'memoryRemove': {
        ensureEnabled('删除记忆')
        if (!canWrite) throw new Error('当前会话不能删除长期记忆（只读子会话与后台任务不写入）')
        const runCeiling = runCeilingOf('remove')
        const denyMessage = denyMessageFor(runCeiling)
        if (denyMessage) throw new Error(denyMessage)
        // 只能删除当前可写作用域内的条目：全局记忆与其他作用域条目不在此列。
        const target = writableTarget(runCeiling, request.payload.id)
        if (!target) return { removed: false }
        memory.remove(target.id)
        deps.notify(target.id)
        return { removed: true }
      }
    }
  }
}
