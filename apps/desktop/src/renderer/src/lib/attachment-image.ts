import { useEffect, useState } from 'react'
import type { AttachmentInfo } from '@nioma/protocol'

/**
 * Attachment bytes are read once per attachment and reused by every chip and
 * by the gallery: switching sessions or re-rendering the composer must not
 * re-invoke IPC for the same image.
 */
const imageCache = new Map<string, string>()

function cacheKey(sessionId: string, attachmentId: string): string {
  return `${sessionId}:${attachmentId}`
}

/** Preview payload → data URL suitable for an <img src>. */
export function attachmentDataUrl(mimeType: string, base64: string): string {
  return `data:${mimeType};base64,${base64}`
}

export function cachedImage(sessionId: string, attachmentId: string): string | null {
  return imageCache.get(cacheKey(sessionId, attachmentId)) ?? null
}

export function forgetCachedImages(sessionId: string): void {
  for (const key of [...imageCache.keys()]) {
    if (key.startsWith(`${sessionId}:`)) imageCache.delete(key)
  }
}

/**
 * Lazily resolves a stored image attachment to a data URL. Missing files and
 * non-image attachments resolve to null so callers can fall back gracefully.
 */
export function useAttachmentImage(
  sessionId: string,
  attachment: AttachmentInfo,
): string | null {
  const key = cacheKey(sessionId, attachment.id)
  const [url, setUrl] = useState<string | null>(() => imageCache.get(key) ?? null)

  useEffect(() => {
    if (attachment.kind !== 'image' || !sessionId) return
    const cached = imageCache.get(key)
    if (cached) {
      setUrl(cached)
      return
    }

    let cancelled = false
    void window.nioma.attachments
      .preview(sessionId, attachment.id)
      .then((preview) => {
        if (!preview.data) return
        const next = attachmentDataUrl(preview.attachment.mimeType, preview.data)
        imageCache.set(key, next)
        if (!cancelled) setUrl(next)
      })
      .catch(() => {
        // A missing file simply keeps the fallback chip.
      })
    return () => {
      cancelled = true
    }
  }, [attachment.id, attachment.kind, key, sessionId])

  return attachment.kind === 'image' ? url : null
}
