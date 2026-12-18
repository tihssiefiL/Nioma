import { useState } from 'react'
import { mediaUrlForAttachment, type AttachmentInfo } from '@nioma/protocol'
import { formatFileSize } from '../lib/attachments'
import { Tooltip } from '../ui'

function PaperclipIcon(): React.JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M20 11.5 12 19.5a4.5 4.5 0 0 1-6.4-6.4l8.4-8.4a3 3 0 0 1 4.3 4.3l-8.4 8.4a1.5 1.5 0 0 1-2.2-2.2l7.7-7.7" />
    </svg>
  )
}

function CloseIcon(): React.JSX.Element {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.6"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M6 6 18 18M18 6 6 18" />
    </svg>
  )
}

/** One selected attachment: image thumbnail or file chip, with a remove button. */
export function AttachmentChip({
  sessionId,
  attachment,
  label,
  onRemove,
  onOpen,
}: {
  sessionId: string
  attachment: AttachmentInfo
  /** Overrides the accessible name, e.g. to prefix a shared chip strip. */
  label?: string
  onRemove: () => void
  /** Opens the image gallery at this attachment (images only). */
  onOpen?: () => void
}): React.JSX.Element {
  const thumbnail = sessionId && attachment.kind === 'image' ? mediaUrlForAttachment(sessionId, attachment.id) : ''
  const [failedUrl, setFailedUrl] = useState('')
  const caption = `${attachment.name} · ${formatFileSize(attachment.size)}`
  const removeButton = (
    <Tooltip label="仅从本轮移除，不删除对话文件">
      <button
        type="button"
        className="attachment-remove"
        aria-label={`从本轮移除附件：${attachment.name}`}
        onClick={onRemove}
      >
        <CloseIcon />
      </button>
    </Tooltip>
  )

  if (thumbnail && thumbnail !== failedUrl) {
    return (
      <span className="attachment-thumb" title={caption}>
        <button
          type="button"
          className="attachment-thumb-open"
          aria-label={`查看大图：${attachment.name}`}
          onClick={onOpen}
        >
          <img src={thumbnail} alt={attachment.name} onError={() => setFailedUrl(thumbnail)} />
        </button>
        {removeButton}
      </span>
    )
  }

  return (
    <span className="attachment-chip" title={caption} aria-label={label}>
      <PaperclipIcon />
      <span className="attachment-name">{attachment.name}</span>
      <span className="attachment-size">{formatFileSize(attachment.size)}</span>
      {removeButton}
    </span>
  )
}
