import { useState } from 'react'
import { mediaKindFromPath, mediaUrlForAttachment, mediaUrlForGenerated, mediaUrlForProject, type AttachmentInfo } from '@nioma/protocol'
import { Button } from '../ui'
import { FileIcon } from './FileIcon'
import { messageFiles } from '../lib/composer-files'
import { messagePaths, type MessagePath } from '../lib/message-paths'
import type { FlatEntry } from '../lib/mentions'

function Thumbnail({ url, label, open, action }: {
  url: string; label: string; open: () => void; action: '预览' | '打开'
}) {
  const [failed, setFailed] = useState(false)
  return (
    <span className="message-thumbnail">
      <Button title={label} aria-label={`${action}图片：${label}`} onClick={open}>
        {failed ? <><FileIcon name={label} isDir={false} />{label}</> : <img loading="lazy" src={url} alt={label} onError={() => setFailed(true)} />}
      </Button>
    </span>
  )
}

export function MessageFiles({ text, attachments = [], sessionId, projectId, byPath, external, onOpen, onPreview }: {
  text: string
  attachments?: AttachmentInfo[]
  sessionId: string
  projectId?: string
  byPath: Map<string, FlatEntry>
  external: Map<string, MessagePath>
  onOpen: (entry: MessagePath | AttachmentInfo) => void
  onPreview: (gallery: { items: AttachmentInfo[]; index: number }) => void
}) {
  const { parts, remaining } = messageFiles(text, attachments)
  const images = attachments.filter(item => item.kind === 'image')
  function renderFile(item: MessagePath | AttachmentInfo, key: number) {
    const dir = 'type' in item && item.type === 'dir'
    const same = attachments.filter(other => other.name === item.name)
    const label = 'id' in item && same.length > 1 ? `${item.name} · ${same.indexOf(item) + 1}` : item.name
    if ('kind' in item && item.kind === 'image' && sessionId) {
      const url = mediaUrlForAttachment(sessionId, item.id)
      return <Thumbnail key={url + key} action="预览" url={url} label={label}
        open={() => onPreview({ items: images, index: images.indexOf(item) })} />
    }
    if ('type' in item && !dir && mediaKindFromPath(item.name)?.kind === 'image') {
      const url = item.source === 'project' && projectId ? mediaUrlForProject(projectId, item.path)
        : item.source === 'generated' && sessionId ? mediaUrlForGenerated(sessionId, item.path) : null
      if (url) return <Thumbnail action="打开" key={url + key} url={url} label={label} open={() => onOpen(item)} />
    }
    return (
      <Button key={key} className="message-file-label" title={('path' in item && item.path) || label}
        aria-label={`${dir ? '定位文件夹' : '打开文件'}：${label}`} onClick={() => onOpen(item)}>
        <FileIcon name={item.name} isDir={dir} />
        <span className="message-file-name">{label}</span>
      </Button>
    )
  }
  const content = parts.flatMap<string | AttachmentInfo | MessagePath>(part =>
    typeof part === 'string' ? messagePaths(part, byPath, external) : [part])
  return <>
    {content.map((part, i) => typeof part === 'string' ? part : renderFile(part, i))}
    {remaining.length > 0 && <div className="message-attachments" aria-label="本轮发送的附件">
      {remaining.map(renderFile)}
    </div>}
  </>
}
