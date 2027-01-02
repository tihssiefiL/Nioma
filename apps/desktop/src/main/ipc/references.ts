import { REFERENCE_IPC, describeError } from '@nioma/protocol'
import type { FilePreview, ReferenceTreeEntry, SessionReference } from '@nioma/protocol'
import { openInFileManager } from '../services/file-manager'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs, PlatformOpener } from '../core/platform'
import type { ProjectSessionStore } from '../services/project-session-store'
import type { ReferenceService } from '../services/reference-service'
import { assertSession } from './session-guard'

/**
 * 会话路径引用的 IPC。
 *
 * 两条入场路径的信任级别不同：
 * - `PICK` 的路径来自主进程原生选择器，渲染层只拿到结果；
 * - `ADD_PATHS` 的路径来自渲染层的 `webUtils.getPathForFile`，必须由
 *   `ReferenceService.addPaths` 全量校验（realpath、类型、根目录、上限）。
 */
export function registerReferenceIpc(
  service: ReferenceService,
  store: ProjectSessionStore,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  opener: PlatformOpener,
): void {
  router.handle(
    REFERENCE_IPC.LIST,
    (_event, sessionId: unknown): SessionReference[] => service.list(assertSession(store, sessionId)),
  )

  router.handle(
    REFERENCE_IPC.PICK,
    async (_event, sessionId: unknown): Promise<SessionReference[]> => {
      const id = assertSession(store, sessionId)
      const result = await dialogs.showOpenDialog({
        title: '引用文件或文件夹',
        buttonLabel: '引用',
        properties: ['openFile', 'openDirectory', 'multiSelections'],
      })
      if (result.canceled || result.filePaths.length === 0) return service.list(id)
      return service.addPaths(id, result.filePaths)
    },
  )

  router.handle(
    REFERENCE_IPC.ADD_PATHS,
    (_event, sessionId: unknown, paths: unknown): SessionReference[] => {
      const id = assertSession(store, sessionId)
      if (!Array.isArray(paths)) throw new Error(describeError('REFERENCE_NO_LOCAL_PATH'))
      return service.addPaths(id, paths)
    },
  )

  router.handle(
    REFERENCE_IPC.REMOVE,
    (_event, sessionId: unknown, referenceId: unknown): SessionReference[] => {
      const id = assertSession(store, sessionId)
      if (typeof referenceId !== 'string' || !referenceId) throw new Error('引用 ID 无效')
      return service.remove(id, referenceId)
    },
  )

  router.handle(
    REFERENCE_IPC.TREE,
    (_event, sessionId: unknown, referenceId: unknown, subPath: unknown): ReferenceTreeEntry[] => {
      const id = assertSession(store, sessionId)
      if (typeof referenceId !== 'string' || !referenceId) throw new Error('引用 ID 无效')
      const path = typeof subPath === 'string' ? subPath : ''
      return service.tree(id, referenceId, path)
    },
  )

  router.handle(
    REFERENCE_IPC.PREVIEW,
    (_event, sessionId: unknown, referenceId: unknown, subPath: unknown): FilePreview => {
      const id = assertSession(store, sessionId)
      if (typeof referenceId !== 'string' || !referenceId) throw new Error('引用 ID 无效')
      const path = typeof subPath === 'string' ? subPath : ''
      return service.preview(id, referenceId, path)
    },
  )

  router.handle(
    REFERENCE_IPC.OPEN_IN_FILE_MANAGER,
    async (
      _event,
      sessionId: unknown,
      referenceId: unknown,
      subPath: unknown,
    ): Promise<void> => {
      const id = assertSession(store, sessionId)
      if (typeof referenceId !== 'string' || !referenceId) throw new Error('引用 ID 无效')
      const path = typeof subPath === 'string' ? subPath : ''
      await openInFileManager(service.absolutePath(id, referenceId, path), opener)
    },
  )
}
