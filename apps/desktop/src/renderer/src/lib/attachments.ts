import type { AttachmentInfo } from '@nioma/protocol'

export const MAX_RUN_ATTACHMENTS = 8
export const LARGE_PASTE_CHARACTERS = 4000
/** Matches the main-process file ceiling; oversized picks are skipped with a hint. */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const ATTACHMENTS_CHANGED_EVENT = 'nioma:attachments-changed'

/** Keep ordinary copied snippets in the composer; move truly large pastes out. */
export function shouldCreateTextAttachment(text: string): boolean {
  return text.length > LARGE_PASTE_CHARACTERS
}

/** 微信拖出的可能只是受 macOS 保护的临时路径，错误提示不展示账号和目录。 */
export function wechatDropHint(path: string, project = false): string | undefined {
  if (!path.includes('/Containers/com.tencent.xinWeChat/')) return
  return project
    ? '无法访问微信临时文件。请先将文件另存到下载文件夹，再拖入项目。'
    : '无法读取微信临时文件。可在微信中复制图片，粘贴到输入框，或另存后再拖入。'
}

/** FileReader works in the sandboxed renderer and never exposes a source path. */
export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => {
      const path = window.nioma.files.getPathForFile(file)
      reject(new Error(wechatDropHint(path) ?? `读取文件失败：${file.name}`))
    }
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error(`读取文件失败：${file.name}`))
        return
      }
      const separator = result.indexOf(',')
      if (separator < 0) {
        reject(new Error(`文件数据无效：${file.name}`))
        return
      }
      resolve(result.slice(separator + 1))
    }
    reader.readAsDataURL(file)
  })
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

interface AttachmentChange {
  sessionId: string
  items?: AttachmentInfo[]
  paths?: string[]
  projectPaths?: string[]
  removedPath?: string
}

export function notifyAttachmentsChanged(sessionId: string, items?: AttachmentInfo[], paths?: string[], options?: Pick<AttachmentChange, 'removedPath' | 'projectPaths'>): void {
  window.dispatchEvent(
    new CustomEvent(ATTACHMENTS_CHANGED_EVENT, { detail: { sessionId, items, paths, ...options } }),
  )
}

export function subscribeAttachmentsChanged(
  sessionId: string | null,
  listener: (detail: AttachmentChange) => void,
): () => void {
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<AttachmentChange>).detail
    if (!detail?.sessionId) return
    // A null subscription is global; a session-scoped subscription only
    // receives its own updates. Listeners that only refresh can ignore detail.
    if (sessionId === null || detail.sessionId === sessionId) {
      listener(detail)
    }
  }
  window.addEventListener(ATTACHMENTS_CHANGED_EVENT, handler)
  return () => window.removeEventListener(ATTACHMENTS_CHANGED_EVENT, handler)
}

// 在粘贴或拖放事件结束前读取 entry，不能用文件大小判断目录（空文件也是 0 B）。
export function splitTransferFiles(transfer: DataTransfer): { files: File[]; directories: File[] } {
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === 'file')
  const source = Array.from(transfer.files ?? [])
  const files: File[] = []
  const directories: File[] = []
  if (source.length > 0) {
    source.forEach((file, index) => {
      if (items[index]?.webkitGetAsEntry?.()?.isDirectory) directories.push(file)
      else files.push(file)
    })
    return { files, directories }
  }
  // 部分剪贴板来源只在 items 里提供文件、files 为空：在事件结束前同步取回。
  for (const item of items) {
    const file = item.getAsFile?.()
    if (!file) continue
    if (item.webkitGetAsEntry?.()?.isDirectory) directories.push(file)
    else files.push(file)
  }
  return { files, directories }
}

/** 剪贴板事件看起来带的是外部文件（可能只给出 file URL 或文件名文本）。 */
export function clipboardFileHint(transfer: DataTransfer): boolean {
  const types = Array.from(transfer.types ?? [])
  if (types.some((type) => type === 'Files' || type.includes('file-url'))) return true
  if (!types.includes('text/uri-list')) return false
  const uriList = transfer.getData('text/uri-list')
  return uriList.split(/\r?\n/).some((line) => line.trim().startsWith('file:'))
}
