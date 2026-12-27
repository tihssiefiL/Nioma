import type {
  LibraryEntrySummary,
  LibraryPreparedRef,
  LibrarySaveInput,
  LibrarySaveRefInput,
} from '@nioma/protocol'
import { inlineFile, type InlineFile } from './composer-files'
import type { FlatEntry } from './mentions'

const MENTION_TOKEN = /(?:^|\s)(@(?:【([^】\r\n]+)】|([^\s@\u3000-\u303f\u4e00-\u9fff\uff00-\uffef]+)))/g
const INLINE_TOKEN = /@「[^「」\r\n]+」/g

export interface ComposerLibrarySaveArgs {
  kind: 'task' | 'template'
  scope: 'project' | 'global'
  projectId?: string
  title?: string
  text: string
  inlineFiles: InlineFile[]
  sessionId: string | null
  byPath?: Map<string, FlatEntry>
  id?: string
  revision?: number
}

export interface ComposerLibrarySaveResult {
  input: LibrarySaveInput
  /** 阻塞保存的原因；非空时不应发送保存请求。 */
  blockers: string[]
}

/**
 * 判定正文里某个区间是否落在代码块/行内代码内：
 * 双斜线触发与提示词搜索都必须避开代码，避免写代码时被弹层打断。
 */
function insideCode(text: string, end: number): boolean {
  // 只扫描到光标为止，且不复制整段长文本（直接统计围栏与当前行反引号）。
  let fences = 0
  let from = 0
  while (true) {
    const index = text.indexOf('```', from)
    if (index < 0 || index >= end) break
    fences += 1
    from = index + 3
  }
  if (fences % 2 === 1) return true
  const lineStart = text.lastIndexOf('\n', Math.max(0, end - 1)) + 1
  let ticks = 0
  for (let i = lineStart; i < end; i += 1) {
    if (text.charCodeAt(i) === 96) ticks += 1
  }
  return ticks % 2 === 1
}

/**
 * 光标前是否是「行首或空白后的 `//查询`」。
 * 排除网址（`http://` 前不是空白）、代码块/行内代码与带空白的查询。
 */
const PROMPT_SCAN_WINDOW = 512

export function activePromptQuery(
  text: string,
  caret: number,
): { at: number; query: string } | null {
  if (caret <= 0 || caret > text.length) return null
  // 只取光标前一小段（额外保留一个前导字符，避免窗口起点被误当成 `^`）。
  const windowStart = Math.max(0, caret - PROMPT_SCAN_WINDOW)
  const scanStart = Math.max(0, windowStart - 1)
  const lineStartInText = text.lastIndexOf('\n', caret - 1) + 1
  const lineStart = Math.max(lineStartInText, scanStart)
  const line = text.slice(lineStart, caret)
  const match = /(^|\s)\/\/(\S*)$/.exec(line)
  if (!match) return null
  const slashIndex = match.index + match[1]!.length
  const at = lineStart + slashIndex
  // 窗口起点若不是真正的行首且前面不是空白，`^` 不能作为 token 边界。
  if (lineStart > lineStartInText && match.index === 0) return null
  if (at > 0 && at !== lineStartInText) {
    const prev = text.charCodeAt(at - 1)
    if (prev !== 32 && prev !== 9 && prev !== 10 && prev !== 13) return null
  }
  if (insideCode(text, at)) return null
  const query = match[2] ?? ''
  return { at, query }
}

/** 搜索模板：匹配标题、正文摘要与附件名（摘要里已含正文）。 */
export function filterPromptTemplates(
  entries: LibraryEntrySummary[],
  query: string,
): LibraryEntrySummary[] {
  const q = query.trim().toLowerCase()
  const sorted = [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.updatedAt - a.updatedAt
  })
  if (!q) return sorted
  return sorted.filter(
    (entry) =>
      entry.title.toLowerCase().includes(q) ||
      entry.excerpt.toLowerCase().includes(q),
  )
}

function uniqueToken(body: string, taken: Set<string>, name: string): string {
  const base = name.replace(/[「」\r\n]/g, '_')
  let token = `@「${base}」`
  for (let n = 2; body.includes(token) || taken.has(token); n++) {
    token = `@「${base} · ${n}」`
  }
  taken.add(token)
  return token
}

function baseName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] ?? path
}

/**
 * 把输入框当前内容转成保存载荷。
 * - `@「名」` 内联引用：附件 → 附件输入（主进程复制）；路径 → 项目/外部引用。
 * - 正文里的 `@path` / `@【path】`：项目引用；`@gen:...`：生成文件引用。
 * - 全局提示词：项目文件引用自动改用库内副本（改标记），目录引用与外部引用阻塞保存。
 */
export function buildLibrarySaveInput(args: ComposerLibrarySaveArgs): ComposerLibrarySaveResult {
  const blockers: string[] = []
  const body = args.text
  if (!body.trim()) blockers.push('内容为空，无法保存')

  const takenTokens = new Set<string>()
  for (const match of body.matchAll(INLINE_TOKEN)) takenTokens.add(match[0])

  const refs: LibrarySaveRefInput[] = []
  const attachments: NonNullable<LibrarySaveInput['attachments']> = []
  const copyProjectFiles: NonNullable<LibrarySaveInput['copyProjectFiles']> = []
  let finalBody = body

  const inlineTokens = new Set<string>()
  for (const ref of args.inlineFiles) {
    if (!ref.token || !body.includes(ref.token)) continue
    inlineTokens.add(ref.token)
    if (ref.item) {
      if (!args.sessionId) {
        blockers.push(`附件 ${ref.token} 尚未绑定会话，无法固化`)
        continue
      }
      attachments.push({ token: ref.token, sessionId: args.sessionId, attachmentId: ref.item.id })
      continue
    }
    if (!ref.path) continue
    if (ref.path.startsWith('/')) {
      refs.push({ source: 'external', token: ref.token, path: ref.path, dir: ref.dir === true })
    } else {
      refs.push({ source: 'project', token: ref.token, path: ref.path, dir: ref.dir === true })
    }
  }

  // 正文里的裸 @token（@ 引用选择器插入的路径）
  for (const match of body.matchAll(MENTION_TOKEN)) {
    const token = match[1]!
    if (inlineTokens.has(token)) continue
    if (token.startsWith('@「')) continue
    const path = match[2] ?? match[3] ?? ''
    if (!path) continue
    if (path.startsWith('gen:')) {
      if (!args.sessionId) {
        blockers.push(`生成文件 ${token} 缺少来源会话，无法保存`)
        continue
      }
      refs.push({
        source: 'generated',
        token,
        path: path.slice('gen:'.length),
        sessionId: args.sessionId,
      })
      continue
    }
    const known = args.byPath?.get(path)
    if (!known && !/[./]/.test(path)) continue // 普通 prose 里的 @词 不是引用
    refs.push({ source: 'project', token, path, dir: known?.type === 'dir' })
  }

  if (args.scope === 'global') {
    const kept: LibrarySaveRefInput[] = []
    for (const ref of refs) {
      if (ref.source === 'generated') {
        kept.push(ref)
        continue
      }
      if (ref.source === 'external') {
        blockers.push(`外部目录引用 ${ref.token} 不能带入全局提示词，请移除`)
        continue
      }
      if (ref.dir) {
        blockers.push(`目录引用 ${ref.token} 不能带入全局提示词，请移除或改为项目模板`)
        continue
      }
      if (!args.projectId) {
        blockers.push(`项目文件引用 ${ref.token} 缺少来源项目，无法复制`)
        continue
      }
      const newToken = uniqueToken(finalBody, takenTokens, baseName(ref.path))
      finalBody = finalBody.split(ref.token).join(newToken)
      copyProjectFiles.push({ token: newToken, projectId: args.projectId, path: ref.path })
      inlineTokens.add(newToken)
    }
    refs.length = 0
    refs.push(...kept)
  }

  // 全局保存时正文中可能还残留外部/项目引用（未登记为 ref 的路径文本不处理）
  return {
    input: {
      kind: args.kind,
      scope: args.scope,
      ...(args.projectId ? { projectId: args.projectId } : {}),
      ...(args.title ? { title: args.title } : {}),
      ...(args.id ? { id: args.id } : {}),
      ...(args.revision !== undefined ? { revision: args.revision } : {}),
      body: finalBody,
      refs,
      attachments,
      ...(copyProjectFiles.length > 0 ? { copyProjectFiles } : {}),
    },
    blockers,
  }
}

export interface MergeMaterializedArgs {
  draftText: string
  draftRefs: InlineFile[]
  insertText: string
  preparedRefs: LibraryPreparedRef[]
  /** 替换草稿中的一段（双斜线触发范围）；缺省时追加到末尾。 */
  replaceRange?: { start: number; end: number }
}

export interface MergeMaterializedResult {
  text: string
  refs: InlineFile[]
  caret: number
}

/**
 * 把 materialize 的结果合并进草稿：为新增附件/外部引用分配不冲突的标记，
 * 仅替换触发查询或选区，默认不发送。
 */
export function mergeMaterializedContent(args: MergeMaterializedArgs): MergeMaterializedResult {
  const { draftText, draftRefs, preparedRefs, replaceRange } = args
  const range = replaceRange ?? { start: draftText.length, end: draftText.length }
  const remaining = draftText.slice(0, range.start) + draftText.slice(range.end)
  const refs = [...draftRefs]
  const taken = new Set<string>(refs.map((ref) => ref.token))
  for (const match of remaining.matchAll(INLINE_TOKEN)) taken.add(match[0])

  let insertText = args.insertText
  const inserted: InlineFile[] = []

  for (const prepared of preparedRefs) {
    if (prepared.kind === 'project') continue
    const token = prepared.token
    let finalToken = token
    const conflict =
      taken.has(token) || remaining.includes(token) || inserted.some((ref) => ref.token === token)
    if (conflict) {
      const name = prepared.attachment?.name ?? baseName(prepared.path ?? token)
      finalToken = uniqueToken(insertText + remaining, taken, name)
      insertText = insertText.split(token).join(finalToken)
    } else {
      taken.add(finalToken)
    }
    if (prepared.kind === 'attachment' && prepared.attachment) {
      const existing = refs.find((ref) => ref.item?.id === prepared.attachment!.id)
      if (!existing) {
        inserted.push({ token: finalToken, item: prepared.attachment })
      } else if (existing.token !== finalToken) {
        insertText = insertText.split(finalToken).join(existing.token)
      }
    } else if (prepared.kind === 'external' && prepared.path) {
      const existing = refs.find((ref) => ref.path === prepared.path && ref.token === finalToken)
      if (!existing) inserted.push({ token: finalToken, path: prepared.path, dir: prepared.dir === true })
    }
  }

  const prefix = draftText.slice(0, range.start)
  const suffix = draftText.slice(range.end)
  let before = prefix
  let after = suffix
  let middle = insertText

  if (replaceRange) {
    if (before && !/\s$/.test(before) && middle && !/^\s/.test(middle)) before += ' '
    if (after && !/^\s/.test(after) && middle && !/\s$/.test(middle)) middle += ' '
  } else if (remaining.trim()) {
    // 追加：与已有草稿之间留出分隔，避免粘在同一行。
    middle = `\n\n${middle}`
  }

  const text = before + middle + after
  const caret = before.length + middle.replace(/\s+$/, '').length
  return { text, refs: [...refs, ...inserted], caret }
}

/**
 * 把正文与内联引用转成对话消息：与 ChatView 发送路径一致，
 * 生成文件/项目引用以 `@path` 形式展开，附件用 `@「名」`。
 */
export function expandLibraryText(text: string, refs: InlineFile[]): string {
  let result = text
  for (const ref of refs) {
    if (ref.path) result = result.split(ref.token).join('@' + ref.path)
  }
  return result
}
