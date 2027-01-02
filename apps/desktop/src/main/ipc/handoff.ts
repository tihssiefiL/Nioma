import { HANDOFF_IPC } from '@nioma/protocol'
import type { ProjectHandoffStore } from '../services/project-handoff-store'
import type { CoreIpcRouter } from '../core/ipc-router'

/**
 * 项目转交记录 IPC：只读列出某个会话名下的结构化转交记录。
 *
 * 写入只发生在宿主工具 `project_handoff`（模型经宿主 RPC 请求，主进程补全项目身份），
 * 渲染层不能写也不能改项目 ID。
 */
export function registerHandoffIpc(store: ProjectHandoffStore, router: CoreIpcRouter): void {
  router.handle(HANDOFF_IPC.LIST, (_event, sessionId: unknown) => {
    if (typeof sessionId !== 'string' || !sessionId) return []
    return store.list(sessionId)
  })
}
