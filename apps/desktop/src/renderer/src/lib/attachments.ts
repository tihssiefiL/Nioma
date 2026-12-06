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

/** FileReader works in the sandboxed renderer and never exposes a source path. */
export function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error(`读取文件失败：${file.name}`))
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

export function notifyAttachmentsChanged(sessionId: string, items?: AttachmentInfo[]): void {
  window.dispatchEvent(
    new CustomEvent(ATTACHMENTS_CHANGED_EVENT, { detail: { sessionId, ...(items ? { items } : {}) } }),
  )
}

export function subscribeAttachmentsChanged(
  sessionId: string | null,
  listener: (detail: { sessionId: string; items?: AttachmentInfo[] }) => void,
): () => void {
  const handler = (event: Event): void => {
    const detail = (event as CustomEvent<{ sessionId?: string; items?: AttachmentInfo[] }>).detail
    if (!detail?.sessionId) return
    // A null subscription is global; a session-scoped subscription only
    // receives its own updates. Listeners that only refresh can ignore detail.
    if (sessionId === null || detail.sessionId === sessionId) {
      listener({ sessionId: detail.sessionId, ...(detail.items ? { items: detail.items } : {}) })
    }
  }
  window.addEventListener(ATTACHMENTS_CHANGED_EVENT, handler)
  return () => window.removeEventListener(ATTACHMENTS_CHANGED_EVENT, handler)
}
