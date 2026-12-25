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
  findDuplicateInScope,
  resolveToolWriteScope,
  sameScope,
  scopeFields,
  viewerOfSession,
  visibleMemories,
} from './memory-scope'
import type { MemoryStore } from './memory-store'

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
    // 可见 ≠ 可管理：模型工具只能改 / 删当前会话的**可写作用域**（项目或本会话）内的条目。
    // 全局记忆对项目会话可见，但模型不能用 memory_update / memory_delete 改写它
    // （项目里的纠正应写项目级覆盖，不得扩大授权去改跨项目规则）。
    const writableScope = resolveToolWriteScope(viewer)
    const writableTarget = (id: string): MemoryItem | undefined =>
      writableScope
        ? visible().find((item) => item.id === id && sameScope(item, writableScope))
        : undefined

    switch (request.method) {
      case 'memoryList':
        return { items: visible() }
      case 'memoryAdd': {
        if (!canWrite) throw new Error('当前会话不能写入长期记忆（只读子会话与后台任务不写入）')
        const text = request.payload.text.trim()
        if (!text) throw new Error('记忆内容不能为空')
        if (containsSensitiveSecret(text)) throw new Error('内容包含敏感信息，不能保存为长期记忆')
        // 模型写入只进当前项目或当前会话，永远不会写出全局条目。
        const target = resolveToolWriteScope(viewer)
        if (!target) throw new Error('当前会话没有可写入的记忆范围')
        // 去重只在目标作用域内：其他项目的同文记忆不阻止当前项目保存。
        const duplicate = findDuplicateInScope(memory.all(), target, text)
        if (duplicate) return { item: duplicate, duplicated: true }
        const item = memory.add({ text, source: 'inferred', ...scopeFields(target) })
        deps.notify(item.id)
        return { item }
      }
      case 'memoryUpdate': {
        if (!canWrite) throw new Error('当前会话不能修改长期记忆（只读子会话与后台任务不写入）')
        const text = request.payload.text.trim()
        if (!text) throw new Error('记忆内容不能为空')
        if (containsSensitiveSecret(text)) throw new Error('内容包含敏感信息，不能保存为长期记忆')
        // 只能改当前可写作用域内的条目：其他项目、其他会话与全局记忆都不可改。
        const target = writableTarget(request.payload.id)
        if (!target) throw new Error('记忆条目不存在')
        const item = memory.update(target.id, { text })
        deps.notify(item.id)
        return { item }
      }
      case 'memoryRemove': {
        if (!canWrite) throw new Error('当前会话不能删除长期记忆（只读子会话与后台任务不写入）')
        // 只能删除当前可写作用域内的条目：全局记忆与其他作用域条目不在此列。
        const target = writableTarget(request.payload.id)
        if (!target) return { removed: false }
        memory.remove(target.id)
        deps.notify(target.id)
        return { removed: true }
      }
    }
  }
}
