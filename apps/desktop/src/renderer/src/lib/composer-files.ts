import type { AttachmentInfo, DraftFileRef, SessionReference } from '@nioma/protocol'
import type { DragEvent } from 'react'

export type PanelItem =
  | { kind: 'project'; projectId: string | null; path: string }
  | { kind: 'generated' | 'reference'; isDir?: boolean; sessionId: string | null; path: string }
  | { kind: 'attachment'; sessionId: string | null; item: AttachmentInfo }

// 只接受本窗口文件面板发起的拖动。DataTransfer 不承载可伪造的路径或授权。
export const PANEL_TYPE = 'application/x-nioma-panel-item'
let dragging: PanelItem | null = null

export function panelDrag(item: PanelItem) {
  return {
    draggable: true,
    onDragStart(event: DragEvent) {
      dragging = item
      event.dataTransfer.effectAllowed = 'copy'
      event.dataTransfer.setData(PANEL_TYPE, '1')
    },
    onDragEnd() { dragging = null },
  }
}

export function takePanelItem(): PanelItem | null {
  const item = dragging
  dragging = null
  return item
}

export type InlineFile = { token: string; item?: AttachmentInfo; path?: string; dir?: boolean }

function labelName(name: string): string {
  return name.replace(/[「」\r\n]/g, '_')
}

export function inlineFile(existing: InlineFile[], value: AttachmentInfo | string, dir = true): InlineFile {
  const file = typeof value !== 'string'
  const prior = existing.find(ref => file ? ref.item?.id === value.id : ref.path === value)
  if (prior) return prior
  const name = labelName(file ? value.name : value.split(/[\\/]/).pop() || value)
  let token = '@「' + name + '」'
  for (let n = 2; existing.some(ref => ref.token === token); n++) {
    token = '@「' + name + ' · ' + n + '」'
  }
  return file ? { token, item: value } : { token, path: value, dir }
}

export function insertFiles(text: string, caret: number, tokens: string[]) {
  const left = text.slice(0, caret)
  const prefix = left && !/\s$/.test(left) ? ' ' : ''
  const before = left + prefix + tokens.join(' ') + ' '
  return { text: before + text.slice(caret), caret: before.length }
}

export function inlineSpans(text: string, refs: InlineFile[]) {
  const byToken = new Map(refs.map(ref => [ref.token, ref]))
  return Array.from(text.matchAll(/@「[^「」\r\n]+」/g), match => ({
    start: match.index, end: match.index + match[0].length,
    path: match[0].slice(1), known: byToken.has(match[0]), ref: byToken.get(match[0]),
  }))
}

export function expandFiles(text: string, refs: InlineFile[]) {
  const byToken = new Map(refs.map(ref => [ref.token, ref]))
  return text.replace(/@「[^「」\r\n]+」/g, token => {
    const ref = byToken.get(token)
    if (ref?.path) return '@' + JSON.stringify(ref.path)
    if (ref?.item && refs.some(other => other !== ref && other.item?.name === ref.item?.name)) {
      return token + '（附件 ID ' + ref.item.id + '）'
    }
    // 别名序号只用于区分草稿里的重名项，不带到仅有一个同名文件的消息中。
    return ref?.item ? '@「' + labelName(ref.item.name) + '」' : token
  })
}

/** 按本轮附件还原标签，不依赖当前输入框的草稿。旧消息可能带有别名序号。 */
export function messageFiles(text: string, attachments: AttachmentInfo[]) {
  const parts: Array<string | AttachmentInfo> = []
  const used = new Set<string>()
  let cursor = 0
  for (const match of text.matchAll(/@「([^「」\r\n]+)」(?:（附件 ID ([a-zA-Z0-9_-]+)）)?/g)) {
    const label = match[1]!
    const id = match[2]
    const base = label.replace(/ · [0-9]+$/, '')
    const candidates = attachments.filter(item =>
      (!id || item.id === id) && [label, base].includes(labelName(item.name)))
    // 无法唯一定位时保留原文，避免预览另一张同名图片。
    if (candidates.length !== 1) continue
    const item = candidates[0]!
    if (match.index > cursor) parts.push(text.slice(cursor, match.index))
    parts.push(item)
    used.add(item.id)
    cursor = match.index + match[0].length
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return { parts, remaining: attachments.filter(item => !used.has(item.id)) }
}

// 点击标签时就近吸附，跨标签的选区向两端扩展，避免剪切、替换时留下半个标记。
export function snapSelection(
  spans: readonly { start: number; end: number }[], start: number, end: number,
): [number, number] {
  for (const span of spans) {
    if (start === end && span.start < start && start < span.end) {
      const edge = start - span.start < span.end - start ? span.start : span.end
      return [edge, edge]
    }
    if (span.start < start && start < span.end) start = span.start
    if (span.start < end && end < span.end) end = span.end
  }
  return [start, end]
}

export function draftFileRefs(text: string, refs: InlineFile[]): DraftFileRef[] {
  const result: DraftFileRef[] = []
  for (const { token, item, path, dir } of refs) {
    if (!text.includes(token)) continue
    if (item) result.push({ token, attachmentId: item.id })
    else if (path) result.push({ token, path, dir: !!dir })
  }
  return result
}

export function restoreInlineFiles(
  text: string, saved: DraftFileRef[] | undefined, items: AttachmentInfo[], paths: SessionReference[],
): InlineFile[] {
  const restored: InlineFile[] = []
  for (const token of new Set(text.match(/@「[^「」\r\n]+」/g))) {
    const binding = saved?.find(entry => entry.token === token)
    if (binding && 'attachmentId' in binding) {
      const item = items.find(file => file.id === binding.attachmentId)
      if (item) restored.push({ token, item })
    } else if (binding && 'path' in binding) {
      const valid = paths.some(root => root.available !== false && root.permissions?.readable !== false &&
        (root.path === binding.path || (root.kind === 'dir' &&
          binding.path.startsWith(root.path + '/') && !binding.path.split(/[\\/]/).includes('..'))))
      if (valid) restored.push({ token, path: binding.path, dir: binding.dir })
    } else if (saved === undefined) {
      // 旧版只有名称。缺失、同名或已撤销的引用不能靠列表顺序猜测。
      const name = token.slice(2, -1)
      const files = items.filter(file => file.name === name)
      const roots = paths.filter(root => root.name === name)
      if (files.length + roots.length !== 1) continue
      const root = roots[0]
      if (files[0]) restored.push({ token, item: files[0] })
      else if (root && root.available !== false && root.permissions?.readable !== false) {
        restored.push({ token, path: root.path, dir: root.kind === 'dir' })
      }
    }
  }
  return restored
}
