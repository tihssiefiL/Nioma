import { lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ATTACHMENT_IPC } from '@nioma/protocol'
import type { AttachmentInfo, AttachmentPreview, FileNode, FilePreview } from '@nioma/protocol'
import type { AttachmentService } from '../services/attachment-service'
import { openInFileManager } from '../services/file-manager'
import type { CoreIpcHandler, CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs, PlatformOpener } from '../core/platform'
import {
  buildPageFileUrl,
  registerPageDirectory,
  resolveLocalPageFile,
} from '../services/page-local'
import type { ProjectSessionStore } from '../services/project-session-store'
import { assertSession } from './session-guard'
import { resolveWorkspacePath } from '../services/project-workspace'

export interface ClipboardReadItem {
  types: string[]
  getType(type: string): Promise<unknown>
}

export interface AttachmentIpcDeps {
  dialogs: PlatformDialogs
  opener: Pick<PlatformOpener, 'openPath' | 'showItemInFolder'>
  readClipboard: () => Promise<ClipboardReadItem[]>
  toPng: (bytes: Buffer, mime: string) => Buffer
}

function assertText(value: unknown, message: string): string {
  if (typeof value !== 'string' || !value) throw new Error(message)
  return value
}

/** 从系统剪贴板的 file: URI（text/uri-list、file-url 等格式）里提取本地路径。 */
async function clipboardFilePaths(deps: AttachmentIpcDeps): Promise<string[]> {
  const paths: string[] = []
  const seen = new Set<string>()
  const add = (value: string) => {
    const uri = value.trim()
    if (!uri.startsWith('file:')) return
    try {
      const path = fileURLToPath(uri)
      if (!path || seen.has(path)) return
      seen.add(path)
      paths.push(path)
    } catch {
      // 非法或非本地 URI 直接忽略。
    }
  }
  const items = await deps.readClipboard()
  for (const item of items) {
    for (const type of item.types) {
      if (type !== 'text/uri-list' && !type.includes('file-url')) continue
      const value = await item.getType(type)
      if (!(value instanceof Blob)) continue
      const text = await value.text()
      if (type === 'text/uri-list') {
        for (const line of text.split(/\r?\n/)) add(line)
      } else {
        add(text)
      }
    }
  }
  return paths
}

/**
 * Renderer APIs carry session/attachment ids only. Source paths come from the
 * native picker in this process; accepting renderer-supplied paths would turn
 * an attachment import into an arbitrary file-read primitive.
 */
export function registerAttachmentIpc(
  service: AttachmentService,
  store: ProjectSessionStore,
  router: CoreIpcRouter,
  deps: AttachmentIpcDeps,
): void {
  const handle = (channel: string, handler: (...args: any[]) => unknown): void => {
    router.handle(channel, handler as CoreIpcHandler)
  }
  handle(
    ATTACHMENT_IPC.PICK,
    async (_event, sessionId: unknown): Promise<AttachmentInfo[]> => {
      const id = assertSession(store, sessionId)
      const result = await deps.dialogs.showOpenDialog({
        title: '添加本轮附件',
        buttonLabel: '添加',
        properties: ['openFile', 'multiSelections'],
      })
      if (result.canceled || result.filePaths.length === 0) return []
      return service.importPaths(id, result.filePaths)
    },
  )

  handle(
    ATTACHMENT_IPC.CREATE_TEXT,
    (_event, sessionId: unknown, text: unknown): AttachmentInfo => {
      const id = assertSession(store, sessionId)
      if (typeof text !== 'string') throw new Error('粘贴文本必须是字符串')
      return service.createText(id, text)
    },
  )

  handle(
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

  handle(
    ATTACHMENT_IPC.CREATE_CLIPBOARD_IMAGE,
    async (_event, sessionId: unknown, name: unknown): Promise<AttachmentInfo | null> => {
      const id = assertSession(store, sessionId)
      const items = await deps.readClipboard()
      const preferred = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
      let blob: Blob | null = null
      let mime = ''
      for (const item of items) {
        const type =
          preferred.find((candidate) => item.types.includes(candidate)) ??
          item.types.find((candidate) => candidate.startsWith('image/'))
        if (!type) continue
        const value = await item.getType(type)
        if (!(value instanceof Blob)) continue
        blob = value
        mime = type
        if (preferred.includes(type)) break
      }
      if (!blob) return null
      const bytes = Buffer.from(await blob.arrayBuffer())
      if (!bytes.length) return null
      const png = mime === 'image/png' ? bytes : deps.toPng(bytes, mime)
      if (!png.length) return null
      const safeName = typeof name === 'string' && name.trim() ? name : 'pasted-image.png'
      return service.createImage(id, png.toString('base64'), safeName, 'image/png')
    },
  )

  handle(
    ATTACHMENT_IPC.CREATE_CLIPBOARD_FILES,
    async (_event, sessionId: unknown): Promise<AttachmentInfo[]> => {
      const id = assertSession(store, sessionId)
      const paths = (await clipboardFilePaths(deps)).filter((path) => {
        try {
          return lstatSync(path).isFile()
        } catch {
          return false
        }
      })
      if (paths.length === 0) return []
      return service.importPaths(id, paths)
    },
  )

  handle(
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

  handle(ATTACHMENT_IPC.LIST, (_event, sessionId: unknown): AttachmentInfo[] => {
    return service.list(assertSession(store, sessionId))
  })

  handle(
    ATTACHMENT_IPC.PREVIEW,
    (_event, sessionId: unknown, attachmentId: unknown): AttachmentPreview => {
      const id = assertSession(store, sessionId)
      return service.preview(id, assertText(attachmentId, '附件 ID 无效'))
    },
  )

  handle(
    ATTACHMENT_IPC.REMOVE,
    (_event, sessionId: unknown, attachmentId: unknown): void => {
      const id = assertSession(store, sessionId)
      service.remove(id, assertText(attachmentId, '附件 ID 无效'))
    },
  )

  handle(ATTACHMENT_IPC.GENERATED_TREE, (_event, sessionId: unknown): FileNode[] => {
    return service.generatedTree(assertSession(store, sessionId))
  })

  // 只暴露根目录本身（会话已校验）；读文件仍走 GENERATED_READ 的授权检查。
  handle(ATTACHMENT_IPC.GENERATED_ROOT, (_event, sessionId: unknown): string => {
    return service.generatedRoot(assertSession(store, sessionId))
  })

  handle(
    ATTACHMENT_IPC.GENERATED_READ,
    (_event, sessionId: unknown, path: unknown): FilePreview => {
      const id = assertSession(store, sessionId)
      return service.readGenerated(id, assertText(path, '文件路径无效'))
    },
  )

  handle(
    ATTACHMENT_IPC.REMOVE_GENERATED,
    (_event, sessionId: unknown, path: unknown): void => {
      const id = assertSession(store, sessionId)
      service.removeGenerated(id, assertText(path, '文件路径无效'))
    },
  )

  // 「添加到对话」：渲染层只给项目 id 与项目内相对路径，绝对路径在这里解析，
  // 否则附件导入会变成任意文件读取入口。
  handle(
    ATTACHMENT_IPC.IMPORT_PROJECT_FILE,
    (_event, sessionId: unknown, projectId: unknown, path: unknown): AttachmentInfo[] => {
      const id = assertSession(store, sessionId)
      if (typeof projectId !== 'string' || !projectId) throw new Error('项目 ID 无效')
      const project = store.getProject(projectId)
      if (!project) throw new Error('项目不存在')

      const absolute = resolveWorkspacePath(
        project,
        assertText(path, '文件路径无效'),
        'read',
      ).absolute
      return service.importPaths(id, [absolute])
    },
  )

  handle(
    ATTACHMENT_IPC.OPEN,
    async (_event, sessionId: unknown, attachmentId: unknown): Promise<void> => {
      const id = assertSession(store, sessionId)
      assertText(attachmentId, '附件 ID 无效')
      if (service.isEncryptedPersistence()) {
        throw new Error('加密模式下附件不落明文物理文件；请使用预览或受控导出')
      }
      const path = service.filePathFor(id, assertText(attachmentId, '附件 ID 无效'))
      const message = await deps.opener.openPath(path)
      if (message) throw new Error(message)
    },
  )

  handle(
    ATTACHMENT_IPC.OPEN_GENERATED,
    async (_event, sessionId: unknown, path: unknown): Promise<void> => {
      const id = assertSession(store, sessionId)
      const absolute = service.generatedFilePath(id, assertText(path, '文件路径无效'))
      const message = await deps.opener.openPath(absolute)
      if (message) throw new Error(message)
    },
  )

  handle(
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

  handle(
    ATTACHMENT_IPC.OPEN_IN_FILE_MANAGER,
    async (_event, sessionId: unknown, attachmentId: unknown): Promise<void> => {
      const id = assertSession(store, sessionId)
      assertText(attachmentId, '附件 ID 无效')
      if (service.isEncryptedPersistence()) {
        throw new Error('加密模式下附件不落明文物理文件；无法在文件管理器中定位')
      }
      const path = service.filePathFor(id, assertText(attachmentId, '附件 ID 无效'))
      await openInFileManager(path, deps.opener)
    },
  )

  handle(
    ATTACHMENT_IPC.OPEN_GENERATED_IN_FILE_MANAGER,
    async (_event, sessionId: unknown, path: unknown): Promise<void> => {
      const id = assertSession(store, sessionId)
      const absolute = service.generatedFilePath(id, assertText(path, '文件路径无效'))
      await openInFileManager(absolute, deps.opener)
    },
  )
}
