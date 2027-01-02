/**
 * 本地页面加载的纯逻辑：路径解析 + token 表。
 *
 * 不 import Electron —— 真正的 `protocol.handle` 接线在 `ipc/electron-page-protocol.ts`，
 * 这里全部可以在 vitest 里直接跑。
 *
 * URL 里只有一次性 token，主进程查表还原
 * 真实目录；`realpath` 之后再做包含性校验，`../` 与符号链接都逃不出去。
 */

import { existsSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { describeError } from '@nioma/protocol'

/** 协议名；注册与加载共用。 */
export const PAGE_SCHEME = 'nioma-page'

interface PageTokenEntry {
  root: string
  createdAt: number
}

const entries = new Map<string, PageTokenEntry>()
export const PAGE_TOKEN_TTL_MS = 60 * 60 * 1000
export const PAGE_TOKEN_MAX_ENTRIES = 500
const INDEX_CANDIDATES = ['index.html', 'index.htm']
const HTML_EXTENSIONS = new Set(['.html', '.htm'])

function pruneEntries(): void {
  const now = Date.now()
  for (const [token, entry] of entries) {
    if (now - entry.createdAt > PAGE_TOKEN_TTL_MS) entries.delete(token)
  }
  while (entries.size > PAGE_TOKEN_MAX_ENTRIES) {
    const oldest = entries.keys().next().value
    if (oldest === undefined) break
    entries.delete(oldest)
  }
}

function realExisting(path: string, code: Parameters<typeof describeError>[0], detail: string): string {
  let real: string
  try {
    real = realpathSync(resolve(path))
  } catch {
    throw new Error(describeError(code, detail))
  }
  if (!existsSync(real)) throw new Error(describeError(code, detail))
  return real
}

/** target 是否在 root 内（含 root 本身）；走 relative 避免 win32 前缀误判。 */
export function isInsidePageRoot(target: string, root: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

/**
 * 把项目内的本地路径解析成「目录 + HTML 文件」。
 *
 * 接受 .html/.htm 文件，或含 index.html 的目录；其余一律拒绝。
 * 返回值经过 realpath，调用方拿到的是真实路径。
 */
export function resolveLocalPageFile(inputPath: string): { htmlPath: string; directory: string } {
  const trimmed = inputPath.trim()
  if (!trimmed) throw new Error(describeError('PAGE_FILE_MISSING', '路径不能为空'))
  if (!isAbsolute(trimmed)) throw new Error(describeError('PAGE_FILE_MISSING', '需要绝对路径'))

  const target = realExisting(trimmed, 'PAGE_FILE_MISSING', trimmed)
  const stat = statSync(target)

  let htmlPath = target
  if (stat.isDirectory()) {
    const index = INDEX_CANDIDATES.map((name) => resolve(target, name)).find(
      (candidate) => existsSync(candidate) && statSync(candidate).isFile(),
    )
    if (!index) throw new Error(describeError('PAGE_FILE_UNSUPPORTED', `${basename(target)}（目录缺 index.html）`))
    htmlPath = realpathSync(index)
  }

  const extension = (htmlPath.split(sep).pop() ?? '').split('.').pop()?.toLowerCase() ?? ''
  if (!HTML_EXTENSIONS.has(`.${extension}`)) {
    throw new Error(describeError('PAGE_FILE_UNSUPPORTED', basename(htmlPath)))
  }

  return { htmlPath, directory: dirname(htmlPath) }
}

/**
 * 注册一个已授权目录，返回 `nioma-page://<token>` 形式的根地址。
 * token 1 小时过期，表满时按 FIFO 淘汰 —— 授权是按次、按目录、带过期的。
 */
export function registerPageDirectory(directory: string): string {
  pruneEntries()
  const root = realExisting(directory, 'PAGE_FILE_MISSING', directory)
  if (!statSync(root).isDirectory()) throw new Error(describeError('PAGE_FILE_MISSING', directory))
  const token = crypto.randomUUID()
  entries.set(token, { root, createdAt: Date.now() })
  return `${PAGE_SCHEME}://${token}`
}

/** 仅供测试：清空 token 表。 */
export function clearPageTokensForTest(): void {
  entries.clear()
}

/** 仅供测试：当前 token 数。 */
export function pageCountForTest(): number {
  return entries.size
}

/** 拼出页面 URL：`nioma-page://<token>/<相对路径>`。 */
export function buildPageFileUrl(directoryUrl: string, htmlPath: string): string {
  const token = directoryUrl.slice(`${PAGE_SCHEME}://`.length)
  const entry = entries.get(token)
  if (!entry) throw new Error(describeError('PAGE_NOT_OPEN', '目录 token 已过期'))
  const rel = relative(entry.root, htmlPath)
    .split(sep)
    .map((part) => encodeURIComponent(part))
    .join('/')
  return `${directoryUrl}/${rel}`
}

/** 请求处理用：token → 已授权根目录；查不到返回 null（协议层回 404）。 */
export function lookupPageToken(token: string): string | null {
  const entry = entries.get(token)
  if (!entry) return null
  if (Date.now() - entry.createdAt > PAGE_TOKEN_TTL_MS) {
    entries.delete(token)
    return null
  }
  return entry.root
}

/**
 * 协议请求的路径解析：相对路径 → realpath → 包含性校验。
 * 返回 null 表示拒绝（404/403 由协议层决定）。
 */
export function resolvePageRequestPath(root: string, rawRelative: string): string | null {
  const clean = rawRelative.replace(/^\/+/, '')
  if (!clean) return root
  let decoded: string
  try {
    decoded = decodeURIComponent(clean)
  } catch {
    return null
  }
  let target: string
  try {
    target = realpathSync(resolve(root, decoded))
  } catch {
    return null
  }
  // 先 realpath 再比包含性：`../` 与符号链接都在这里被挡下。
  if (!isInsidePageRoot(target, root)) return null
  return target
}
