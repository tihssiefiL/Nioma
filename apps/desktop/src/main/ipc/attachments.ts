import { join } from 'node:path'
import { dialog, ipcMain, shell } from 'electron'
import { ATTACHMENT_IPC } from '@nioma/protocol'
import type { AttachmentInfo, AttachmentPreview, FileNode, FilePreview } from '@nioma/protocol'
import type { AttachmentService } from '../services/attachment-service'
import { openInFileManager } from '../services/file-manager'
import {
  buildPageFileUrl,
  registerPageDirectory,
  resolveLocalPageFile,
} from '../services/page-local'
import type { ProjectSessionStore } from '../services/project-session-store'
import { assertSession } from './session-guard'
import { assertInsideGrant } from '../services/workspace'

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

  ipcMain.handle(
    ATTACHMENT_IPC.CREATE_FILE,
    (_event, sessionId: unknown, data: unknown, name: unknown, mimeType: unknown): AttachmentInfo => {
      const id = assertSession(store, sessionId)
      if (typeof data !== 'string') throw new Error('附件数据必须是 base64 字符串')
      return service.createFile(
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

  // 只暴露根目录本身（会话已校验）；读文件仍走 GENERATED_READ 的授权检查。
  ipcMain.handle(ATTACHMENT_IPC.GENERATED_ROOT, (_event, sessionId: unknown): string => {
    return service.generatedRoot(assertSession(store, sessionId))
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

  // 「添加到对话」：渲染层只给项目 id 与项目内相对路径，绝对路径在这里解析，
  // 否则附件导入会变成任意文件读取入口。
  ipcMain.handle(
    ATTACHMENT_IPC.IMPORT_PROJECT_FILE,
    (_event, sessionId: unknown, projectId: unknown, path: unknown): AttachmentInfo[] => {
      const id = assertSession(store, sessionId)
      if (typeof projectId !== 'string' || !projectId) throw new Error('项目 ID 无效')
      const project = store.getProject(projectId)
      if (!project) throw new Error('项目不存在')

      const grant = {
        root: project.root,
        mode: 'read' as const,
        source: 'project' as const,
        grantedAt: project.createdAt,
      }
      const absolute = assertInsideGrant(
        join(project.root, assertText(path, '文件路径无效')),
        [grant],
      ).absolute
      return service.importPaths(id, [absolute])
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.OPEN,
    async (_event, sessionId: unknown, attachmentId: unknown): Promise<void> => {
      const id = assertSession(store, sessionId)
      const path = service.filePathFor(id, assertText(attachmentId, '附件 ID 无效'))
      const message = await shell.openPath(path)
      if (message) throw new Error(message)
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.OPEN_GENERATED,
    async (_event, sessionId: unknown, path: unknown): Promise<void> => {
      const id = assertSession(store, sessionId)
      const absolute = service.generatedFilePath(id, assertText(path, '文件路径无效'))
      const message = await shell.openPath(absolute)
      if (message) throw new Error(message)
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.PAGE_URL,
    (_event, sessionId: unknown, path: unknown): string => {
      const id = assertSession(store, sessionId)
      // 生成文件已由 generatedFilePath 限定在会话生成目录内；再交给同一套
      // 页面解析（扩展名校验 + token 化目录授权），相对 CSS/JS 才能加载。
      const absolute = service.generatedFilePath(id, assertText(path, '文件路径无效'))
      const { htmlPath, directory } = resolveLocalPageFile(absolute)
      return buildPageFileUrl(registerPageDirectory(directory), htmlPath)
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.OPEN_IN_FILE_MANAGER,
    async (_event, sessionId: unknown, attachmentId: unknown): Promise<void> => {
      const id = assertSession(store, sessionId)
      const path = service.filePathFor(id, assertText(attachmentId, '附件 ID 无效'))
      await openInFileManager(path)
    },
  )

  ipcMain.handle(
    ATTACHMENT_IPC.OPEN_GENERATED_IN_FILE_MANAGER,
    async (_event, sessionId: unknown, path: unknown): Promise<void> => {
      const id = assertSession(store, sessionId)
      const absolute = service.generatedFilePath(id, assertText(path, '文件路径无效'))
      await openInFileManager(absolute)
    },
  )
}
