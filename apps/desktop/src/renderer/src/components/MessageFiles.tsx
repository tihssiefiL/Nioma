import { useEffect, useRef, useState } from 'react'
import { mediaKindFromPath, mediaUrlForGenerated, mediaUrlForProject, type AttachmentInfo } from '@nioma/protocol'
import { Button } from '../ui'
import { FileIcon } from './FileIcon'
import { useAttachmentImage } from '../lib/attachment-image'
import { messageFiles } from '../lib/composer-files'
import { messagePaths, type MessagePath } from '../lib/message-paths'
import type { FlatEntry } from '../lib/mentions'

function Thumbnail({ item, sessionId, label, open }: {
  item: AttachmentInfo; sessionId: string; label: string; open: () => void
}) {
  const anchor = useRef<HTMLSpanElement>(null)
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined')
  useEffect(() => {
    if (!anchor.current || visible) return
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true)
    }, { rootMargin: '240px' })
    observer.observe(anchor.current)
    return () => observer.disconnect()
  }, [visible])
  const url = useAttachmentImage(visible ? sessionId : '', item)
  return (
    <span ref={anchor} className="message-thumbnail">
      <Button title={label} aria-label={`预览图片：${label}`} onClick={open}>
        {url ? <img src={url} alt={label} /> : <><FileIcon name={item.name} isDir={false} />{label}</>}
      </Button>
    </span>
  )
}

function PathThumbnail({ url, label, open }: { url: string; label: string; open: () => void }) {
  const [failed, setFailed] = useState(false)
  return (
    <span className="message-thumbnail">
      <Button title={label} aria-label={`打开图片：${label}`} onClick={open}>
        {failed ? label : <img loading="lazy" src={url} alt={label} onError={() => setFailed(true)} />}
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
    if ('kind' in item && item.kind === 'image') {
      return <Thumbnail key={key} item={item} sessionId={sessionId} label={label}
        open={() => onPreview({ items: images, index: images.indexOf(item) })} />
    }
    if ('type' in item && !dir && mediaKindFromPath(item.name)?.kind === 'image') {
      const url = item.source === 'project' && projectId ? mediaUrlForProject(projectId, item.path)
        : item.source === 'generated' && sessionId ? mediaUrlForGenerated(sessionId, item.path) : null
      if (url) return <PathThumbnail key={url + key} url={url} label={label} open={() => onOpen(item)} />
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
