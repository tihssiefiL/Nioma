import { describeError, isLibraryEntryKind, isLibraryScopeKind } from '@nioma/protocol'
import type {
  LibraryEntry,
  LibraryEntrySummary,
  LibraryMaterializeInput,
  LibraryMaterializeResult,
  LibraryPreviewInput,
  LibraryPreviewResult,
  LibrarySaveInput,
  LibraryScopeRef,
  TaskRun,
  TaskRunStatus,
} from '@nioma/protocol'
import { LIBRARY_IPC } from '@nioma/protocol'
import type { LibraryService } from '../services/library-service'
import type { CoreIpcRouter } from '../core/ipc-router'

type ScopeInput = LibraryScopeRef & { projectId?: string }

function assertObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(describeError('LIBRARY_RUN_INVALID', what))
  }
  return value as Record<string, unknown>
}

function assertScope(input: Record<string, unknown>): ScopeInput {
  if (!isLibraryScopeKind(input.scope)) throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
  const projectId = typeof input.projectId === 'string' ? input.projectId : undefined
  if (input.scope === 'project' && !projectId) throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
  return { scope: input.scope, ...(projectId ? { projectId } : {}) }
}

function assertId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.length > 128) {
    throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND', label))
  }
  return value
}

function assertKind(value: unknown) {
  if (!isLibraryEntryKind(value)) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND', '条目类型无效'))
  return value
}

function assertSaveInput(value: unknown): LibrarySaveInput {
  const input = assertObject(value, '保存参数无效')
  assertKind(input.kind)
  assertScope(input)
  if (typeof input.body !== 'string') throw new Error(describeError('LIBRARY_REF_INVALID', '正文无效'))
  return value as LibrarySaveInput
}

type LibraryBroadcast = (payload: { projectId?: string }) => void

export function registerLibraryIpc(
  service: LibraryService,
  router: CoreIpcRouter,
  broadcast: LibraryBroadcast = () => {},
): void {
  const changed = (projectId?: string): void => {
    broadcast(projectId ? { projectId } : {})
  }

  router.handle(LIBRARY_IPC.LIST, (_event, raw: unknown): LibraryEntrySummary[] => {
    const input = assertObject(raw, '列表参数无效')
    const scope = assertScope(input)
    const kind = input.kind === undefined ? undefined : assertKind(input.kind)
    const query = typeof input.query === 'string' ? input.query : undefined
    return service.list({
      ...(kind ? { kind } : {}),
      scope: scope.scope,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      ...(query !== undefined ? { query } : {}),
    })
  })

  router.handle(LIBRARY_IPC.GET, (_event, raw: unknown): LibraryEntry => {
    const input = assertObject(raw, '读取参数无效')
    const scope = assertScope(input)
    return service.get({
      kind: assertKind(input.kind),
      scope: scope.scope,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      id: assertId(input.id, '条目 ID 无效'),
    })
  })

  router.handle(LIBRARY_IPC.SAVE, (_event, raw: unknown): LibraryEntry => {
    const input = assertSaveInput(raw)
    const entry = service.save(input)
    changed(entry.projectId)
    return entry
  })

  router.handle(LIBRARY_IPC.REMOVE, (_event, raw: unknown): void => {
    const input = assertObject(raw, '删除参数无效')
    const scope = assertScope(input)
    service.remove({
      kind: assertKind(input.kind),
      scope: scope.scope,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      id: assertId(input.id, '条目 ID 无效'),
    })
    changed(scope.projectId)
  })

  router.handle(LIBRARY_IPC.RESTORE, (_event, raw: unknown): LibraryEntry => {
    const input = assertObject(raw, '恢复参数无效')
    if (typeof input.projectId !== 'string' || !input.projectId) {
      throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
    }
    const entry = service.restore({
      projectId: input.projectId,
      id: assertId(input.id, '条目 ID 无效'),
    })
    changed(input.projectId)
    return entry
  })

  router.handle(LIBRARY_IPC.SET_PINNED, (_event, raw: unknown): void => {
    const input = assertObject(raw, '置顶参数无效')
    const scope = assertScope(input)
    service.setPinned({
      kind: assertKind(input.kind),
      scope: scope.scope,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      id: assertId(input.id, '条目 ID 无效'),
      pinned: input.pinned === true,
    })
    changed(scope.projectId)
  })

  router.handle(LIBRARY_IPC.SET_DONE, (_event, raw: unknown): LibraryEntry => {
    const input = assertObject(raw, '完成状态参数无效')
    if (typeof input.projectId !== 'string' || !input.projectId) {
      throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
    }
    const entry = service.setDone({
      projectId: input.projectId,
      id: assertId(input.id, '条目 ID 无效'),
      done: input.done === true,
    })
    changed(input.projectId)
    return entry
  })

  router.handle(LIBRARY_IPC.REORDER, (_event, raw: unknown): void => {
    const input = assertObject(raw, '排序参数无效')
    if (typeof input.projectId !== 'string' || !input.projectId) {
      throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
    }
    if (!Array.isArray(input.ids) || !input.ids.every((id) => typeof id === 'string')) {
      throw new Error(describeError('LIBRARY_RUN_INVALID'))
    }
    service.reorder({ projectId: input.projectId, ids: input.ids as string[] })
    changed(input.projectId)
  })

  router.handle(LIBRARY_IPC.PREVIEW_ASSET, (_event, raw: unknown): LibraryPreviewResult => {
    const input = assertObject(raw, '预览参数无效')
    const scope = assertScope(input)
    return service.previewAsset({
      kind: assertKind(input.kind),
      scope: scope.scope,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      entryId: assertId(input.entryId, '条目 ID 无效'),
      assetId: assertId(input.assetId, '资源 ID 无效'),
    } as LibraryPreviewInput)
  })

  router.handle(LIBRARY_IPC.MATERIALIZE, (_event, raw: unknown): LibraryMaterializeResult => {
    const input = assertObject(raw, '插入参数无效')
    const scope = assertScope(input)
    if (typeof input.sessionId !== 'string' || !input.sessionId) {
      throw new Error(describeError('LIBRARY_RUN_INVALID', '目标会话无效'))
    }
    if (input.targetMode !== 'agent' && input.targetMode !== 'chat') {
      throw new Error(describeError('LIBRARY_RUN_INVALID', '目标模式无效'))
    }
    return service.materialize({
      id: assertId(input.id, '条目 ID 无效'),
      kind: assertKind(input.kind),
      scope: scope.scope,
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
      sessionId: input.sessionId,
      targetMode: input.targetMode,
      ...(typeof input.targetProjectId === 'string' ? { targetProjectId: input.targetProjectId } : {}),
      ...(Array.isArray(input.removeRefs) && input.removeRefs.every((ref) => typeof ref === 'string')
        ? { removeRefs: input.removeRefs as string[] }
        : {}),
    } satisfies LibraryMaterializeInput)
  })

  router.handle(LIBRARY_IPC.START_RUN, (_event, raw: unknown): TaskRun => {
    const input = assertObject(raw, '启动参数无效')
    if (typeof input.projectId !== 'string' || !input.projectId) {
      throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
    }
    return service.startRun({
      projectId: input.projectId,
      taskId: assertId(input.taskId, '任务 ID 无效'),
      requestId: assertId(input.requestId, '请求 ID 无效'),
    })
  })

  router.handle(LIBRARY_IPC.FINISH_RUN, (_event, raw: unknown): TaskRun => {
    const input = assertObject(raw, '执行记录参数无效')
    if (typeof input.projectId !== 'string' || !input.projectId) {
      throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
    }
    const status = input.status as TaskRunStatus
    return service.finishRun({
      projectId: input.projectId,
      taskId: assertId(input.taskId, '任务 ID 无效'),
      runId: assertId(input.runId, '执行记录 ID 无效'),
      status,
      ...(typeof input.sessionId === 'string' ? { sessionId: input.sessionId } : {}),
      ...(typeof input.turnId === 'string' ? { turnId: input.turnId } : {}),
      ...(typeof input.error === 'string' ? { error: input.error } : {}),
    })
  })
}
