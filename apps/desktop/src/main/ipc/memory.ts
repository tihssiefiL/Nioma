import { MEMORY_IPC } from '@nioma/protocol'
import type { MemoryInput, MemoryItem, MemorySource } from '@nioma/protocol'
import type { MemoryStore } from '../services/memory-store'
import type { CoreIpcRouter } from '../core/ipc-router'
import { containsSensitiveSecret } from '../services/memory-infer'
import { isVisibleToPanel, panelMemories, type MemoryViewer } from '../services/memory-scope'

export interface MemoryIpcOptions {
  /** 传输无关路由（Electron/Headless 注入）。 */
  router: CoreIpcRouter
  /**
   * 主进程按会话记录解析可信身份（项目绑定只认会话里保存的 projectId）。
   * 渲染进程传来的 projectId 只是它自己的声明，不作为授权依据。
   */
  resolveViewer?: (sessionId: string) => MemoryViewer | undefined
  /** 记忆发生变更（含启用/禁用切换）后通知渲染层刷新。 */
  onChanged?: () => void
}

function validateId(value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('记忆 ID 无效')
  return value
}

/**
 * 记忆管理界面（设置页「长期记忆」与会话侧栏「记忆」）的 IPC。
 *
 * 两个入口的权限不同：
 * - 带 sessionId：只看到并可操作该会话可见范围的条目（全局 + 绑定项目 + 本会话），
 *   项目范围写入只认主进程推导出的会话绑定；
 * - 不带 sessionId（设置页的全局管理）：用户主动管理自己的记忆，可看到并修改、
 *   删除任意条目，但新建只能写全局，且不能把条目移到别的项目。
 */
export function registerMemoryIpc(store: MemoryStore, options: MemoryIpcOptions): void {
  const router = options.router
  const resolveViewer = (sessionId: unknown): MemoryViewer | undefined => {
    if (typeof sessionId !== 'string' || !sessionId) return undefined
    return options.resolveViewer?.(sessionId) ?? { sessionId }
  }

  const notify = (): void => options.onChanged?.()

  router.handle(MEMORY_IPC.STATUS, (): { enabled: boolean } => ({ enabled: store.isEnabled() }))

  router.handle(MEMORY_IPC.SET_ENABLED, (_event, enabled: unknown): { enabled: boolean } => {
    if (typeof enabled !== 'boolean') throw new Error('启用状态无效')
    store.setEnabled(enabled)
    notify()
    return { enabled: store.isEnabled() }
  })

  router.handle(MEMORY_IPC.LIST, (_event, sessionId?: unknown): MemoryItem[] => {
    const viewer = resolveViewer(sessionId)
    // 设置页的长期记忆管理：用户主动管理自身记忆时看到全部条目。
    if (!viewer) return store.all()
    return panelMemories(store.all(), viewer)
  })

  router.handle(MEMORY_IPC.ADD, (_event, input: unknown): MemoryItem => {
    if (typeof input !== 'object' || input === null) throw new Error('记忆参数无效')
    const payload = input as MemoryInput
    const text = typeof payload.text === 'string' ? payload.text.trim() : ''
    if (!text) throw new Error('记忆内容不能为空')

    const source: MemorySource = payload.source === 'inferred' ? 'inferred' : 'user'
    if (source !== 'user' && containsSensitiveSecret(text)) {
      throw new Error('内容包含敏感信息，不能保存为长期记忆')
    }
    const confidence = typeof payload.confidence === 'number' ? payload.confidence : undefined
    const viewer = resolveViewer(payload.sessionId)
    const requested = payload.scope ?? (payload.projectId ? 'project' : payload.sessionId ? 'session' : 'global')

    if (requested === 'session') {
      if (!viewer?.sessionId) throw new Error('缺少会话，无法写入会话记忆')
      const item = store.add({ text, source, ...(confidence !== undefined ? { confidence } : {}), sessionId: viewer.sessionId })
      notify()
      return item
    }
    if (requested === 'project') {
      if (!viewer?.projectId) throw new Error('当前会话未绑定项目，无法写入项目记忆')
      if (payload.projectId && payload.projectId !== viewer.projectId) {
        throw new Error('无权写入该项目的记忆')
      }
      const item = store.add({ text, source, ...(confidence !== undefined ? { confidence } : {}), projectId: viewer.projectId })
      notify()
      return item
    }
    // 全局：用户在记忆面板里显式选择的跨项目范围。
    const item = store.add({ text, source, ...(confidence !== undefined ? { confidence } : {}) })
    notify()
    return item
  })

  router.handle(
    MEMORY_IPC.UPDATE,
    (_event, id: unknown, patch: unknown, sessionId?: unknown): MemoryItem => {
      const itemId = validateId(id)
      if (typeof patch !== 'object' || patch === null) throw new Error('更新参数无效')
      const raw = patch as Record<string, unknown>

      const all = store.all()
      const item = all.find((entry) => entry.id === itemId)
      if (!item) throw new Error('记忆条目不存在')
      const viewer = resolveViewer(sessionId)
      if (viewer && !isVisibleToPanel(item, viewer)) throw new Error('记忆条目不存在')

      const next: Partial<
        Pick<
          MemoryItem,
          'text' | 'source' | 'confidence' | 'projectId' | 'legacyInferred' | 'disabled' | 'needsConfirmation'
        >
      > & { confirmed?: boolean } = {}
      if (raw.text !== undefined) {
        if (typeof raw.text !== 'string' || !raw.text.trim()) throw new Error('记忆内容不能为空')
        next.text = raw.text
      }
      if (raw.source !== undefined) {
        if (raw.source !== 'user' && raw.source !== 'inferred') throw new Error('记忆来源无效')
        next.source = raw.source
      }
      if (raw.confidence !== undefined) {
        if (typeof raw.confidence !== 'number') throw new Error('置信度无效')
        next.confidence = raw.confidence
      }
      if (raw.legacyInferred !== undefined) {
        if (typeof raw.legacyInferred !== 'boolean') throw new Error('记忆范围确认参数无效')
        next.legacyInferred = raw.legacyInferred
      }
      if (raw.projectId !== undefined) {
        if (typeof raw.projectId !== 'string') throw new Error('记忆范围无效')
        // 只能把条目归到当前会话绑定的项目；空字符串表示移回全局。
        if (raw.projectId && raw.projectId !== viewer?.projectId) {
          throw new Error('无权将记忆移动到该项目')
        }
        next.projectId = raw.projectId
      }
      if (raw.disabled !== undefined) {
        if (typeof raw.disabled !== 'boolean') throw new Error('停用参数无效')
        next.disabled = raw.disabled
      }
      if (raw.needsConfirmation !== undefined) {
        if (typeof raw.needsConfirmation !== 'boolean') throw new Error('冲突确认参数无效')
        next.needsConfirmation = raw.needsConfirmation
      }
      // 面板编辑/确认属于当前用户的明确指令：记录确认时间，触发冲突收敛。
      if (
        raw.text !== undefined ||
        raw.legacyInferred === false ||
        raw.needsConfirmation === false ||
        raw.projectId !== undefined
      ) {
        next.confirmed = true
      }

      const updated = store.update(itemId, next)
      notify()
      return updated
    },
  )

  router.handle(MEMORY_IPC.REMOVE, (_event, id: unknown, sessionId?: unknown): void => {
    const itemId = validateId(id)
    const item = store.all().find((entry) => entry.id === itemId)
    if (!item) return
    const viewer = resolveViewer(sessionId)
    if (viewer && !isVisibleToPanel(item, viewer)) throw new Error('记忆条目不存在')
    store.remove(itemId)
    notify()
  })
}
