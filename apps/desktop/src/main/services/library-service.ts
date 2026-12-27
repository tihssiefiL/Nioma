import { randomUUID } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join, relative, resolve as resolvePath, sep } from 'node:path'
import {
  assertWorkspaceActive,
  isWorkspacePending,
  workspaceRootOf,
} from './workspace-authorization'
import {
  describeError,
  findTokenSpans,
  isRefSpanValid,
  libraryExcerpt,
  libraryTitleFromBody,
  normalizeLibraryScope,
  sanitizeSavedContent,
  SAVED_CONTENT_VERSION,
  scopeMatches,
  TASK_RUN_STATUSES,
} from '@nioma/protocol'
import type {
  LibraryAsset,
  LibraryAttachmentInput,
  LibraryEntry,
  LibraryEntryKind,
  LibraryEntrySummary,
  LibraryMaterializeInput,
  LibraryMaterializeResult,
  LibraryPreparedRef,
  LibraryPreviewInput,
  LibraryPreviewResult,
  LibraryResolveIssue,
  LibrarySaveInput,
  LibrarySaveRefInput,
  LibraryScopeRef,
  SavedContent,
  SavedRef,
  TaskRun,
  TaskRunStatus,
  TodoItem,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import {
  isProtectedStorageError,
  type ProtectedFileStorage,
} from '../storage/protected-file-storage'
import { withStorageTransactionAt } from '../storage/prototype/write-coordinator'
import { writeJsonFileAtomic } from '../storage/safe-file'
import type { AttachmentService } from './attachment-service'
import type { ProjectTodoStore } from './project-todo-store'

/** 与输入框草稿同一量级：再长就不像一条可恢复的输入内容。 */
export const MAX_LIBRARY_BODY_CHARS = 64_000
export const MAX_LIBRARY_TITLE_CHARS = 120
/** 库内独立资源的单文件上限：与附件上传的图片上限一致。 */
export const MAX_LIBRARY_ASSET_BYTES = 10 * 1024 * 1024
const MAX_RUN_HISTORY = 10
const MAX_PREVIEW_TEXT_BYTES = 256 * 1024
const MAX_PREVIEW_IMAGE_BYTES = 2 * 1024 * 1024
const ASSET_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/

interface TemplatesShape {
  version: 1
  entries: LibraryEntry[]
}

interface ProjectLookup {
  getProject(id: string):
    | {
        id: string
        root: string
        workspaceBinding?: import('@nioma/protocol').ProjectWorkspaceBinding
      }
    | undefined
}

export interface LibraryServiceOptions {
  todos: ProjectTodoStore
  attachments: AttachmentService
  projects?: ProjectLookup
  templatesPath?: string
  assetsDir?: string
  /** 加密实验模式：模板与库资源落密文（不写明文 library-templates/library-assets）。 */
  storage?: ProtectedFileStorage
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeAssetId(id: string): void {
  if (!ASSET_ID_PATTERN.test(id)) throw new Error('资源 ID 无效')
}

function sanitizeEntry(raw: unknown): LibraryEntry | null {
  if (!isObject(raw)) return null
  if (typeof raw.id !== 'string' || !raw.id) return null
  if (raw.kind !== 'template') return null
  if (raw.scope !== 'global' && raw.scope !== 'project') return null
  if (typeof raw.title !== 'string') return null
  const content = sanitizeSavedContent(raw.content)
  if (!content) return null
  return {
    id: raw.id,
    kind: 'template',
    scope: raw.scope,
    ...(raw.scope === 'project' && typeof raw.projectId === 'string'
      ? { projectId: raw.projectId }
      : {}),
    title: raw.title,
    pinned: raw.pinned === true,
    rank: typeof raw.rank === 'number' && Number.isFinite(raw.rank) ? raw.rank : 0,
    revision: typeof raw.revision === 'number' && raw.revision > 0 ? raw.revision : 1,
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : 0,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : 0,
    content,
  }
}

function legacyContent(item: TodoItem): SavedContent {
  return {
    version: SAVED_CONTENT_VERSION,
    body: item.text,
    refs: [],
    attachments: [],
    slots: [],
  }
}

function taskEntry(item: TodoItem): LibraryEntry {
  return {
    id: item.id,
    kind: 'task',
    scope: 'project',
    projectId: item.projectId,
    title: item.title?.trim() || libraryTitleFromBody(item.text, '待办'),
    pinned: item.pinned === true,
    rank: item.rank ?? 0,
    revision: item.revision ?? 1,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    content: item.content ?? legacyContent(item),
    done: item.done,
    ...(item.run ? { run: item.run } : {}),
  }
}

function taskSummary(item: TodoItem): LibraryEntrySummary {
  const content = item.content ?? legacyContent(item)
  const title = item.title?.trim() || libraryTitleFromBody(item.text, '待办')
  return {
    id: item.id,
    kind: 'task',
    scope: 'project',
    projectId: item.projectId,
    title,
    excerpt: item.content ? libraryExcerpt(item.content.body) : item.text,
    pinned: item.pinned === true,
    rank: item.rank ?? 0,
    revision: item.revision ?? 1,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    done: item.done,
    attachmentCount: content.attachments.length,
    refCount: content.refs.length,
    ...(item.run ? { run: item.run } : {}),
    ...(item.content ? {} : { legacy: true }),
  }
}

function templateSummary(entry: LibraryEntry): LibraryEntrySummary {
  return {
    id: entry.id,
    kind: 'template',
    scope: entry.scope,
    ...(entry.projectId ? { projectId: entry.projectId } : {}),
    title: entry.title,
    excerpt: libraryExcerpt(entry.content.body),
    pinned: entry.pinned,
    rank: entry.rank,
    revision: entry.revision,
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
    attachmentCount: entry.content.attachments.length,
    refCount: entry.content.refs.length,
  }
}

function assetPathSafe(name: string): string {
  return basename(name).replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || 'asset'
}

/**
 * 任务库与提示词模板的主进程服务。
 *
 * - 任务仍落在 ProjectTodoStore（todos.json），库只在其上维护详情、资源与执行记录；
 * - 模板独立落在 library-templates.json；
 * - 附件资源固化在 library-assets/<assetId>，先写临时文件再原子改名，引用不可原地覆盖。
 * 范围和归属在每次调用时按真实 projectId 检查，渲染层只传受控 ID。
 */
export class LibraryService {
  private readonly todos: ProjectTodoStore
  private readonly attachments: AttachmentService
  private readonly projects?: ProjectLookup
  private readonly templatesPath: string
  private readonly assetsDir: string
  private readonly storage: ProtectedFileStorage | undefined

  constructor(options: LibraryServiceOptions) {
    this.todos = options.todos
    this.attachments = options.attachments
    this.projects = options.projects
    this.storage = options.storage
    const base = getConfigDir()
    this.templatesPath = options.templatesPath ?? join(base, 'library-templates.json')
    this.assetsDir = options.assetsDir ?? join(base, 'library-assets')
  }

  list(input: {
    kind?: LibraryEntryKind
    scope: LibraryScopeRef['scope']
    projectId?: string
    query?: string
  }): LibraryEntrySummary[] {
    const scope = normalizeLibraryScope({ scope: input.scope, projectId: input.projectId })
    const query = (input.query ?? '').trim().toLowerCase()
    const matches = (summary: LibraryEntrySummary, body: string, assetNames: string[]): boolean => {
      if (!query) return true
      if (summary.title.toLowerCase().includes(query)) return true
      if (body.toLowerCase().includes(query)) return true
      return assetNames.some((name) => name.toLowerCase().includes(query))
    }

    const summaries: LibraryEntrySummary[] = []
    if (!input.kind || input.kind === 'task') {
      if (scope.scope === 'project') {
        const items = this.todos.list(scope.projectId)
        for (const item of items) {
          const summary = taskSummary(item)
          if (matches(summary, item.content?.body ?? item.text, item.content?.attachments.map((a) => a.name) ?? [])) {
            summaries.push(summary)
          }
        }
      }
    }
    if (!input.kind || input.kind === 'template') {
      for (const entry of this.loadTemplates()) {
        if (!scopeMatches(entry, scope)) continue
        const summary = templateSummary(entry)
        if (matches(summary, entry.content.body, entry.content.attachments.map((a) => a.name))) {
          summaries.push(summary)
        }
      }
    }
    return sortSummaries(summaries)
  }

  get(input: { kind: LibraryEntryKind; scope: LibraryScopeRef['scope']; projectId?: string; id: string }): LibraryEntry {
    const scope = normalizeLibraryScope({ scope: input.scope, projectId: input.projectId })
    if (input.kind === 'task') {
      if (scope.scope !== 'project') throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
      const item = this.todos.get(scope.projectId, input.id)
      if (!item) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND'))
      return taskEntry(item)
    }
    const entry = this.findTemplate(scope, input.id)
    return entry
  }

  private withTx<T>(label: string, fn: () => T): T {
    if (!this.storage) return fn()
    return withStorageTransactionAt(join(this.storage.rootDir, '.library-tx-anchor'), label, fn)
  }

  save(input: LibrarySaveInput): LibraryEntry {
    return this.withTx('library-save', () => this.saveImpl(input))
  }

  private saveImpl(input: LibrarySaveInput): LibraryEntry {
    const scope = normalizeLibraryScope({ scope: input.scope, projectId: input.projectId })
    if (input.kind === 'task' && scope.scope !== 'project') {
      throw new Error(describeError('LIBRARY_SCOPE_MISMATCH', '任务必须归属项目'))
    }
    if (!input.copyFromEntry && typeof input.body !== 'string') {
      throw new Error(describeError('LIBRARY_REF_INVALID', '正文无效'))
    }
    const bodyInput = input.body ?? ''
    if (bodyInput.length > MAX_LIBRARY_BODY_CHARS) {
      throw new Error(describeError('LIBRARY_CONTENT_TOO_LARGE', `正文超过 ${MAX_LIBRARY_BODY_CHARS} 字符`))
    }
    const title = (input.title ?? '').trim().slice(0, MAX_LIBRARY_TITLE_CHARS)

    if (input.copyFromEntry) {
      const source = this.get({
        kind: input.copyFromEntry.kind,
        scope: input.copyFromEntry.scope,
        projectId: input.copyFromEntry.projectId,
        id: input.copyFromEntry.id,
      })
      if (
        scope.scope === 'global' &&
        source.content.refs.some((ref) => ref.source === 'project' || ref.source === 'external')
      ) {
        throw new Error(
          describeError('LIBRARY_REF_INVALID', '全局提示词不能携带项目目录引用，请改为副本或移除'),
        )
      }
      const copied: SavedContent = {
        version: SAVED_CONTENT_VERSION,
        body: source.content.body,
        refs: source.content.refs.map((ref) => ({ ...ref, id: randomUUID() })),
        // 资源只读不可覆盖，允许两个条目共享同一份库内副本。
        attachments: source.content.attachments.map((asset) => ({ ...asset })),
        slots: [],
      }
      return this.persistContent({
        input,
        scope,
        title: title || source.title,
        content: copied,
      })
    }

    // 只改标题/正文：以既有内容为底，按正文中仍出现的标记重算区间，保留附件。
    if (input.id && !input.asCopy && input.preserveContent) {
      const existing = this.get({
        kind: input.kind,
        scope: scope.scope,
        projectId: scope.projectId,
        id: input.id,
      })
      if (typeof input.body !== 'string') throw new Error(describeError('LIBRARY_REF_INVALID', '正文无效'))
      const removeIds = new Set(input.removeAssetIds ?? [])
      const attachments = existing.content.attachments.filter((asset) => !removeIds.has(asset.id))
      const uniqueByToken = new Map<string, SavedRef>()
      for (const ref of existing.content.refs) {
        if (ref.source === 'asset' && removeIds.has(ref.assetId)) continue
        if (!uniqueByToken.has(ref.token)) uniqueByToken.set(ref.token, ref)
      }
      const refs: SavedRef[] = []
      for (const [token, template] of uniqueByToken) {
        for (const span of findTokenSpans(input.body, token)) {
          refs.push({ ...template, id: randomUUID(), token, start: span.start, end: span.end })
        }
      }
      refs.sort((a, b) => a.start - b.start)
      const content: SavedContent = {
        version: SAVED_CONTENT_VERSION,
        body: input.body,
        refs,
        attachments,
        slots: [],
      }
      const entry = this.persistContent({
        input,
        scope,
        title: title || libraryTitleFromBody(input.body, input.kind === 'task' ? '未命名任务' : '未命名提示词'),
        content,
      })
      if (removeIds.size > 0) this.sweepOrphans()
      return entry
    }

    // 全局模板不允许携带项目目录引用：直接拒绝，避免写入后才报错。
    for (const ref of input.refs ?? []) {
      validateRefInputPath(ref)
      if (
        scope.scope === 'global' &&
        (ref.source === 'project' || ref.source === 'external')
      ) {
        throw new Error(
          describeError('LIBRARY_REF_INVALID', '全局提示词不能携带项目目录引用，请改为副本或移除'),
        )
      }
    }

    const attachments: LibraryAsset[] = []
    /** 资源 ID → 正文里的标记（可能多个）。 */
    const assetTokens = new Map<string, string[]>()
    const bindToken = (assetId: string, token: string): void => {
      if (!token) return
      const list = assetTokens.get(assetId) ?? []
      if (!list.includes(token)) list.push(token)
      assetTokens.set(assetId, list)
    }

    let body = bodyInput

    // 1) 会话附件 → 库内独立资源
    for (const item of input.attachments ?? []) {
      const asset = this.copyAttachmentAsset(item)
      attachments.push(asset)
      bindToken(asset.id, item.token)
    }

    // 2) 全局模板：项目文件明确复制为副本
    for (const copy of input.copyProjectFiles ?? []) {
      const asset = this.copyProjectAsset(copy.projectId, copy.path)
      attachments.push(asset)
      bindToken(asset.id, copy.token)
    }

    // 3) 会话生成文件 → 复制为库内资源，并改写正文标记
    for (const ref of input.refs ?? []) {
      if (ref.source !== 'generated') continue
      if (!ref.sessionId) throw new Error(describeError('LIBRARY_REF_INVALID', '缺少来源会话'))
      const asset = this.copyGeneratedAsset(ref.sessionId, ref.path)
      const spans = findTokenSpans(body, ref.token)
      if (spans.length === 0) continue
      let token = `@「${asset.name.replace(/[「」\r\n]/g, '_')}」`
      for (let n = 2; body.includes(token); n++) {
        token = `@「${asset.name.replace(/[「」\r\n]/g, '_')} · ${n}」`
      }
      // 从后往前替换，避免前面的替换移动后面的位置。
      for (let i = spans.length - 1; i >= 0; i--) {
        const span = spans[i]!
        body = body.slice(0, span.start) + token + body.slice(span.end)
      }
      attachments.push(asset)
      bindToken(asset.id, token)
    }

    // 4) 引用与区间：按最终正文逐项校验
    const refs: SavedRef[] = []
    const addRefSpans = (token: string, make: () => SavedRef): void => {
      if (!token) return
      for (const span of findTokenSpans(body, token)) {
        refs.push({ ...make(), token, start: span.start, end: span.end })
      }
    }

    for (const asset of attachments) {
      for (const token of assetTokens.get(asset.id) ?? []) {
        addRefSpans(token, () =>
          ({ id: randomUUID(), source: 'asset', token, start: 0, end: 0, assetId: asset.id }) as SavedRef,
        )
      }
    }

    for (const ref of input.refs ?? []) {
      if (ref.source === 'generated') continue
      addRefSpans(
        ref.token,
        () =>
          ({
            id: randomUUID(),
            source: ref.source,
            token: ref.token,
            start: 0,
            end: 0,
            path: ref.path,
            ...(ref.source === 'project' ? { dir: ref.dir === true } : {}),
          }) as SavedRef,
      )
    }

    refs.sort((a, b) => a.start - b.start)
    for (const ref of refs) {
      if (!isRefSpanValid(body, ref)) throw new Error(describeError('LIBRARY_REF_INVALID'))
    }

    const content: SavedContent = {
      version: SAVED_CONTENT_VERSION,
      body,
      refs: dedupeRefs(refs),
      attachments,
      slots: [],
    }

    return this.persistContent({ input, scope, title, content })
  }

  /** 把已构建好的内容写入任务清单或模板文件。 */
  private persistContent(args: {
    input: LibrarySaveInput
    scope: { scope: LibraryScopeRef['scope']; projectId?: string }
    title: string
    content: SavedContent
  }): LibraryEntry {
    const { input, scope, title, content } = args
    if (input.kind === 'task') {
      const item = this.todos.save(scope.projectId, {
        ...(input.id ? { id: input.id } : {}),
        ...(input.revision !== undefined ? { revision: input.revision } : {}),
        ...(input.asCopy ? { asCopy: true } : {}),
        title: title || libraryTitleFromBody(content.body, '未命名任务'),
        text: (title || libraryTitleFromBody(content.body, '未命名任务')).slice(0, 500),
        content,
      })
      return taskEntry(item)
    }

    const entries = this.loadTemplatesForWrite()
    const now = Date.now()
    if (input.id && !input.asCopy) {
      const index = entries.findIndex((entry) => entry.id === input.id && scopeMatches(entry, scope))
      if (index < 0) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND'))
      const existing = entries[index]!
      if (input.revision !== undefined && existing.revision !== input.revision) {
        throw new Error(describeError('LIBRARY_REVISION_CONFLICT'))
      }
      const next: LibraryEntry = {
        ...existing,
        title: title || libraryTitleFromBody(content.body, '未命名提示词'),
        content,
        revision: existing.revision + 1,
        updatedAt: now,
      }
      entries[index] = next
      this.writeTemplates(entries)
      return next
    }

    const entry: LibraryEntry = {
      id: randomUUID(),
      kind: 'template',
      scope: scope.scope,
      ...(scope.scope === 'project' && scope.projectId ? { projectId: scope.projectId } : {}),
      title: title || libraryTitleFromBody(content.body, '未命名提示词'),
      pinned: false,
      rank: 0,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      content,
    }
    entries.push(entry)
    this.writeTemplates(entries)
    return entry
  }

  remove(input: { kind: LibraryEntryKind; scope: LibraryScopeRef['scope']; projectId?: string; id: string }): void {
    this.withTx('library-remove', () => this.removeImpl(input))
  }

  private removeImpl(input: { kind: LibraryEntryKind; scope: LibraryScopeRef['scope']; projectId?: string; id: string }): void {
    const scope = normalizeLibraryScope({ scope: input.scope, projectId: input.projectId })
    if (input.kind === 'task') {
      if (scope.scope !== 'project') throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
      this.todos.remove(scope.projectId, input.id)
    } else {
      const entries = this.loadTemplatesForWrite()
      const next = entries.filter((entry) => !(entry.id === input.id && scopeMatches(entry, scope)))
      if (next.length === entries.length) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND'))
      this.writeTemplates(next)
    }
    this.sweepOrphans()
  }

  restore(input: { projectId: string; id: string }): LibraryEntry {
    const item = this.todos.restore(input.projectId, input.id)
    return taskEntry(item)
  }

  setPinned(input: {
    kind: LibraryEntryKind
    scope: LibraryScopeRef['scope']
    projectId?: string
    id: string
    pinned: boolean
  }): void {
    const scope = normalizeLibraryScope({ scope: input.scope, projectId: input.projectId })
    if (input.kind === 'task') {
      if (scope.scope !== 'project') throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
      this.todos.setPinned(scope.projectId, input.id, input.pinned)
      return
    }
    const entries = this.loadTemplatesForWrite()
    const index = entries.findIndex((entry) => entry.id === input.id && scopeMatches(entry, scope))
    if (index < 0) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND'))
    entries[index] = { ...entries[index]!, pinned: input.pinned, updatedAt: Date.now() }
    this.writeTemplates(entries)
  }

  setDone(input: { projectId: string; id: string; done: boolean }): LibraryEntry {
    const item = this.todos.setDone(input.projectId, input.id, input.done)
    return taskEntry(item)
  }

  reorder(input: { projectId: string; ids: string[] }): void {
    this.todos.setRanks(input.projectId, input.ids)
  }

  previewAsset(input: LibraryPreviewInput): LibraryPreviewResult {
    const entry = this.get({
      kind: input.kind,
      scope: input.scope,
      projectId: input.projectId,
      id: input.entryId,
    })
    const asset = entry.content.attachments.find((item) => item.id === input.assetId)
    if (!asset) throw new Error(describeError('LIBRARY_ASSET_MISSING'))
    const data = this.readAsset(asset)
    if (asset.kind === 'image') {
      if (data.length > MAX_PREVIEW_IMAGE_BYTES) {
        return { asset, truncated: true }
      }
      return {
        asset,
        dataUrl: `data:${asset.mimeType};base64,${data.toString('base64')}`,
        truncated: false,
      }
    }
    const encoded = data.toString('utf8')
    // 文本按字节截断后再次按字符解码，避免切断多字节字符。
    const truncated = data.length > MAX_PREVIEW_TEXT_BYTES
    const text = truncated ? data.subarray(0, MAX_PREVIEW_TEXT_BYTES).toString('utf8') : encoded
    return { asset, text, truncated }
  }

  /**
   * 插入/执行前的准备：校验引用、复制附件到目标会话、返回可直接写进输入框的内容。
   * 不写草稿、不创建模型请求；失效项逐项报告。
   */
  materialize(input: LibraryMaterializeInput): LibraryMaterializeResult {
    const scope = normalizeLibraryScope({ scope: input.scope, projectId: input.projectId })
    if (input.kind === 'task' && scope.scope !== 'project') {
      throw new Error(describeError('LIBRARY_SCOPE_MISMATCH'))
    }
    if (input.kind === 'task') this.todos.get(scope.projectId!, input.id)
    const entry =
      input.kind === 'task'
        ? this.get({ kind: 'task', scope: scope.scope, projectId: scope.projectId, id: input.id })
        : this.findTemplate(scope, input.id)

    const content = entry.content
    const removeSet = new Set(input.removeRefs ?? [])
    const issues: LibraryResolveIssue[] = []
    const prepared: LibraryPreparedRef[] = []
    const preparedByToken = new Map<string, LibraryPreparedRef>()
    const assetByToken = new Map<string, LibraryAsset>()

    // 资源：找到正文标记对应的 asset（用户已确认移除的引用不再报告）
    const dismissedAssets = new Set<string>()
    for (const asset of content.attachments) {
      const assetRefs = content.refs.filter((ref) => ref.source === 'asset' && ref.assetId === asset.id)
      if (assetRefs.length > 0 && assetRefs.every((ref) => removeSet.has(ref.id))) {
        dismissedAssets.add(asset.id)
      }
    }
    for (const ref of content.refs) {
      if (ref.source === 'asset') {
        const asset = content.attachments.find((item) => item.id === ref.assetId)
        if (asset) assetByToken.set(ref.token, asset)
        else if (!removeSet.has(ref.id)) {
          issues.push({
            refId: ref.id,
            token: ref.token,
            code: 'ASSET_MISSING',
            message: `附件「${ref.token.replace(/^@「|」$/g, '')}」已缺失`,
            fixable: 'remove',
          })
        }
      }
    }

    // 逐条引用校验
    for (const ref of content.refs) {
      if (removeSet.has(ref.id)) continue
      if (ref.source === 'project') {
        if (input.targetMode !== 'agent' || !input.targetProjectId) {
          issues.push({
            refId: ref.id,
            token: ref.token,
            code: 'FORBIDDEN',
            message: `Chat 模式不能访问项目路径：${ref.path}`,
            fixable: 'remove',
          })
          continue
        }
        const check = this.checkProjectRef(input.targetProjectId, ref.path, ref.dir)
        if (check) {
          issues.push({ refId: ref.id, token: ref.token, code: check.code, message: check.message, fixable: 'relink' })
          continue
        }
        const key = `${ref.token}`
        if (!preparedByToken.has(key)) {
          const item: LibraryPreparedRef = { token: ref.token, kind: 'project', path: ref.path, dir: ref.dir }
          preparedByToken.set(key, item)
          prepared.push(item)
        }
      } else if (ref.source === 'external') {
        if (input.targetMode !== 'agent') {
          issues.push({
            refId: ref.id,
            token: ref.token,
            code: 'FORBIDDEN',
            message: `Chat 模式不能访问外部目录：${ref.path}`,
            fixable: 'remove',
          })
          continue
        }
        const exists = existsSync(ref.path)
        if (!exists) {
          issues.push({
            refId: ref.id,
            token: ref.token,
            code: 'MISSING',
            message: `外部目录已不存在：${ref.path}`,
            fixable: 'relink',
          })
          continue
        }
        if (!preparedByToken.has(ref.token)) {
          const dir = (() => {
            try {
              return lstatSync(ref.path).isDirectory()
            } catch {
              return false
            }
          })()
          const item: LibraryPreparedRef = { token: ref.token, kind: 'external', path: ref.path, dir }
          preparedByToken.set(ref.token, item)
          prepared.push(item)
        }
      }
    }

    // 独立资源：复制到目标会话，得到新的附件与标记
    const materializedAssets = new Map<string, { attachment: NonNullable<LibraryPreparedRef['attachment']>; token: string }>()
    for (const asset of content.attachments) {
      const token = [...assetByToken.entries()].find(([, value]) => value.id === asset.id)?.[0]
      // 用户已确认移除该附件的全部引用时不再复制它。
      if (dismissedAssets.has(asset.id)) continue
      // 未出现在正文的附件也复制，保证附件栏内容不丢。
      try {
        const fresh = this.materializeAsset(input.sessionId, asset)
        if (token) {
          const item: LibraryPreparedRef = { token, kind: 'attachment', attachment: fresh }
          preparedByToken.set(token, item)
          prepared.push(item)
        } else {
          prepared.push({ token: `@「${asset.name}」`, kind: 'attachment', attachment: fresh })
        }
        materializedAssets.set(asset.id, { attachment: fresh, token: token ?? `@「${asset.name}」` })
      } catch {
        if (token) {
          issues.push({
            refId: undefined,
            assetId: asset.id,
            token,
            code: 'ASSET_MISSING',
            message: `附件「${asset.name}」无法写入目标会话（文件缺失或超过上限）`,
            fixable: 'remove',
          })
        }
      }
    }

    // 从后往前删除用户确认移除的标记
    let text = content.body
    const removedRefs = content.refs
      .filter((ref) => removeSet.has(ref.id))
      .sort((a, b) => b.start - a.start)
    for (const ref of removedRefs) {
      text = text.slice(0, ref.start) + text.slice(ref.end)
    }
    // 缺失资源的 token 在 removeRefs 里按 token 移除（编辑器场景里可能没有 refId）
    for (const refId of removeSet) {
      if (content.refs.some((ref) => ref.id === refId)) continue
      // 不是 refId 时按 token 处理：删除所有该标记出现
      if (refId.startsWith('@')) {
        text = text.split(refId).join('')
      }
    }
    text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')

    // 去重准备项（同 token 只保留首个）
    const deduped = [...preparedByToken.values()]
    for (const item of prepared) {
      if (item.kind === 'attachment' && !preparedByToken.has(item.token)) deduped.push(item)
    }

    return { text, refs: deduped, issues }
  }

  /* --- 执行记录 ---------------------------------------------------------- */

  startRun(input: { projectId: string; taskId: string; requestId: string }): TaskRun {
    if (!input.taskId || !input.requestId) throw new Error(describeError('LIBRARY_RUN_INVALID'))
    const item = this.todos.get(input.projectId, input.taskId)
    if (!item) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND'))
    const runs = item.runs ?? (item.run ? [item.run] : [])
    const previous = runs.find((run) => run.requestId === input.requestId)
    if (previous) return previous
    if (item.run && (item.run.status === 'starting' || item.run.status === 'running')) {
      throw new Error(describeError('LIBRARY_RUN_DUPLICATE'))
    }
    const now = Date.now()
    const run: TaskRun = {
      id: randomUUID(),
      requestId: input.requestId,
      taskId: input.taskId,
      entryRevision: item.revision ?? 1,
      status: 'starting',
      createdAt: now,
      updatedAt: now,
    }
    const nextRuns = [run, ...runs].slice(0, MAX_RUN_HISTORY)
    this.todos.setRun(input.projectId, input.taskId, run, nextRuns)
    return run
  }

  finishRun(input: {
    projectId: string
    taskId: string
    runId: string
    status: TaskRunStatus
    sessionId?: string
    turnId?: string
    error?: string
  }): TaskRun {
    if (!(TASK_RUN_STATUSES as readonly string[]).includes(input.status)) {
      throw new Error(describeError('LIBRARY_RUN_INVALID'))
    }
    const item = this.todos.get(input.projectId, input.taskId)
    if (!item) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND'))
    const runs = item.runs ?? (item.run ? [item.run] : [])
    const index = runs.findIndex((run) => run.id === input.runId)
    if (index < 0) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND', '执行记录不存在'))
    const previous = runs[index]!
    const terminal: TaskRunStatus[] = ['finished', 'failed', 'cancelled', 'unverified']
    // 竞态保护：轮次已经结束并回写终态时，迟到的「运行中」不能把它降级回去。
    const nextStatus =
      terminal.includes(previous.status) && input.status === 'running' ? previous.status : input.status
    const next: TaskRun = {
      ...previous,
      status: nextStatus,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.error ? { error: input.error } : {}),
      updatedAt: Date.now(),
    }
    const nextRuns = runs.map((run, i) => (i === index ? next : run))
    this.todos.setRun(input.projectId, input.taskId, next, nextRuns)
    return next
  }

  /** 启动时复核孤儿资源：只清理没有被任何存活/回收站条目或模板引用的文件。 */
  sweepOrphans(): number {
    if (this.storage) {
      const healthy = this.templatesReadable()
      if (!healthy) return 0
      const referenced = new Set<string>()
      for (const item of this.todos.allItems()) {
        for (const asset of item.content?.attachments ?? []) referenced.add(asset.id)
      }
      for (const entry of this.loadTemplates()) {
        for (const asset of entry.content.attachments) referenced.add(asset.id)
      }
      let removed = 0
      for (const rel of this.storage.listBlobPaths('assets/')) {
        const name = rel.slice('assets/'.length)
        if (!ASSET_ID_PATTERN.test(name)) continue
        if (referenced.has(name)) continue
        try {
          this.storage.deleteBlob(rel)
          removed += 1
        } catch {
          // 清理失败不影响主流程，下次启动再试。
        }
      }
      return removed
    }
    if (!existsSync(this.assetsDir)) return 0
    const healthy = this.templatesReadable()
    if (!healthy) return 0
    const referenced = new Set<string>()
    for (const item of this.todos.allItems()) {
      for (const asset of item.content?.attachments ?? []) referenced.add(asset.id)
    }
    for (const entry of this.loadTemplates()) {
      for (const asset of entry.content.attachments) referenced.add(asset.id)
    }
    let removed = 0
    for (const name of listDirSafe(this.assetsDir)) {
      if (!ASSET_ID_PATTERN.test(name)) continue
      if (referenced.has(name)) continue
      try {
        unlinkSync(join(this.assetsDir, name))
        removed += 1
      } catch {
        // 清理失败不影响主流程，下次启动再试。
      }
    }
    return removed
  }

  /* --- 内部：资产 -------------------------------------------------------- */

  private assetFilePath(id: string): string {
    safeAssetId(id)
    return join(this.assetsDir, id)
  }

  private assetRelPath(id: string): string {
    safeAssetId(id)
    return `assets/${id}`
  }

  private writeAsset(data: Buffer, meta: Omit<LibraryAsset, 'id' | 'size' | 'createdAt'>): LibraryAsset {
    if (data.length === 0) throw new Error(describeError('LIBRARY_ASSET_MISSING', '资源内容为空'))
    if (data.length > MAX_LIBRARY_ASSET_BYTES) {
      throw new Error(describeError('LIBRARY_ASSET_TOO_LARGE', `${data.length} 字节`))
    }
    const id = randomUUID()
    if (this.storage) {
      const rel = this.assetRelPath(id)
      this.storage.writeBlob(rel, data)
      const size = this.storage.blobSize(rel)
      if (size !== data.length) {
        try {
          this.storage.deleteBlob(rel)
        } catch {
          /* ignore */
        }
        throw new Error(describeError('LIBRARY_ASSET_MISSING', '写入校验失败'))
      }
      return {
        id,
        name: meta.name,
        mimeType: meta.mimeType,
        size: data.length,
        kind: meta.kind,
        source: meta.source,
        createdAt: Date.now(),
      }
    }
    mkdirSync(this.assetsDir, { recursive: true })
    const target = this.assetFilePath(id)
    const temp = `${target}.tmp-${randomUUID()}`
    writeFileSync(temp, data, { flag: 'wx' })
    const written = readFileSync(temp)
    if (written.length !== data.length) {
      unlinkSync(temp)
      throw new Error(describeError('LIBRARY_ASSET_MISSING', '写入校验失败'))
    }
    renameSync(temp, target)
    return {
      id,
      name: meta.name,
      mimeType: meta.mimeType,
      size: data.length,
      kind: meta.kind,
      source: meta.source,
      createdAt: Date.now(),
    }
  }

  private copyAttachmentAsset(input: LibraryAttachmentInput): LibraryAsset {
    let content: { attachment: import('@nioma/protocol').AttachmentInfo; data: Buffer }
    try {
      content = this.attachments.readContent(input.sessionId, input.attachmentId)
    } catch {
      throw new Error(describeError('LIBRARY_ASSET_MISSING', '附件不存在'))
    }
    const { attachment: info, data } = content
    const mimeType = info.mimeType
    const kind: LibraryAsset['kind'] =
      info.kind === 'image'
        ? 'image'
        : /^text\/|json|xml|yaml|javascript|typescript/.test(mimeType)
          ? 'text'
          : 'file'
    return this.writeAsset(data, {
      name: info.name,
      mimeType,
      kind,
      source: info.source === 'paste' ? 'paste' : 'upload',
    })
  }

  private copyProjectAsset(projectId: string, path: string): LibraryAsset {
    const project = this.projects?.getProject(projectId)
    if (!project) throw new Error(describeError('LIBRARY_SCOPE_MISMATCH', '来源项目不存在'))
    assertWorkspaceActive(project, '读取项目文件')
    const file = this.resolveInsideRoot(workspaceRootOf(project), path)
    if (!file) throw new Error(describeError('LIBRARY_REF_INVALID', `路径不在项目内：${path}`))
    const stat = lstatSync(file)
    if (!stat.isFile()) throw new Error(describeError('LIBRARY_REF_INVALID', `只能复制普通文件：${path}`))
    const data = readFileSync(file)
    return this.writeAsset(data, {
      name: basename(path),
      mimeType: guessMime(path),
      kind: /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(path) ? 'image' : 'file',
      source: 'project',
    })
  }

  private copyGeneratedAsset(sessionId: string, path: string): LibraryAsset {
    const file = this.attachments.generatedFilePath(sessionId, path)
    if (!existsSync(file)) throw new Error(describeError('LIBRARY_ASSET_MISSING', `生成文件不存在：${path}`))
    const stat = lstatSync(file)
    if (!stat.isFile()) throw new Error(describeError('LIBRARY_REF_INVALID', `只能复制普通文件：${path}`))
    const data = readFileSync(file)
    return this.writeAsset(data, {
      name: basename(path),
      mimeType: guessMime(path),
      kind: /\.(png|jpe?g|gif|webp|bmp)$/i.test(path) ? 'image' : 'file',
      source: 'generated',
    })
  }

  private materializeAsset(sessionId: string, asset: LibraryAsset) {
    const data = this.readAsset(asset)
    return this.attachments.importBytes(sessionId, data, asset.name, asset.mimeType)
  }

  private readAsset(asset: LibraryAsset): Buffer {
    if (this.storage) {
      try {
        const data = this.storage.readBlobOrNull(this.assetRelPath(asset.id))
        if (data === null) throw new Error(describeError('LIBRARY_ASSET_MISSING', asset.name))
        return data
      } catch (error) {
        if (isProtectedStorageError(error) && error.code === 'STORE_NOT_FOUND') {
          throw new Error(describeError('LIBRARY_ASSET_MISSING', asset.name))
        }
        throw error
      }
    }
    const path = this.assetFilePath(asset.id)
    if (!existsSync(path)) throw new Error(describeError('LIBRARY_ASSET_MISSING', asset.name))
    return readFileSync(path)
  }

  /* --- 内部：校验 -------------------------------------------------------- */

  private checkProjectRef(
    projectId: string,
    path: string,
    dir: boolean,
  ): { code: LibraryResolveIssue['code']; message: string } | null {
    const project = this.projects?.getProject(projectId)
    if (!project) return { code: 'FORBIDDEN', message: `项目不存在，无法解析引用：${path}` }
    if (isWorkspacePending(project)) {
      return { code: 'FORBIDDEN', message: `工作区待重新绑定/授权，无法解析引用：${path}` }
    }
    const absolute = this.resolveInsideRoot(workspaceRootOf(project), path)
    if (!absolute) return { code: 'OUTSIDE', message: `引用超出项目目录：${path}` }
    if (!existsSync(absolute)) return { code: 'MISSING', message: `引用的路径已不存在：${path}` }
    try {
      const stat = lstatSync(absolute)
      const isDir = stat.isDirectory()
      if (isDir !== dir) {
        return { code: 'TYPE_CHANGED', message: `引用的类型已变化（${dir ? '应为目录' : '应为文件'}）：${path}` }
      }
    } catch {
      return { code: 'MISSING', message: `引用的路径无法读取：${path}` }
    }
    return null
  }

  private resolveInsideRoot(root: string, path: string): string | null {
    if (!path || path.startsWith('/') || path.includes('\0')) return null
    const segments = path.split(/[\\/]/)
    if (segments.some((seg) => seg === '..')) return null
    let realRoot: string
    try {
      realRoot = realpathSync(root)
    } catch {
      return null
    }
    const candidate = resolvePath(realRoot, path)
    const lexicalRel = relative(realRoot, candidate)
    if (lexicalRel.startsWith('..') || lexicalRel.startsWith(sep) || lexicalRel.startsWith('/')) {
      return null
    }
    // 不存在的路径也返回（由调用方按 MISSING 报告）；存在的路径必须做真实路径检查，
    // 防止符号链接指向项目根之外。
    if (!existsSync(candidate)) return candidate
    let real: string
    try {
      real = realpathSync(candidate)
    } catch {
      return null
    }
    const rel = relative(realRoot, real)
    if (!rel || rel.startsWith('..') || rel.startsWith(sep) || rel.startsWith('/')) return null
    return real
  }

  /* --- 内部：模板文件 ---------------------------------------------------- */

  private readTemplatesRawEncrypted(): unknown {
    return this.storage!.readJsonOrNull<unknown>('templates.json')
  }

  private templatesReadable(): boolean {
    if (this.storage) {
      try {
        const parsed = this.readTemplatesRawEncrypted()
        if (parsed === null) return true
        return isObject(parsed) && Array.isArray(parsed.entries)
      } catch {
        return false
      }
    }
    if (!existsSync(this.templatesPath)) return true
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.templatesPath, 'utf8'))
      return isObject(parsed) && Array.isArray(parsed.entries)
    } catch {
      return false
    }
  }

  /** 写入前读取：文件损坏时拒绝写入，避免用空列表覆盖已有模板。 */
  private loadTemplatesForWrite(): LibraryEntry[] {
    if (this.storage) {
      if (!this.templatesReadable()) {
        throw new Error(describeError('LIBRARY_STORE_CORRUPT'))
      }
      return this.loadTemplatesRaw()
    }
    if (!existsSync(this.templatesPath)) return []
    if (!this.templatesReadable()) {
      throw new Error(describeError('LIBRARY_STORE_CORRUPT'))
    }
    return this.loadTemplatesRaw()
  }

  private loadTemplatesRaw(): LibraryEntry[] {
    if (this.storage) {
      const parsed = this.readTemplatesRawEncrypted()
      if (parsed === null) return []
      if (!isObject(parsed) || !Array.isArray(parsed.entries)) {
        throw new Error(describeError('LIBRARY_STORE_CORRUPT'))
      }
      return parsed.entries
        .map(sanitizeEntry)
        .filter((entry): entry is LibraryEntry => entry !== null)
    }
    if (!existsSync(this.templatesPath)) return []
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.templatesPath, 'utf8'))
      if (!isObject(parsed) || !Array.isArray(parsed.entries)) return []
      return parsed.entries
        .map(sanitizeEntry)
        .filter((entry): entry is LibraryEntry => entry !== null)
    } catch {
      // 文件损坏时读取为空，但 sweepOrphans 会通过 templatesReadable 暂停回收。
      return []
    }
  }

  private loadTemplates(): LibraryEntry[] {
    return this.loadTemplatesRaw()
  }

  private writeTemplates(entries: LibraryEntry[]): void {
    const payload: TemplatesShape = { version: 1, entries }
    if (this.storage) {
      this.storage.writeJson('templates.json', payload)
      return
    }
    writeJsonFileAtomic(this.templatesPath, payload)
  }

  private findTemplate(scope: LibraryScopeRef, id: string): LibraryEntry {
    const entry = this.loadTemplates().find((item) => item.id === id && scopeMatches(item, scope))
    if (!entry) throw new Error(describeError('LIBRARY_ENTRY_NOT_FOUND'))
    return entry
  }
}

function listDirSafe(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

function sortSummaries(list: LibraryEntrySummary[]): LibraryEntrySummary[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    if (a.rank !== b.rank) return a.rank - b.rank
    return b.createdAt - a.createdAt
  })
}

function dedupeRefs(refs: SavedRef[]): SavedRef[] {
  const seen = new Set<string>()
  const result: SavedRef[] = []
  for (const ref of refs) {
    const key = `${ref.start}:${ref.end}:${ref.source}`
    if (seen.has(key)) continue
    seen.add(key)
    result.push(ref)
  }
  return result
}

function validateRefInputPath(ref: LibrarySaveRefInput): void {
  if (!ref.token) throw new Error(describeError('LIBRARY_REF_INVALID', '引用缺少标记'))
  if (!ref.path) throw new Error(describeError('LIBRARY_REF_INVALID', '引用缺少路径'))
  if (ref.path.includes('\0')) throw new Error(describeError('LIBRARY_REF_INVALID', '路径无效'))
  if (ref.source === 'project' && (ref.path.startsWith('/') || ref.path.split(/[\\/]/).includes('..'))) {
    throw new Error(describeError('LIBRARY_REF_INVALID', `项目引用必须是相对路径：${ref.path}`))
  }
}

function guessMime(path: string): string {
  const ext = path.slice(path.lastIndexOf('.')).toLowerCase()
  const map: Record<string, string> = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.json': 'application/json',
    '.csv': 'text/csv',
    '.html': 'text/html',
    '.css': 'text/css',
    '.js': 'text/javascript',
    '.ts': 'text/typescript',
  }
  return map[ext] ?? 'application/octet-stream'
}
