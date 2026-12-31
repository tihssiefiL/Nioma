import { recordComposerInput } from '../lib/input-performance'
import { projectDropPath } from '../lib/reference-drop'
import { AutoChecks, TurnActions, useTurnQueue } from './TurnActions'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { atom, useStore, useAtom, useAtomValue, useSetAtom } from 'jotai'
import type {
  AttachmentInfo,
  FileNode,
  LibraryEntryKind,
  LibraryEntrySummary,
  LibraryMaterializeResult,
  LibraryScopeKind,
  ProjectInfo,
  SessionMode,
  TurnQueueItem,
} from '@nioma/protocol'
import { Button, Modal, notify } from '../ui'
import { isImeConfirmationKey } from '../lib/ime'
import { draftsAtom, inlineFilesAtom, composerReferenceAtom, mergeComposerDraftAtom, sidePanelCollapsedAtom } from '../atoms/ui-atoms'
import { attachmentPreviewTab, openPreviewTabAtom } from '../atoms/preview-atoms'
import { formatIpcError } from '../lib/ipc-error'
import {
  MAX_ATTACHMENT_BYTES,
  MAX_RUN_ATTACHMENTS,
  clipboardFileHint,
  notifyAttachmentsChanged,
  readFileAsBase64,
  splitTransferFiles,
  shouldCreateTextAttachment,
  subscribeAttachmentsChanged,
} from '../lib/attachments'
import {
  flattenTree,
  looksLikeStaleSelection,
  mentionCaretStep,
  mentionSpans,
  formatProjectMention,
  resolveMentions,
  spanningMention,
  stripDanglingMention,
  type FlatEntry,
} from '../lib/mentions'
import {
  buildMentionForest,
  childRowIndex,
  DEFAULT_MENTION_ROW_LIMIT,
  mentionRows,
  parentRowIndex,
  type MentionRow,
} from '../lib/mention-tree'
import { ComposerExtensions, ComposerToolbar, type ComposerToolbarProps } from './ComposerToolbar'
import {
  type InlineFile,
  PANEL_TYPE,
  inlineFile,
  inlineSpans,
  insertFiles,
  snapSelection,
  takePanelItem,
} from '../lib/composer-files'
import { SearchIcon } from '../ui/icons'
import { FileIcon } from './FileIcon'
import { MentionPicker, type MentionPickMode } from './MentionPicker'
import { activeExpertQuery } from '../lib/expert-mention'
import { PromptLibraryMenu } from './PromptLibraryMenu'
import { libraryInsertRequestAtom } from '../atoms/library-atoms'
import { activePromptQuery, buildLibrarySaveInput, filterPromptTemplates, mergeMaterializedContent } from '../lib/library-content'
import { sidePanelTabAtom } from '../atoms/ui-atoms'

/** 超过该字符数走轻量输入路径：跳过镜像 DOM 与全文正则扫描，发送时再解析引用。 */
export const LARGE_COMPOSER_CHARS = 40_000

/** 没展开任何目录时的展开集：共用一份空集，避免每次重置都新建 Set。 */
const EMPTY_EXPANDED: ReadonlySet<string> = new Set<string>()

/** 主进程 createImage 能直接验签的图片格式；其余（如 TIFF）交给系统剪贴板转 PNG。 */
const DIRECT_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])

/** 锁定输入区时的说明与返回入口（由会话来源计算，输入区本身不判断归属）。 */
export interface ComposerLock {
  message: string
  back?: { label: string; onClick: () => void }
}

interface ChatComposerProps {
  mode: SessionMode
  toolsOn: boolean
  draftKey: string
  draftSessionId: string | null
  messageCount: number
  lastTurnId?: string
  activeProject: ProjectInfo | null
  activeProjectId: string | null
  fileTree: FileNode[]
  generatedTree: FileNode[]
  byPath: Map<string, FlatEntry>
  textareaRef: React.RefObject<HTMLTextAreaElement | null>
  /** 非空时整个输入区被提示替换：不渲染输入框、附件、工具栏与拖放入口。 */
  lock?: ComposerLock | null
  /** 只读子会话的补充提示（输入仍可用）。 */
  readonlyHint?: string
  hasChips: boolean
  children: React.ReactNode
  toolbar: Omit<ComposerToolbarProps, 'canSend' | 'onSend'>
  projectName?: string
  checks: string[]
  saveChecks: (commands: string[]) => void
  ensureSession: () => Promise<string | null>
  setAttachmentBusy: (busy: boolean) => void
  setGallery: (gallery: { items: AttachmentInfo[]; index: number }) => void
  writeDraft: (key: string, value: string) => void
  submit: (text: string, paths: string[], attachments: AttachmentInfo[], files: InlineFile[]) => Promise<boolean | void>
}

/** 只有输入区订阅当前草稿。会话历史、标题栏和工具栏不参与逐键更新。 */
export function ChatComposer({
  mode, toolsOn, draftKey, draftSessionId, messageCount, lastTurnId, activeProject, activeProjectId, fileTree,
  generatedTree, byPath, textareaRef, lock, readonlyHint, hasChips, children, toolbar,
  projectName, checks, saveChecks, ensureSession, setAttachmentBusy, setGallery,
  writeDraft, submit,
}: ChatComposerProps): React.JSX.Element {
  const childLocked = Boolean(lock)
  const store = useStore()
  const mergeDraft = useSetAtom(mergeComposerDraftAtom)
  const openPreview = useSetAtom(openPreviewTabAtom)
  const setSidePanelCollapsed = useSetAtom(sidePanelCollapsedAtom)
  const { status, compacting, attachmentBusy, experts: expertOptions = [] } = toolbar
  const mentionEnabled = mode === 'agent' && activeProject !== null
  const draft = useMemo(() => atom(get => get(draftsAtom)[draftKey] ?? ''), [draftKey])
  const input = useAtomValue(draft)
  function updateInput(value: string): void {
    writeDraft(draftKey, value)
  }

  const inlineFiles = useAtomValue(inlineFilesAtom)[draftKey] ?? []
  /** 超大输入（50 万字符粘贴等）跳过逐键镜像/正则扫描，保持输入帧轻量；发送时再解析引用。 */
  const largeInput = input.length > LARGE_COMPOSER_CHARS
  const inline = useMemo(
    () => (!largeInput && input.includes('@「') ? inlineSpans(input, inlineFiles) : []),
    [largeInput, input, inlineFiles],
  )
  const selected = [...new Set(inline.flatMap(span => span.ref ? [span.ref] : []))]
  const pendingAttachments = selected.flatMap(ref => ref.item ? [ref.item] : [])
  const [dragging, setDragging] = useState(false)
  /** `//` 触发的提示词搜索状态；行首或空白后输入双斜线打开。 */
  const [promptQuery, setPromptQuery] = useState<{ query: string; at: number; end: number } | null>(null)
  const [promptTemplates, setPromptTemplates] = useState<LibraryEntrySummary[]>([])
  const [promptIndex, setPromptIndex] = useState(0)
  const [promptMenuOpen, setPromptMenuOpen] = useState(false)
  const [pendingMaterialize, setPendingMaterialize] = useState<{
    result: LibraryMaterializeResult
    target: { entryId: string; kind: LibraryEntryKind; scope: LibraryScopeKind; projectId?: string; replace?: { start: number; end: number } }
    targetKey: string
    sessionId: string
  } | null>(null)
  const [insertRequest, setInsertRequest] = useAtom(libraryInsertRequestAtom)
  const setSidePanelTab = useSetAtom(sidePanelTabAtom)
  const pendingImages = useMemo(
    () => pendingAttachments.filter((attachment) => attachment.kind === 'image'),
    [pendingAttachments],
  )

  /** `#` 弹层：光标正停在一个 `#` token 上时打开；与 `@` 文件引用各自独立。 */
  const [hashMention, setHashMention] = useState<{ query: string; at: number; index: number } | null>(
    null,
  )
  const hashRows = useMemo(() => {
    if (!hashMention) return []
    const query = hashMention.query.trim().toLowerCase()
    return expertOptions
      .filter((expert) => !query || expert.name.toLowerCase().includes(query))
      .slice(0, 8)
  }, [hashMention, expertOptions])

  // `at`/`end` bound the token being composed: resolving it as a selection
  // would paint a broken chip while the user is still typing the path.
  const [mention, setMention] = useState<{
    query: string
    index: number
    at: number
    end: number
  } | null>(null)
  const mirrorRef = useRef<HTMLDivElement>(null)
  const compositionActiveRef = useRef(false)
  const compositionEndedAtRef = useRef<number | null>(null)
  // 组合输入由浏览器维护。只在切换草稿或外部修改正文时回写，
  // 普通输入时避免重复设置 value，保留原生选区、撤销栈和 IME 候选。
  useLayoutEffect(() => {
    compositionActiveRef.current = false
    compositionEndedAtRef.current = null
  }, [draftKey])
  useLayoutEffect(() => {
    const node = textareaRef.current
    if (node && node.value !== input) node.value = input
  }, [draftKey, input, textareaRef])

  const escapedTokenRef = useRef<string | null>(null)

  // 侧栏「引用到输入框」：追加 `@相对路径` 并聚焦。只有 Agent 模式（有绑定项目）才有意义，
  // Chat 模式不读文件，请求直接丢弃。
  const [referenceRequest, setReferenceRequest] = useAtom(composerReferenceAtom)
  useEffect(() => {
    if (!referenceRequest) return
    if (!mentionEnabled) {
      setReferenceRequest(null)
      return
    }

    const token = `${formatProjectMention(referenceRequest.path)} `
    const next = input === '' || input.endsWith(' ') ? `${input}${token}` : `${input} ${token}`
    updateInput(next)
    setReferenceRequest(null)

    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      node.setSelectionRange(next.length, next.length)
    })
    // 只在请求变化时追加一次：input 变化不应重复触发。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [referenceRequest, mentionEnabled])

  // 两个根各自成树：项目文件与会话生成文件在列表里分组展示，不混成一片。
  const projectForest = useMemo(
    () => buildMentionForest(flattenTree(fileTree, 'project').list),
    [fileTree],
  )
  const generatedForest = useMemo(
    () => buildMentionForest(flattenTree(generatedTree, 'generated').list),
    [generatedTree],
  )
  /** 用户手动展开过的目录（按 token）。弹层关闭后清空。 */
  const [mentionExpanded, setMentionExpanded] = useState<ReadonlySet<string>>(EMPTY_EXPANDED)
  useEffect(() => {
    if (!mention) setMentionExpanded(EMPTY_EXPANDED)
  }, [mention])

  const mentionQuery = mention?.query ?? null
  const { rows: mentionRowList, truncated: mentionTruncated } = useMemo(() => {
    if (mentionQuery === null) return { rows: [] as MentionRow[], truncated: false }
    const project = mentionRows(projectForest, {
      query: mentionQuery,
      expanded: mentionExpanded,
      limit: DEFAULT_MENTION_ROW_LIMIT,
    })
    const rest = DEFAULT_MENTION_ROW_LIMIT - project.rows.length
    const generated =
      rest > 0
        ? mentionRows(generatedForest, {
            query: mentionQuery,
            expanded: mentionExpanded,
            limit: rest,
          })
        : { rows: [] as MentionRow[], truncated: false }
    return {
      rows: [...project.rows, ...generated.rows],
      truncated: project.truncated || generated.truncated,
    }
  }, [mentionQuery, mentionExpanded, projectForest, generatedForest])
  // 收起目录后原来的高亮下标可能越界，落到最后一行上。
  const mentionActiveIndex = mention
    ? Math.min(mention.index, Math.max(0, mentionRowList.length - 1))
    : 0
  const { resolved: referenced } = useMemo(() => {
    if (largeInput || !input.includes('@')) return { resolved: [] }
    if (!mention) return resolveMentions(input, byPath)
    const settled = `${input.slice(0, mention.at)}${input.slice(mention.end)}`
    return resolveMentions(settled, byPath)
  }, [input, mention, byPath, largeInput])

  // 引用的标记字符保留原始字宽，镜像层在相同位置显示文件图标。
  const composerSpans = useMemo(
    () =>
      largeInput
        ? []
        : [...inline, ...(mentionEnabled && input.includes('@') ? mentionSpans(input, byPath) : [])]
            .sort((a, b) => a.start - b.start),
    [inline, input, byPath, mentionEnabled, largeInput],
  )
  const atomicSpans = composerSpans.filter(span =>
    (span.known || span.path.startsWith('「') || looksLikeStaleSelection(span.path)) &&
    !(mention && span.start === mention.at && span.end === mention.end),
  )
  // 异步上传的回调也须使用当前输入框的引用位置。
  const latestSpans = useRef(atomicSpans)
  latestSpans.current = atomicSpans

  // 预览图片绘制在原生选区上方，整枚标签选中时由镜像层统一绘制。
  const [selectedTag, setSelectedTag] = useState<number | null>(null)
  function alignSelection(node: HTMLTextAreaElement): void {
    if (compositionActiveRef.current) return
    const [start, end] = snapSelection(latestSpans.current, node.selectionStart, node.selectionEnd)
    const whole = start !== end && latestSpans.current.some(span => span.start === start && span.end === end)
    setSelectedTag(whole ? start : null)
    if (start !== node.selectionStart || end !== node.selectionEnd) {
      node.setSelectionRange(start, end, node.selectionDirection)
    }
  }

  // 在 Chromium 中通过编辑命令写入，让粘贴、拖入及选中引用与普通输入共用撤销栈。
  function replaceRange(node: HTMLTextAreaElement, start: number, end: number, value: string): boolean {
    if (!document.execCommand) return false
    node.focus()
    node.setSelectionRange(start, end)
    return document.execCommand('insertText', false, value)
  }

  const mirrorSegments = useMemo(() => {
    const spans = composerSpans
    if (spans.length === 0) return [{ text: input, kind: 'text' as const, dir: false, imageId: undefined, attachment: undefined, start: undefined }]

    const parts: Array<{ text: string; kind: 'text' | 'ref' | 'broken'; dir?: boolean; imageId?: string; attachment?: AttachmentInfo; start?: number }> = []
    let cursor = 0

    for (const span of spans) {
      // 正在输入的这个 token 不画：每敲一个字符都变药丸会很吵，选完自然出现。
      if (mention && span.start === mention.at && span.end === mention.end) continue
      if (span.start < cursor) continue
      if (span.start > cursor) parts.push({ text: input.slice(cursor, span.start), kind: 'text' })
      const kind = span.known ? 'ref' : span.path.startsWith('「') || looksLikeStaleSelection(span.path) ? 'broken' : 'text'
      const ref = inline.find(item => item.start === span.start)?.ref
      const dir = ref ? ref.dir : byPath.get(span.path)?.type === 'dir'
      const attachment = ref?.item
      const imageId = attachment?.kind === 'image' ? attachment.id : undefined
      parts.push({ text: input.slice(span.start, span.end), kind, dir, imageId, attachment, start: span.start })
      cursor = span.end
    }

    if (cursor < input.length) parts.push({ text: input.slice(cursor), kind: 'text' })
    return parts
  }, [input, mention, composerSpans, inline, byPath])

  /** 镜像层不参与布局，靠 textarea 的滚动位置手动对齐。 */
  function syncMirrorScroll(node: HTMLTextAreaElement): void {
    const mirror = mirrorRef.current
    if (!mirror) return
    mirror.scrollTop = node.scrollTop
    mirror.scrollLeft = node.scrollLeft
  }

  function previewInlineImage(id: string | undefined): void {
    const index = pendingImages.findIndex(image => image.id === id)
    if (index >= 0) setGallery({ items: pendingImages, index })
  }

  /** 点击输入框里的附件标签：图片开大图，其余附件在右侧栏打开对应文件的预览。 */
  function openInlineAttachment(attachment: AttachmentInfo | undefined): void {
    if (!attachment) return
    if (attachment.kind === 'image') {
      previewInlineImage(attachment.id)
      return
    }
    if (!draftSessionId) return
    setSidePanelCollapsed(false)
    openPreview(attachmentPreviewTab(draftSessionId, attachment.id, attachment.name))
  }

  /** Re-evaluate the mention popup from raw text + caret position. */
  function updateFromText(text: string, caret: number): void {
    updateInput(text)
    // `#专家` 与 `@` 文件引用共用输入框，但状态各自维护，互不接管。
    const expertQuery = mode === 'agent' && text.includes('#') ? activeExpertQuery(text, caret) : null
    setHashMention(expertQuery ? { query: expertQuery.query, at: expertQuery.at, index: 0 } : null)
    const span = mentionEnabled && text.includes('@') ? spanningMention(text, caret) : null
    // `//` 提示词搜索：与 `@`／`#` 互斥，避免同时弹出两个选择器。
    const promptSpan =
      !expertQuery && !span && text.includes('//') ? activePromptQuery(text, caret) : null
    setPromptQuery(promptSpan ? { query: promptSpan.query, at: promptSpan.at, end: caret } : null)
    setPromptIndex(0)
    if (!span) {
      setMention(null)
      escapedTokenRef.current = null
      return
    }
    const { query } = span
    // A token dismissed with Escape stays closed until its text changes.
    if (escapedTokenRef.current === query && query !== '') return
    setMention({ query, index: 0, at: span.at, end: caret })
  }

  /**
   * Insert one picked entry. `continue` seeds a fresh bare `@` after the
   * inserted path so several files can be attached without retyping; Enter and
   * clicks close the picker, Tab keeps it open for the next pick.
   */
  /** 选中一位专家：把 `#查询` 换成 `#名字 `，光标停在其后。 */
  function pickExpertHash(expert: { id: string; name: string }): void {
    if (!hashMention) return
    const node = textareaRef.current
    const value = node?.value ?? input
    const caret = node?.selectionStart ?? value.length
    const inserted = `#${expert.name} `
    const next = value.slice(0, hashMention.at) + inserted + value.slice(caret)
    const nextCaret = hashMention.at + inserted.length
    setHashMention(null)
    updateFromText(next, nextCaret)
    requestAnimationFrame(() => {
      node?.focus()
      node?.setSelectionRange(nextCaret, nextCaret)
    })
  }

  function selectMention(entry: FlatEntry, mode: MentionPickMode = 'close'): void {
    const element = textareaRef.current
    const caret = element?.selectionStart ?? input.length
    const span = spanningMention(input, caret)
    if (!span) return

    const at = span.at
    const head = `${input.slice(0, at)}${formatProjectMention(entry.token)} `
    const next = mode === 'continue' ? `${head}@${input.slice(caret)}` : `${head}${input.slice(caret)}`
    const nextCaret = head.length + (mode === 'continue' ? 1 : 0)
    if (!element || !replaceRange(element, at, caret, next.slice(at, nextCaret))) updateInput(next)
    setMention(
      mode === 'continue'
        ? { query: '', index: 0, at: next.length - 1, end: next.length }
        : null,
    )
    escapedTokenRef.current = null

    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (node) {
        node.focus()
        node.setSelectionRange(nextCaret, nextCaret)
      }
    })
  }

  /**
   * 展开/收起一个目录行。展开与选择是两件事：点行名是选择（目录也一样，
   * 引用目录会以目录树形式注入 prompt），只有点行首箭头才改变树的形态。
   */
  function toggleMentionRow(row: MentionRow): void {
    setMentionExpanded((current) => {
      const next = new Set(current)
      if (next.has(row.entry.token)) next.delete(row.entry.token)
      else next.add(row.entry.token)
      return next
    })
  }

  const promptRows = useMemo(
    () => (promptQuery ? filterPromptTemplates(promptTemplates, promptQuery.query).slice(0, 8) : []),
    [promptQuery, promptTemplates],
  )

  async function loadPromptTemplates(): Promise<void> {
    try {
      const global = await window.nioma.library.list({ kind: 'template', scope: 'global' })
      if (mode === 'agent' && activeProjectId) {
        const project = await window.nioma.library.list({
          kind: 'template',
          scope: 'project',
          projectId: activeProjectId,
        })
        setPromptTemplates([...project, ...global])
      } else {
        setPromptTemplates(global)
      }
    } catch {
      setPromptTemplates([])
    }
  }

  useEffect(() => {
    if (!promptQuery && !promptMenuOpen) return
    void loadPromptTemplates()
  }, [promptQuery, promptMenuOpen, mode, activeProjectId])

  /** 合并 materialize 结果到草稿；只替换触发查询/选区，不发送。 */
  function applyMaterialized(
    result: LibraryMaterializeResult,
    targetKey: string,
    replace?: { start: number; end: number },
  ): void {
    const draftText = store.get(draftsAtom)[targetKey] ?? ''
    const draftRefs = store.get(inlineFilesAtom)[targetKey] ?? []
    const merged = mergeMaterializedContent({
      draftText,
      draftRefs,
      insertText: result.text,
      preparedRefs: result.refs,
      ...(replace ? { replaceRange: replace } : {}),
    })
    store.set(inlineFilesAtom, (previous) => ({ ...previous, [targetKey]: merged.refs }))
    writeDraft(targetKey, merged.text)
    setPromptQuery(null)
    setMention(null)
    setHashMention(null)
    requestAnimationFrame(() => {
      const node = textareaRef.current
      if (!node) return
      node.focus()
      node.setSelectionRange(merged.caret, merged.caret)
    })
  }

  async function materializeEntry(
    target: { entryId: string; kind: LibraryEntryKind; scope: LibraryScopeKind; projectId?: string },
    replace?: { start: number; end: number },
  ): Promise<void> {
    const sessionId = await ensureSession()
    if (!sessionId) return
    setAttachmentBusy(true)
    try {
      const scopeProject = target.scope === 'project' ? (target.projectId ?? activeProjectId ?? undefined) : undefined
      const result = await window.nioma.library.materialize({
        id: target.entryId,
        kind: target.kind,
        scope: target.scope,
        ...(scopeProject ? { projectId: scopeProject } : {}),
        sessionId,
        targetMode: mode === 'agent' ? 'agent' : 'chat',
        ...(mode === 'agent' && activeProjectId ? { targetProjectId: activeProjectId } : {}),
      })
      const targetKey = draftKey.startsWith('new:') ? sessionId : draftKey
      if (result.issues.length > 0) {
        setPendingMaterialize({
          result,
          target: { ...target, ...(replace ? { replace } : {}) },
          targetKey,
          sessionId,
        })
        return
      }
      applyMaterialized(result, targetKey, replace)
    } catch (cause) {
      notify.error({ title: '插入失败', description: formatIpcError(cause), durationMs: 6000 })
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function resolvePendingMaterialize(removeRefs: string[]): Promise<void> {
    if (!pendingMaterialize) return
    const { target, targetKey, sessionId } = pendingMaterialize
    setPendingMaterialize(null)
    setAttachmentBusy(true)
    try {
      const scopeProject = target.scope === 'project' ? (target.projectId ?? activeProjectId ?? undefined) : undefined
      const result = await window.nioma.library.materialize({
        id: target.entryId,
        kind: target.kind,
        scope: target.scope,
        ...(scopeProject ? { projectId: scopeProject } : {}),
        sessionId,
        targetMode: mode === 'agent' ? 'agent' : 'chat',
        ...(mode === 'agent' && activeProjectId ? { targetProjectId: activeProjectId } : {}),
        removeRefs,
      })
      if (result.issues.length > 0) {
        setPendingMaterialize({ result, target, targetKey, sessionId })
        return
      }
      applyMaterialized(result, targetKey, target.replace)
    } catch (cause) {
      notify.error({ title: '插入失败', description: formatIpcError(cause), durationMs: 6000 })
    } finally {
      setAttachmentBusy(false)
    }
  }

  useEffect(() => {
    if (!insertRequest) return
    const request = insertRequest
    setInsertRequest(null)
    if (childLocked || compacting) return
    void materializeEntry(
      {
        entryId: request.entryId,
        kind: request.kind,
        scope: request.scope,
        ...(request.projectId ? { projectId: request.projectId } : {}),
      },
      request.replace,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [insertRequest])

  function pickPrompt(entry: LibraryEntrySummary, replace: { start: number; end: number }): void {
    setPromptQuery(null)
    void materializeEntry(
      {
        entryId: entry.id,
        kind: entry.kind,
        scope: entry.scope,
        ...(entry.scope === 'project' && activeProjectId ? { projectId: activeProjectId } : {}),
      },
      replace,
    )
  }

  /** 保存当前输入为提示词，或暂存为任务（成功后只清空保存时那一版草稿）。 */
  async function saveCurrentToLibrary(kind: LibraryEntryKind, scope: LibraryScopeKind): Promise<void> {
    const snapshotText = input
    const snapshotRefs = [...(store.get(inlineFilesAtom)[draftKey] ?? [])]
    let sessionId = draftSessionId
    if (snapshotRefs.some((ref) => ref.item) && !sessionId) sessionId = await ensureSession()
    const { input: saveInput, blockers } = buildLibrarySaveInput({
      kind,
      scope,
      ...(scope === 'project' && activeProjectId ? { projectId: activeProjectId } : {}),
      text: snapshotText,
      inlineFiles: snapshotRefs,
      sessionId,
      byPath,
    })
    if (blockers.length > 0) {
      notify.warn({ title: '无法保存', description: blockers.join('；'), durationMs: 6000 })
      throw new Error(blockers.join('；'))
    }
    await window.nioma.library.save(saveInput)
    notify.success({ title: kind === 'task' ? '已暂存为任务' : '已保存为提示词' })
    setPromptMenuOpen(false)
    if (kind === 'task') {
      const targetKey = draftKey.startsWith('new:') && sessionId ? sessionId : draftKey
      const currentText = store.get(draftsAtom)[targetKey] ?? ''
      const currentRefs = store.get(inlineFilesAtom)[targetKey] ?? []
      const unchanged =
        currentText === snapshotText &&
        currentRefs.length === snapshotRefs.length &&
        currentRefs.every((ref, index) => {
          const other = snapshotRefs[index]
          return (
            other !== undefined &&
            ref.token === other.token &&
            ref.path === other.path &&
            ref.item?.id === other.item?.id
          )
        })
      if (unchanged) {
        store.set(inlineFilesAtom, (previous) => ({ ...previous, [targetKey]: [] }))
        writeDraft(targetKey, '')
      } else {
        notify.info({ title: '保存期间草稿有改动，已保留当前内容' })
      }
    }
  }

  function insertTokens(key: string, tokens: string[]): void {
    if (!tokens.length) return
    const current = store.get(draftsAtom)[key] ?? ''
    const node = textareaRef.current
    const active = node?.dataset.draftKey === key
    if (active) alignSelection(node)
    const caret = active ? node.selectionEnd : current.length
    const next = insertFiles(current, caret, tokens)
    if (!active || node.value !== current || !replaceRange(node, caret, caret, next.text.slice(caret, next.caret))) {
      writeDraft(key, next.text)
      if (active) queueMicrotask(() => node.setSelectionRange(next.caret, next.caret))
    }
    if (active) {
      setMention(null)
      setHashMention(null)
    }
  }

  function recordAttachments(sessionId: string, items: AttachmentInfo[], paths: string[] = [], dir = true, projectPaths: string[] = []): void {
    if (!items.length && !paths.length && !projectPaths.length) return
    const current = store.get(draftsAtom)[sessionId] ?? ''
    const refs = [...(store.get(inlineFilesAtom)[sessionId] ?? [])]
    const used = new Set(inlineSpans(current, refs).flatMap(span => span.ref?.item ? [span.ref.item.id] : []))
    const validPaths = projectPaths.filter(path => byPath.get(path)?.source === 'project')
    if (validPaths.length < projectPaths.length) {
      notify.warn({ title: '已跳过项目文件列表中无法定位的路径', description: projectPaths.filter(path => !validPaths.includes(path)).join('、') })
    }
    const tokens = new Set(validPaths.map(formatProjectMention))
    if (tokens.size) notify.info({ title: `已直接引用项目中的 ${tokens.size} 项，未复制到会话` })
    for (const value of [...paths, ...items]) {
      if (typeof value !== 'string') {
        used.add(value.id)
        if (used.size > MAX_RUN_ATTACHMENTS) {
          notify.warn({ title: `每轮最多发送 ${MAX_RUN_ATTACHMENTS} 个附件，多余文件已保留在「对话文件」中。` })
          break
        }
      }
      const ref = inlineFile(refs, value, dir)
      if (!refs.includes(ref)) refs.push(ref)
      tokens.add(ref.token)
    }
    store.set(inlineFilesAtom, previous => ({ ...previous, [sessionId]: refs }))
    insertTokens(sessionId, [...tokens])
  }

  useEffect(() => subscribeAttachmentsChanged(null, ({ sessionId, items, paths, removedPath, projectPaths }) => {
    if (removedPath) {
      store.set(inlineFilesAtom, previous => ({
        ...previous,
        [sessionId]: (previous[sessionId] ?? []).filter(ref =>
          ref.path !== removedPath && !ref.path?.startsWith(removedPath + '/')),
      }))
    }
    recordAttachments(sessionId, items ?? [], paths, true, projectPaths)
  }), [store, byPath])

  function dropPanelItem(): void {
    const drag = takePanelItem()
    if (!drag || childLocked || compacting) return
    if (drag.kind === 'project' ? drag.projectId !== activeProjectId : drag.sessionId !== draftSessionId) return
    const alreadyUsed = drag.kind === 'attachment'
      ? inline.some(span => span.ref?.item?.id === drag.item.id)
      : drag.kind === 'reference'
        ? inline.some(span => span.ref?.path === drag.path)
        : composerSpans.some(span => span.path === (drag.kind === 'generated' ? 'gen:' + drag.path : drag.path))
    if (alreadyUsed) notify.info({ title: '已在当前位置再次引用，未重复添加文件' })
    if (drag.kind === 'attachment') {
      recordAttachments(draftKey, [drag.item])
    } else if (!toolsOn) {
      notify.warn({ title: '请先开启当前会话的工具，再引用路径' })
    } else if (drag.kind === 'reference') {
      recordAttachments(draftKey, [], [drag.path], drag.isDir)
    } else if (mode !== 'agent') {
      notify.warn({ title: '请在 Agent 模式下引用路径' })
    } else {
      const path = drag.kind === 'generated' ? 'gen:' + drag.path : drag.path
      insertTokens(draftKey, [formatProjectMention(path)])
    }
  }

  /** 运行中也能把文件和引用放进草稿（与面板拖入一致）：只在压缩上下文或正在导入其他附件时拒绝并说明原因。 */
  function importBlocked(): boolean {
    if (compacting) {
      notify.warn({ title: '正在压缩上下文，请稍后再添加文件或引用' })
      return true
    }
    if (attachmentBusy) {
      notify.warn({ title: '正在添加其他附件，请稍后再试' })
      return true
    }
    return false
  }

  async function pasteTextAttachment(text: string): Promise<void> {
    if (importBlocked()) return
    setAttachmentBusy(true)
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      const attachment = await window.nioma.attachments.createText(sessionId, text)
      notifyAttachmentsChanged(sessionId, [attachment])
    } catch (cause) {
      notify.error({ title: cause instanceof Error ? cause.message : '保存粘贴文本失败', durationMs: 6000 })
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function pasteSystemClipboard(): Promise<void> {
    if (importBlocked()) return
    setAttachmentBusy(true)
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      const files = await window.nioma.attachments.createClipboardFiles(sessionId)
      if (files.length > 0) {
        notifyAttachmentsChanged(sessionId, files)
        return
      }
      const attachment = await window.nioma.attachments.createClipboardImage(sessionId)
      if (attachment) notifyAttachmentsChanged(sessionId, [attachment])
    } catch (cause) {
      notify.error({ title: cause instanceof Error ? cause.message : '读取剪贴板失败', durationMs: 6000 })
    } finally {
      setAttachmentBusy(false)
    }
  }

  async function importFiles(transfer: DataTransfer, origin: 'drop' | 'paste'): Promise<void> {
    if (importBlocked()) return
    const incoming = splitTransferFiles(transfer)
    if (!incoming.files.length && !incoming.directories.length) return
    const projectPaths = new Set<string>()
    const outside = (file: File) => {
      if (!mentionEnabled || !activeProject) return true
      const path = projectDropPath(window.nioma.files.getPathForFile?.(file), activeProject.root)
      if (path === null) return true
      if (path) projectPaths.add(path)
      else notify.info({ title: '当前项目根目录无需重复添加' })
      return false
    }
    const files = incoming.files.filter(outside)
    const directories = incoming.directories.filter(outside)
    if (!files.length && !directories.length) {
      recordAttachments(draftKey, [], [], true, [...projectPaths])
      return
    }
    setAttachmentBusy(true)
    const created: AttachmentInfo[] = []
    const importedPaths: string[] = []
    const skipped: string[] = []
    const failed: string[] = []
    try {
      const sessionId = await ensureSession()
      if (!sessionId) return
      let reused = 0
      const known = new Set(files.length ? (await window.nioma.attachments.list(sessionId)).map(item => item.id) : [])
      if (directories.length && !toolsOn) {
        notify.warn({ title: '已跳过文件夹，请先开启当前会话的工具再引用文件夹' })
      } else if (directories.length) {
        try {
          const paths = directories.map((file) => window.nioma.files.getPathForFile(file))
          const before = await window.nioma.references.list(sessionId)
          const next = await window.nioma.references.addPaths(sessionId, paths)
          reused += Math.max(0, paths.length - (next.length - before.length))
          importedPaths.push(...paths)
        } catch (cause) {
          notify.error({ title: '引用文件夹失败', description: formatIpcError(cause), durationMs: 6000 })
        }
      }
      // Sequential writes keep attachments.json read-modify-write atomic at
      // the service level; parallel IPC calls could otherwise lose metadata.
      for (const file of files) {
        if (file.size > MAX_ATTACHMENT_BYTES) {
          skipped.push(file.name || '未命名文件')
          continue
        }
        try {
          const mime = (file.type || '').toLowerCase()
          const isImage = mime.startsWith('image/')
          const attachments = window.nioma.attachments
          const name = file.name || (isImage ? 'pasted-image' : 'dropped-file')
          // 剪贴板里的图片可能是 TIFF/BMP 等主进程验签不收的格式：读系统剪贴板并归一化成 PNG。
          const needsNormalize =
            origin === 'paste' &&
            (isImage ? !DIRECT_IMAGE_MIME_TYPES.has(mime) : !mime && /\.(?:png|jpe?g|gif|webp|bmp|tiff?|heic)$/i.test(name))
          if (needsNormalize) {
            const normalized = await attachments.createClipboardImage(sessionId, name)
            if (normalized) {
              created.push(normalized)
              continue
            }
          }
          const data = await readFileAsBase64(file)
          created.push(
            origin === 'paste' && isImage
              ? await attachments.createImage(sessionId, data, name, file.type || undefined)
              : await attachments.createFile(sessionId, data, name, file.type || undefined),
          )
        } catch (cause) {
          failed.push(formatIpcError(cause))
        }
      }
      for (const item of created) {
        if (known.has(item.id)) reused++
        known.add(item.id)
      }
      if (reused) notify.info({ title: `已复用会话中的 ${reused} 项` })
      notifyAttachmentsChanged(sessionId, created, importedPaths, { projectPaths: [...projectPaths] })
      if (skipped.length > 0) {
        notify.warn({ title: `已跳过超过 20MB 的文件：${skipped.join('、')}` })
      }
      if (failed.length) {
        notify.error({ title: '部分附件添加失败', description: failed.join('；'), durationMs: 6000 })
      }
    } catch (cause) {
      notify.error({ title: cause instanceof Error ? cause.message : '添加附件失败', durationMs: 6000 })
    } finally {
      setAttachmentBusy(false)
    }
  }

  const running = status === 'streaming' || status === 'running'
  const plain = largeInput
    ? !hasChips && (store.get(inlineFilesAtom)[draftKey]?.length ?? 0) === 0 && !input.includes('@')
    : !inline.length && !hasChips && !referenced.length
  const [steering, setSteering] = useState(false)
  const queueState = useTurnQueue(draftSessionId, status)
  /** 撤回待发送消息：从队列移除并把文本放回输入框，已有草稿保留在前面。 */
  function recallQueued(item: TurnQueueItem): void {
    const restored = input.trim().length > 0 ? `${input.replace(/\s+$/, '')}\n\n${item.text}` : item.text
    updateInput(restored)
    setMention(null)
    const node = textareaRef.current
    if (!node) return
    window.requestAnimationFrame(() => {
      node.focus()
      const end = restored.length
      node.setSelectionRange(end, end)
    })
  }
  async function steer(item?: TurnQueueItem) {
    const run = lastTurnId
    const text = (item?.text ?? input).trim()
    if (!draftSessionId || !run || steering || (!item && !plain) || !text) return
    setSteering(true)
    if (!item) writeDraft(draftKey, '')
    try {
      await window.nioma.agent.steer(draftSessionId, run, text)
      if (item) {
        try {
          await window.nioma.agent.queueRemove({ sessionId: draftSessionId, queueId: item.id })
        } catch (error) {
          notify.error({ title: '已追加，请手动移除排队消息以免重复发送', description: formatIpcError(error) })
          return
        }
      }
      notify.success({ title: '已向本轮追加指令' })
    } catch (error) {
      if (!item) mergeDraft({ key: draftKey, value: input })
      notify.error({ title: '追加失败', description: formatIpcError(error) })
    } finally {
      setSteering(false)
    }
  }

  async function send(): Promise<void> {
    // Enter 走的是这条路径，不经过按钮的 disabled：同一个守卫要在这里也生效。
    if (childLocked) return
    // A seeded-but-unfinished `@` from Tab-continue must never reach the model.
    const text = stripDanglingMention(input).trim()
    // 只点选了元素或只划了引用、没打字也应该能发：用户的意思是「就这些内容」。
    if ((!text && !hasChips) || attachmentBusy || compacting) return
    if (running) {
      if (!draftSessionId || !plain || !text) {
        notify.error({ title: '排队仅支持纯文本，请先移除附件和引用' })
        return
      }
      queueState.push(text)
      updateInput('')
      setMention(null)
      return
    }
    const effectiveInline = largeInput
      ? inlineSpans(input, store.get(inlineFilesAtom)[draftKey] ?? [])
      : inline
    if (effectiveInline.some(span => !span.known)) {
      notify.warn({ title: '有引用已失效，请从文件面板重新拖入或移除该引用' })
      return
    }
    const effectiveReferenced = largeInput ? resolveMentions(input, byPath).resolved : referenced
    const effectiveSelected = largeInput
      ? [...new Set(effectiveInline.flatMap(span => (span.ref ? [span.ref] : [])))]
      : selected
    const references = effectiveReferenced.map((entry) => entry.token)
    setMention(null)
    escapedTokenRef.current = null
    // 不在发送前清空草稿：会话创建成功后再切到会话桶并清空，失败时正文仍在；
    // 发送被拒时由 sendText 合并恢复，避免用户等待期间新写的内容被覆盖。
    await submit(text, references, pendingAttachments, effectiveSelected)
  }

  // 保持按钮回调稳定，点击时始终发送最后一次提交的内容。
  const sendRef = useRef(send)
  useLayoutEffect(() => { sendRef.current = send })
  const canSend = !childLocked && !toolbar.sending && (input.trim().length > 0 || hasChips)
  const steerRef = useRef(steer)
  useLayoutEffect(() => { steerRef.current = steer })
  const showTurnButtons = !childLocked && running && !!draftSessionId
  const canQueue = plain && !!input.trim() && !steering && !compacting && !attachmentBusy
  const controls = useMemo(() => (
    <ComposerToolbar {...toolbar} canSend={canSend} onSend={() => void sendRef.current()}
      onOpenPromptLibrary={() => { setPromptMenuOpen(true); void loadPromptTemplates() }}
      turnButtons={showTurnButtons && (
        <div className="turn-actions">
          <Button variant="ghost" disabled={!canQueue} onClick={() => void steerRef.current()}>追加到本轮</Button>
          <Button disabled={!canQueue} onClick={() => void sendRef.current()}>排队发送 ↵</Button>
        </div>
      )}>
      {!childLocked && projectName && <AutoChecks key={draftKey} project={projectName} checks={checks} save={saveChecks} />}
    </ComposerToolbar>
  ), [toolbar, canSend, showTurnButtons, canQueue, childLocked, projectName, draftKey, checks, saveChecks])

  // 锁定时用简洁提示替换整个输入区：没有可聚焦的 input、附件入口、工具栏、
  // 发送/排队控件或拖放区；运行中仍保留停止操作，返回入口由上层给出。
  if (lock) {
    return (
      <div className="composer composer-locked">
        <div className="composer-lock" role="note" aria-label="输入区已锁定">
          <p className="composer-lock-hint">{lock.message}</p>
          <div className="composer-lock-actions">
            {running ? (
              <Button variant="ghost" className="composer-lock-stop" onClick={toolbar.onStop}>
                停止运行
              </Button>
            ) : null}
            {lock.back ? (
              <Button variant="ghost" className="composer-lock-back" onClick={lock.back.onClick}>
                {lock.back.label}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    )
  }

  return (
    <div className="composer">
      <div
        className={`composer-card${dragging ? ' drop-active' : ''}`}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes('Files') && !event.dataTransfer.types.includes(PANEL_TYPE)) return
          event.preventDefault()
          event.dataTransfer.dropEffect = 'copy'
          if (!dragging) setDragging(true)
        }}
        onDragLeave={(event) => {
          const next = event.relatedTarget
          if (next instanceof Node && event.currentTarget.contains(next)) return
          setDragging(false)
        }}
        onDrop={(event) => {
          event.preventDefault()
          setDragging(false)
          if (event.dataTransfer.types.includes(PANEL_TYPE)) dropPanelItem()
          else void importFiles(event.dataTransfer, 'drop')
        }}
      >
        {readonlyHint ? <p className="composer-readonly-hint">{readonlyHint}</p> : null}
        {children}
        {hashMention && hashRows.length > 0 ? (
          <div className="mention-pop expert-mention-pop" role="listbox" aria-label="引用专家">
            {hashRows.map((expert, index) => (
              <button
                key={expert.id}
                type="button"
                role="option"
                aria-selected={index === Math.min(hashMention.index, hashRows.length - 1)}
                className={`expert-mention-row${
                  index === Math.min(hashMention.index, hashRows.length - 1) ? ' is-active' : ''
                }`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  pickExpertHash(expert)
                }}
              >
                <span className="expert-mention-name">#{expert.name}</span>
                <span className="expert-mention-tag">只读</span>
              </button>
            ))}
          </div>
        ) : null}

        {promptQuery && promptRows.length > 0 ? (
          <div className="mention-pop prompt-mention-pop" role="listbox" aria-label="插入提示词">
            {promptRows.map((entry, index) => (
              <button
                key={`${entry.scope}:${entry.id}`}
                type="button"
                role="option"
                aria-selected={index === Math.min(promptIndex, promptRows.length - 1)}
                className={`prompt-mention-row${
                  index === Math.min(promptIndex, promptRows.length - 1) ? ' is-active' : ''
                }`}
                onMouseDown={(event) => {
                  event.preventDefault()
                  if (promptQuery) pickPrompt(entry, { start: promptQuery.at, end: promptQuery.end })
                }}
              >
                <span className="prompt-mention-title">{entry.title}</span>
                <span className="prompt-mention-scope">{entry.scope === 'global' ? '全局' : '项目'}</span>
              </button>
            ))}
          </div>
        ) : null}

        {mention ? (
          <MentionPicker
            query={mention.query}
            rows={mentionRowList}
            activeIndex={mentionActiveIndex}
            truncated={mentionTruncated}
            onPick={selectMention}
            onToggle={toggleMentionRow}
            onHover={(index) =>
              setMention((current) => (current ? { ...current, index } : current))
            }
            onEscape={() => {
              escapedTokenRef.current = mention.query
              setMention(null)
              updateInput(stripDanglingMention(input))
            }}
          />
        ) : null}

        {!childLocked && <TurnActions
          key={draftKey}
          state={queueState}
          onRecall={recallQueued}
          steering={steering || compacting}
          onSendNow={running && lastTurnId && !lastTurnId.startsWith('pending-') ? steer : undefined}
        />}
        <div className="composer-input" data-large-input={largeInput ? 'true' : undefined}>
          {composerSpans.length > 0 ? (
            <div className="composer-mirror" ref={mirrorRef} aria-hidden="true">
              {mirrorSegments.map((part, index) =>
                part.kind === 'text' ? (
                  <span key={index}>{part.text}</span>
                ) : (
                  <span
                    key={index}
                    data-image-id={part.imageId}
                    data-attachment-id={part.attachment?.id}
                    data-selected={part.start === selectedTag || undefined}
                    onMouseDown={part.attachment ? event => event.preventDefault() : undefined}
                    onClick={part.attachment ? () => openInlineAttachment(part.attachment) : undefined}
                    className={part.kind === 'broken' ? 'mention-pill is-broken' : /^@[「【]/.test(part.text) ? 'mention-pill is-quoted' : 'mention-pill is-plain'}
                  >
                    {part.kind === 'broken' ? part.text : <InlineFileLabel text={part.text} dir={part.dir} preview={!!part.attachment} />}
                  </span>
                ),
              )}
              {'\n'}
            </div>
          ) : null}
          <textarea
            ref={textareaRef}
            data-composer-input="true"
            data-draft-key={draftKey}
            spellCheck={false}
            onSelect={event => alignSelection(event.currentTarget)}
            onBeforeInput={event => alignSelection(event.currentTarget)}
            disabled={compacting}
            onChange={(event) => {
              recordComposerInput(event.timeStamp, messageCount, compositionActiveRef.current, running)
              // 有镜像层时原生文字透明，仍需实时同步引用与正文。
              if (compositionActiveRef.current && !mirrorRef.current) return
              updateFromText(event.target.value, event.target.selectionStart ?? 0)
            }}
            onScroll={(event) => syncMirrorScroll(event.currentTarget)}
            onCompositionStart={event => {
              alignSelection(event.currentTarget)
              compositionActiveRef.current = true
              compositionEndedAtRef.current = null
            }}
            onCompositionEnd={event => {
              compositionActiveRef.current = false
              compositionEndedAtRef.current = performance.now()
              const node = event.currentTarget
              if (node.value !== input) updateFromText(node.value, node.selectionStart)
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || compositionActiveRef.current) return
              alignSelection(event.currentTarget)
              if (
                event.key === 'Enter' &&
                isImeConfirmationKey({
                  isComposing: event.nativeEvent.isComposing,
                  keyCode: event.nativeEvent.keyCode,
                  compositionActive: compositionActiveRef.current,
                  compositionEndedAt: compositionEndedAtRef.current,
                  now: performance.now(),
                })
              )
                return

              if (hashMention && hashRows.length > 0) {
                const count = hashRows.length
                const index = Math.min(hashMention.index, count - 1)
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  setHashMention({ ...hashMention, index: (index + 1) % count })
                  return
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  setHashMention({ ...hashMention, index: (index - 1 + count) % count })
                  return
                }
                if (event.key === 'Enter') {
                  event.preventDefault()
                  pickExpertHash(hashRows[index] ?? hashRows[0]!)
                  return
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  setHashMention(null)
                  return
                }
              }

              if (promptQuery && promptRows.length > 0) {
                const count = promptRows.length
                const index = Math.min(promptIndex, count - 1)
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  setPromptIndex((index + 1) % count)
                  return
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  setPromptIndex((index - 1 + count) % count)
                  return
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                  const picked = promptRows[index]
                  if (picked) {
                    event.preventDefault()
                    pickPrompt(picked, { start: promptQuery.at, end: promptQuery.end })
                    return
                  }
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  setPromptQuery(null)
                  return
                }
              }

              if (mention && mentionRowList.length > 0) {
                const count = mentionRowList.length
                if (event.key === 'ArrowDown') {
                  event.preventDefault()
                  setMention({ ...mention, index: (mentionActiveIndex + 1) % count })
                  return
                }
                if (event.key === 'ArrowUp') {
                  event.preventDefault()
                  setMention({
                    ...mention,
                    index: (mentionActiveIndex - 1 + count) % count,
                  })
                  return
                }
                if (event.key === 'ArrowRight') {
                  const row = mentionRowList[mentionActiveIndex]
                  if (!row || row.entry.type !== 'dir') return
                  event.preventDefault()
                  if (!row.expanded) {
                    toggleMentionRow(row)
                    return
                  }
                  // 已经展开：→ 落到第一行子项。
                  const childIndex = childRowIndex(mentionRowList, mentionActiveIndex)
                  if (childIndex >= 0) setMention({ ...mention, index: childIndex })
                  return
                }
                if (event.key === 'ArrowLeft') {
                  const row = mentionRowList[mentionActiveIndex]
                  event.preventDefault()
                  if (row && row.entry.type === 'dir' && row.expanded) {
                    toggleMentionRow(row)
                    return
                  }
                  // 收起态或已是文件：回到上一层目录行。
                  const parent = parentRowIndex(mentionRowList, mentionActiveIndex)
                  if (parent >= 0) setMention({ ...mention, index: parent })
                  return
                }
                if (event.key === 'Enter' || event.key === 'Tab') {
                  const picked = mentionRowList[mentionActiveIndex]
                  if (!picked) return
                  event.preventDefault()
                  selectMention(picked.entry, event.key === 'Tab' ? 'continue' : 'close')
                  return
                }
                if (event.key === 'Escape') {
                  event.preventDefault()
                  escapedTokenRef.current = mention.query
                  setMention(null)
                  updateInput(stripDanglingMention(input))
                  return
                }
              }

              if (!event.nativeEvent.isComposing && (event.key === 'Backspace' || event.key === 'Delete')) {
                const node = event.currentTarget
                const caret = node.selectionStart
                const index = event.key === 'Backspace' ? caret - 1 : caret
                const span = atomicSpans.find(item => item.start <= index && index < item.end)
                if (span && node.selectionEnd === caret) {
                  event.preventDefault()
                  node.setSelectionRange(span.start, span.end)
                  setSelectedTag(span.start)
                  return
                }
              }
              // 药丸是一个整体：在它内部或末尾按方向键直接跳出边界，
              // 不要让光标一个字符一个字符地爬过 `HelloWorld.vue`。
              if (
                (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
                !event.shiftKey &&
                !event.metaKey &&
                !event.altKey &&
                !event.ctrlKey
              ) {
                const element = event.currentTarget
                const caret = element.selectionStart ?? 0
                // 有选区时保留原生行为：先把选区塌陷，再决定要不要跳。
                if (caret === (element.selectionEnd ?? caret)) {
                  const step = mentionCaretStep(
                    composerSpans,
                    caret,
                    event.key === 'ArrowLeft' ? -1 : 1,
                  )
                  if (step !== null) {
                    event.preventDefault()
                    element.setSelectionRange(step, step)
                    return
                  }
                }
              }

              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                send()
              }
            }}
            onFocus={event => alignSelection(event.currentTarget)}
            onBlur={() => {
              setSelectedTag(null)
              setMention(null)
              setPromptQuery(null)
            }}
            onPaste={(event) => {
              alignSelection(event.currentTarget)
              const pasted = splitTransferFiles(event.clipboardData)
              if (pasted.files.length > 0 || pasted.directories.length > 0) {
                event.preventDefault()
                void importFiles(event.clipboardData, 'paste')
                return
              }
              const text = event.clipboardData.getData('text/plain')
              if (clipboardFileHint(event.clipboardData)) {
                event.preventDefault()
                void pasteSystemClipboard()
                return
              }
              if (shouldCreateTextAttachment(text)) {
                event.preventDefault()
                void pasteTextAttachment(text)
                return
              }
              // 部分系统剪贴板内容（图片/文件）在 clipboardData 里看不到文件也没有文本：经主进程读取兜底。
              if (!text && (event.clipboardData.types?.length ?? 0) > 0) {
                event.preventDefault()
                void pasteSystemClipboard()
              }
            }}
            onClick={event => {
              const node = event.currentTarget
              alignSelection(node)
              if (node.selectionStart !== node.selectionEnd) return
              if (!atomicSpans.some(span => span.end === node.selectionStart)) updateFromText(input, node.selectionStart)
            }}
            placeholder={
              compacting
                ? '正在压缩上下文，完成后可继续输入'
                : mode === 'agent'
                  ? mentionEnabled
                    ? '输入任务，@ 引用项目文件，# 引用专家'
                    : '输入任务，# 引用专家'
                  : '输入任务'
            }
            rows={1}
          />
        </div>

        {controls}
        {dragging ? <p className="composer-drop-hint">{toolsOn ? '松开以添加文件或引用文件夹' : '松开以添加文件'}</p> : null}
      </div>
      <PromptLibraryMenu
        open={promptMenuOpen}
        onClose={() => setPromptMenuOpen(false)}
        mode={mode}
        projectId={activeProjectId}
        hasDraft={input.trim().length > 0}
        onInsert={(entry) => {
          setPromptMenuOpen(false)
          void materializeEntry({
            entryId: entry.id,
            kind: entry.kind,
            scope: entry.scope,
            ...(entry.scope === 'project' && activeProjectId ? { projectId: activeProjectId } : {}),
          })
        }}
        onSaveAsTemplate={(scope) => saveCurrentToLibrary('template', scope)}
        onStashAsTask={() => saveCurrentToLibrary('task', 'project')}
        onManage={() => {
          setPromptMenuOpen(false)
          setSidePanelTab('todos')
          setSidePanelCollapsed(false)
          void window.nioma.ui?.set?.({ sidePanelTab: 'todos', sidePanelCollapsed: false })?.catch?.(() => undefined)
        }}
      />

      <Modal
        open={pendingMaterialize !== null}
        onClose={() => setPendingMaterialize(null)}
        title="有引用已失效"
        description="逐项确认后可以移除失效项继续插入；已插入的正文与附件不会写入其他会话。"
        size="sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setPendingMaterialize(null)}>
              取消
            </Button>
            <Button
              variant="primary"
              onClick={() => {
                const issues = pendingMaterialize?.result.issues ?? []
                void resolvePendingMaterialize(issues.map((issue) => issue.refId ?? issue.token))
              }}
            >
              移除失效项并继续
            </Button>
          </>
        }
      >
        <ul className="library-issue-list">
          {(pendingMaterialize?.result.issues ?? []).map((issue, index) => (
            <li key={`${issue.refId ?? issue.token}:${index}`} className="library-issue-row">
              <code>{issue.token}</code>
              <span>{issue.message}</span>
            </li>
          ))}
        </ul>
      </Modal>

      <ComposerExtensions {...toolbar} />
    </div>
  )
}

function InlineFileLabel({ text, dir, preview }: { text: string; dir?: boolean; preview: boolean }): React.JSX.Element {
  const quoted = /^@[「【]/.test(text)
  const name = quoted ? text.slice(2, -1) : text.slice(1)
  return (
    <>
      <span className="mention-symbol">
        {text.slice(0, quoted ? 2 : 1)}
        <FileIcon name={name.replace(/ · [0-9]+$/, '')} isDir={!!dir} />
      </span>
      <span className="mention-filename">{name}</span>
      {quoted && <span className="mention-symbol mention-preview">{text.slice(-1)}{preview && <SearchIcon />}</span>}
    </>
  )
}
