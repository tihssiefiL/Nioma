/**
 * 可内联预览的媒体类型与媒体 URL。
 *
 * 图片/视频/音频不走 IPC 内联（视频动辄几十 MB，base64 一次就卡住渲染层），
 * 而是由主进程用 `nioma-media://` 自定义协议流式提供，支持 Range 请求，
 * 这样 `<video>` 才能拖动进度条。这里是主进程与渲染层共用的一份约定。
 */

export type MediaKind = 'image' | 'video' | 'audio'

export interface FileMedia {
  kind: MediaKind
  mimeType: string
}

/** 自定义协议名；主进程注册，渲染层用它拼 URL。 */
export const MEDIA_SCHEME = 'nioma-media'

/** 扩展名 → MIME。只覆盖常见格式，未知格式仍按二进制处理。 */
const MIME_BY_EXTENSION: Record<string, string> = {
  // 图片
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  svg: 'image/svg+xml',
  // 视频
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
  mkv: 'video/x-matroska',
  // 音频
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  opus: 'audio/opus',
}

export function mediaKindFromMime(mimeType: string): FileMedia | null {
  const normalized = mimeType.trim().toLowerCase()
  if (normalized.startsWith('image/')) return { kind: 'image', mimeType: normalized }
  if (normalized.startsWith('video/')) return { kind: 'video', mimeType: normalized }
  if (normalized.startsWith('audio/')) return { kind: 'audio', mimeType: normalized }
  return null
}

/** 按文件名或路径推断媒体类型；非媒体返回 null。 */
export function mediaKindFromPath(nameOrPath: string): FileMedia | null {
  const base = nameOrPath.split(/[\\/]/).filter(Boolean).pop() ?? nameOrPath
  const dot = base.lastIndexOf('.')
  if (dot < 0 || dot === base.length - 1) return null
  const mimeType = MIME_BY_EXTENSION[base.slice(dot + 1).toLowerCase()]
  return mimeType ? mediaKindFromMime(mimeType) : null
}

/** 把路径片段逐个编码，保留 `/` 作为分隔符。 */
function encodePath(path: string): string {
  return path
    .split('/')
    .filter((segment) => segment.length > 0)
    .map(encodeURIComponent)
    .join('/')
}

/**
 * 拼 URL。传入的每一段都是**原始值**，由这里负责编码：
 * 调用方若自己先编码一次，会和这里重复编码（%20 变成 %2520）。
 */
function buildUrl(scope: string, ids: string[], paths: string[] = []): string {
  const encodedIds = ids.map(encodeURIComponent)
  const encodedPaths = paths.map(encodePath).filter((segment) => segment.length > 0)
  return `${MEDIA_SCHEME}://${scope}/${[...encodedIds, ...encodedPaths].join('/')}`
}

export function mediaUrlForProject(projectId: string, path: string): string {
  // 引用工作区的路径是绝对路径（含前导 `/` 或盘符），不能直接当项目内相对路径拼；
  // 用首段 `@abs` 标记，由主进程按工作区 grants 校验。相对路径保持原样。
  const absolute = path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path) || path.startsWith('\\\\')
  if (absolute) {
    const normalized = path.replaceAll('\\', '/').replace(/^\/+/, '')
    return buildUrl('project', [projectId], [`@abs/${normalized}`])
  }
  return buildUrl('project', [projectId], [path])
}

export function mediaUrlForGenerated(sessionId: string, path: string): string {
  return buildUrl('generated', [sessionId], [path])
}

export function mediaUrlForAttachment(sessionId: string, attachmentId: string): string {
  return buildUrl('attachment', [sessionId, attachmentId])
}

export interface MediaReference {
  scope: 'project' | 'generated' | 'attachment'
  /** project / generated / attachment 各自的目标标识。 */
  segments: string[]
}

/**
 * 解析媒体 URL 为「作用域 + 路径段」，供主进程定位真实文件。
 * 非本协议的 URL 或段数不足时返回 null（调用方按 404 处理）。
 */
export function parseMediaUrl(rawUrl: string): MediaReference | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== `${MEDIA_SCHEME}:`) return null

  const scope = url.hostname
  if (scope !== 'project' && scope !== 'generated' && scope !== 'attachment') return null

  const segments = url.pathname
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return ''
      }
    })

  // project/attachment 至少要有「标识 + 路径」，generated 同理。
  if (segments.length < 2 || segments.some((segment) => segment.length === 0)) return null
  if (scope === 'attachment' && segments.length !== 2) return null

  return { scope, segments }
}
