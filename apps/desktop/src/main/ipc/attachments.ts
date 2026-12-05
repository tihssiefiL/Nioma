import { dialog, ipcMain } from 'electron'
import { ATTACHMENT_IPC } from '@nioma/protocol'
import type { AttachmentInfo, AttachmentPreview, FileNode, FilePreview } from '@nioma/protocol'
import type { AttachmentService } from '../services/attachment-service'
import type { ProjectSessionStore } from '../services/project-session-store'

function assertSession(store: ProjectSessionStore, value: unknown): string {
  if (typeof value !== 'string' || !value) throw new Error('会话 ID 无效')
  if (!store.getSession(value)) throw new Error('会话不存在，请刷新会话列表')
  return value
}

function assertText(value: unknown, message: string): string {
  if (typeof value !== 'string' || !value) throw new Error(message)
  return value
}

/**
 * Renderer APIs carry session/attachment ids only. Source paths come from the
 * native picker in this process; accepting renderer-supplied paths would turn
 * an attachment import into an arbitrary file-read primitive.
 */
export function registerAttachmentIpc(
  service: AttachmentService,
  store: ProjectSessionStore,
): void {
  ipcMain.handle(
    ATTACHMENT_IPC.PICK,
    async (_event, sessionId: unknown): Promise<AttachmentInfo[]> => {
      const id = assertSession(store, sessionId)
      const result = await dialog.showOpenDialog({
        title: '添加本轮附件',
        buttonLabel: '添加',
        properties: ['openFile', 'multiSelections'],
      })
      if (result.canceled || result.filePaths.length === 0) return []
      return service.importPaths(id, result.filePaths)
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.CREATE_TEXT,
    (_event, sessionId: unknown, text: unknown): AttachmentInfo => {
      const id = assertSession(store, sessionId)
      if (typeof text !== 'string') throw new Error('粘贴文本必须是字符串')
      return service.createText(id, text)
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.CREATE_IMAGE,
    (_event, sessionId: unknown, data: unknown, name: unknown, mimeType: unknown): AttachmentInfo => {
      const id = assertSession(store, sessionId)
      if (typeof data !== 'string') throw new Error('图片数据必须是 base64 字符串')
      return service.createImage(
        id,
        data,
        typeof name === 'string' ? name : undefined,
        typeof mimeType === 'string' && mimeType ? mimeType : undefined,
      )
    },
  )

  ipcMain.handle(ATTACHMENT_IPC.LIST, (_event, sessionId: unknown): AttachmentInfo[] => {
    return service.list(assertSession(store, sessionId))
  })

  ipcMain.handle(
    ATTACHMENT_IPC.PREVIEW,
    (_event, sessionId: unknown, attachmentId: unknown): AttachmentPreview => {
      const id = assertSession(store, sessionId)
      return service.preview(id, assertText(attachmentId, '附件 ID 无效'))
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.REMOVE,
    (_event, sessionId: unknown, attachmentId: unknown): void => {
      const id = assertSession(store, sessionId)
      service.remove(id, assertText(attachmentId, '附件 ID 无效'))
    },
  )

  ipcMain.handle(ATTACHMENT_IPC.GENERATED_TREE, (_event, sessionId: unknown): FileNode[] => {
    return service.generatedTree(assertSession(store, sessionId))
  })

  ipcMain.handle(
    ATTACHMENT_IPC.GENERATED_READ,
    (_event, sessionId: unknown, path: unknown): FilePreview => {
      const id = assertSession(store, sessionId)
      return service.readGenerated(id, assertText(path, '文件路径无效'))
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.REMOVE_GENERATED,
    (_event, sessionId: unknown, path: unknown): void => {
      const id = assertSession(store, sessionId)
      service.removeGenerated(id, assertText(path, '文件路径无效'))
    },
  )
}
