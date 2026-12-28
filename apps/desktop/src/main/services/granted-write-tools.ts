import { access, mkdir, readFile } from 'node:fs/promises'
import { AsyncLocalStorage } from 'node:async_hooks'
import { constants, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { isAbsolute, join, resolve, dirname } from 'node:path'
import { createTwoFilesPatch, diffLines } from 'diff'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
import { describeError, type ChangedFile, type ProtectedWriteOperation } from '@nioma/protocol'
import {
  createPlaintextChangeBackupStore,
  type ChangeBackupStore,
} from '../storage/change-backup'
import { assertWriteGrant, resolveWorkspacePath, toReal, type WorkspaceGrant } from './workspace'
import {
  assertWriteVersion,
  atomicWriteFile,
  atomicWriteResolvedTarget,
  contentVersion,
  coordinationKey,
  fileConflictError,
  readDiskVersion,
  resolveWriteTarget,
  type FileCoordination,
  type ResolvedWriteTarget,
} from './file-coordination'

/**
 * 写入前复核（B1.1）：在 grant 校验之后、真实落盘之前执行。
 *
 * runtime 里实现为宿主 RPC（`projectWriteCheck`），所以「目录先获写授权、之后才被
 * 导入为项目」会在下一次写入时被最新项目登记表挡住；拒绍时抛出带中文说明的错误。
 */
export type WriteProtectionGuard = (
  paths: readonly string[],
  operation: ProtectedWriteOperation,
) => void | Promise<void>

const DIFF_LIMIT = 256_000

/** 内容指纹：撤销前用它与当前磁盘内容比对，发现后续编辑。 */
export function hashContent(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

interface ChangeEntry {
  /** 面向用户的路径（首次写入时的请求路径，可能是软链接）。 */
  path: string
  before: string | null
  beforeHash: string | null
  after: string
  afterHash: string
  isNew: boolean
  backupPath: string | null
  afterBackupPath: string | null
  /** 增量推送是否已经报过这个版本；写入后置脏，推送后清掉。 */
  dirty: boolean
  /** 经软链接写入时的真实目标路径（撤销按它定位，保留链接）。 */
  targetPath?: string
}

interface WriteJournalLine {
  sessionId?: string
  runId?: string
  path: string
  targetPath?: string
  isNew: boolean
  beforeHash: string | null
  afterHash: string
  backupPath: string | null
  afterBackupPath: string | null
  at: number
}

export class ChangeCollector {
  private readonly entries = new Map<string, ChangeEntry>()
  /** 已准备但尚未确认落盘的写入；目标写失败时不会进入总账。 */
  private readonly pending = new Map<string, ChangeEntry>()
  private backupSeq = 0

  /**
   * @param backupDir When set, the original content of each touched file is
   *   persisted here BEFORE the target is written, so a backup failure leaves
   *   the target byte-for-byte untouched and a crash stays traceable.
   * @param meta Session/turn identifiers written into the run journal.
   */
  /** 本轮写入日志的累计行（用于一次性写入加密日志文件）。 */
  private journalLines: unknown[] = []
  private readonly backupStore: ChangeBackupStore

  constructor(
    private readonly backupDir: string | null = null,
    private readonly meta: { sessionId?: string; runId?: string } = {},
    options: { backupStore?: ChangeBackupStore } = {},
  ) {
    this.backupStore = options.backupStore ?? createPlaintextChangeBackupStore()
  }

  /**
   * 写入前：保存原始内容与写入意图、生成写入后的快照。
   * 这里抛错时调用方还没有动目标文件，原文件保持不变。
   */
  prepareWrite(
    path: string,
    before: string | null,
    after: string,
    options: { targetPath?: string } = {},
  ): void {
    const targetPath = options.targetPath && options.targetPath !== path ? options.targetPath : undefined
    const entryKey = targetPath ?? path
    const existing = this.entries.get(entryKey)
    const beforeHash = existing ? existing.beforeHash : before === null ? null : hashContent(before)
    const afterHash = hashContent(after)

    let backupPath = existing?.backupPath ?? null
    let isNew = existing ? existing.isNew : before === null

    if (this.backupDir) {
      // 备份写入失败（含密钥不可用/启动门禁阻塞）时抛出，调用方尚未修改目标文件。
      if (!existing && before !== null) {
        backupPath = this.backupStore.writeFile(
          this.backupDir,
          `${this.backupSeq++}.bak`,
          before,
        )
      }
      const afterBackupPath = this.backupStore.writeFile(
        this.backupDir,
        `${this.backupSeq++}.after.bak`,
        after,
      )
      this.appendJournal({
        ...(this.meta.sessionId ? { sessionId: this.meta.sessionId } : {}),
        ...(this.meta.runId ? { runId: this.meta.runId } : {}),
        path,
        isNew,
        beforeHash,
        afterHash,
        backupPath,
        afterBackupPath,
        at: Date.now(),
        ...(targetPath ? { targetPath } : {}),
      })
      this.pending.set(path, {
        path: existing?.path ?? path,
        before: existing ? existing.before : before,
        beforeHash,
        after,
        afterHash,
        isNew,
        backupPath,
        afterBackupPath,
        ...(targetPath ? { targetPath } : {}),
        dirty: true,
      })
      return
    }

    this.pending.set(path, {
      path: existing?.path ?? path,
      before: existing ? existing.before : before,
      beforeHash,
      after,
      afterHash,
      isNew,
      backupPath,
      afterBackupPath: null,
      ...(targetPath ? { targetPath } : {}),
      dirty: true,
    })
  }

  /** 目标文件已成功写入后提交改动条目。 */
  commitWrite(path: string): void {
    const staged = this.pending.get(path)
    if (!staged) return
    this.pending.delete(path)
    const entryKey = staged.targetPath ?? staged.path
    const existing = this.entries.get(entryKey)
    if (existing) {
      // 同一轮多次写入（含经由不同软链接别名写同一真实目标）：
      // 保留第一次的 before / 备份与展示路径，只更新最终内容与摘要。
      this.entries.set(entryKey, {
        ...existing,
        after: staged.after,
        afterHash: staged.afterHash,
        afterBackupPath: staged.afterBackupPath,
        ...(staged.targetPath
          ? { targetPath: staged.targetPath }
          : existing.targetPath
            ? { targetPath: existing.targetPath }
            : {}),
        dirty: true,
      })
      return
    }
    this.entries.set(entryKey, staged)
  }

  private appendJournal(line: WriteJournalLine): void {
    if (!this.backupDir) return
    this.journalLines.push(line)
    this.backupStore.writeJournal(this.backupDir, this.journalLines)
  }

  /**
   * 直接记录一次已完成写入（测试与不需要分步的调用方）。
   * 有备份目录时仍先写备份与快照，再进入总账。
   */
  track(
    path: string,
    before: string | null,
    after: string,
    options: { targetPath?: string } = {},
  ): void {
    this.prepareWrite(path, before, after, options)
    this.commitWrite(path)
  }

  /** 某个文件本轮最初的原始内容（撤销时作为三方合并的 base）。 */
  beforeOf(path: string): string | null | undefined {
    const entry = this.entries.get(path) ?? [...this.entries.values()].find((item) => item.path === path)
    if (!entry) return undefined
    return entry.before
  }

  /**
   * 自上次调用以来发生变化的文件，供流式阶段增量推送。
   *
   * `finalize` 是这一轮的权威总账，只在轮次结束时调用；流式界面要的是「刚刚
   * 这一步改了什么」，所以这里按脏标记取增量：写入置脏、取走即清。内容没有
   * 实际变化（写回同一份文本）的文件不推送，也不在总账里出现。
   */
  takeDelta(): ChangedFile[] {
    const files: ChangedFile[] = []

    for (const entry of this.entries.values()) {
      if (!entry.dirty) continue
      entry.dirty = false
      const change = describeChange(entry.path, entry)
      if (change) files.push(change)
    }

    return files
  }

  finalize(): ChangedFile[] {
    const files: ChangedFile[] = []

    for (const entry of this.entries.values()) {
      const change = describeChange(entry.path, entry)
      if (change) files.push(change)
    }

    return files
  }
}

/** 单文件改动视图；内容没有实际增删时返回 null（写回同一份文本不算改动）。 */
function describeChange(path: string, entry: ChangeEntry): ChangedFile | null {
  const parts = diffLines(entry.before ?? '', entry.after)
  let added = 0
  let removed = 0

  for (const part of parts) {
    const count = part.count ?? 0
    if (part.added) added += count
    if (part.removed) removed += count
  }

  if (added === 0 && removed === 0) return null
  const patch = createTwoFilesPatch(path, path, entry.before ?? '', entry.after, '', '', {
    context: 3,
  })
  const diffTruncated = patch.length > DIFF_LIMIT
  return {
    path,
    added,
    removed,
    diff: diffTruncated ? patch.slice(0, DIFF_LIMIT) : patch,
    isNew: entry.isNew,
    backupPath: entry.backupPath,
    beforeHash: entry.beforeHash,
    afterHash: entry.afterHash,
    afterBackupPath: entry.afterBackupPath,
    ...(entry.targetPath ? { targetPath: entry.targetPath } : {}),
    ...(diffTruncated ? { diffTruncated: true } : {}),
  }
}

/** 本次工具调用已锁定的真实写入目标；供 operations 核对链接未在加锁后被切换。 */
const writeTargetContext = new AsyncLocalStorage<{ requestedPath: string; targetPath: string }>()

function resolveLockTarget(
  rawPath: string,
  cwd: string,
  grants: WorkspaceGrant[],
): { requestedPath: string; targetPath: string } {
  const requestedPath = resolve(resolveWorkspacePath(rawPath, cwd))
  const resolved = resolveWriteTarget(requestedPath, grants)
  return { requestedPath, targetPath: resolved.targetPath }
}

function wrapToolWithFileLock<T extends ToolDefinition>(
  tool: T,
  grants: WorkspaceGrant[],
  coordination: FileCoordination | undefined,
): T {
  if (!coordination) return tool
  const base = tool.execute
  return {
    ...tool,
    async execute(toolCallId: unknown, params: unknown, signal: unknown, onUpdate: unknown, ctx: unknown) {
      const rawPath = (params as { path?: unknown } | null)?.path
      const ctxCwd = (ctx as { cwd?: string } | undefined)?.cwd
      const cwd = ctxCwd?.trim() ? ctxCwd : (grants[0]?.root ?? '.')
      const runBase = () =>
        Promise.resolve((base as (...args: unknown[]) => unknown)(toolCallId, params, signal, onUpdate, ctx))
      if (typeof rawPath !== 'string' || !rawPath.trim()) return runBase()
      // 解析真实写入目标（软链接按目标加锁，保证 alias 与真实路径串行化）；
      // 解析失败时仍先加请求路径的锁，让内部操作抛出准确错误。
      // 解析失败（悬空/循环/未授权）直接抛出稳定错误码：不能交给 Pi SDK
      // 的文件变更队列，它在遇到循环软链接时只会抛出原始 ELOOP。
      const target = resolveLockTarget(rawPath, cwd, grants)
      return coordination.coordinator.withFileLock(
        [target.targetPath],
        signal instanceof AbortSignal ? signal : undefined,
        () => writeTargetContext.run(target, runBase),
      )
    },
  } as T
}

/** 取当前调用锁定的目标并复核路径仍解析到同一真实目标。 */
function currentWriteTarget(requested: string, grants: WorkspaceGrant[]): ResolvedWriteTarget {
  const resolved = resolveWriteTarget(requested, grants)
  const locked = writeTargetContext.getStore()
  if (locked && locked.targetPath !== resolved.targetPath) {
    throw fileConflictError('软链接在加锁后切换了目标，已拒绝写入')
  }
  return resolved
}


/**
 * 参数落盘前的最后一道防线（第二十一轮）：模型生成的参数可能因输出截断/解析
 * 失败残缺（Pi 的 arguments 会退化成 `{}` 并带 argumentsError）。即使上层校验
 * 被绕过，有副作用的 write/edit 也绝不使用残缺参数创建空文件或覆盖文件。
 */
export function withStrictArgumentGuard<T extends ToolDefinition>(tool: T): T {
  const base = tool.execute
  return {
    ...tool,
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const args = params as Record<string, unknown> | null | undefined
      const invalid = (reason: string): never => {
        throw new Error(`${describeError('INVALID_TOOL_ARGUMENTS', `${tool.name}: ${reason}`)}`)
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        invalid('参数不是 JSON 对象')
      }
      const record = args as Record<string, unknown>
      if (typeof record.path !== 'string' || !record.path.trim()) {
        invalid('缺少 path')
      }
      if (tool.name === 'write') {
        if (typeof record.content !== 'string') invalid('缺少 content')
      } else if (tool.name === 'edit') {
        const edits = record.edits
        if (!Array.isArray(edits) || edits.length === 0) invalid('缺少 edits')
        for (const edit of edits as unknown[]) {
          if (!edit || typeof edit !== 'object') invalid('edit 项不是对象')
          const item = edit as { oldText?: unknown; newText?: unknown }
          if (typeof item.oldText !== 'string' || item.oldText.length === 0) invalid('oldText 为空')
          if (typeof item.newText !== 'string') invalid('newText 不是字符串')
        }
      }
      return (base as (...args: unknown[]) => unknown)(toolCallId, params, signal, onUpdate, ctx) as never
    },
  } as T
}

export function createGrantedWriteTool(
  grants: WorkspaceGrant[],
  collector: ChangeCollector,
  pi: PiModule,
  guard?: WriteProtectionGuard,
  coordination?: FileCoordination,
): ToolDefinition {
  const raw = pi.createWriteTool('.', {
    operations: {
      writeFile: async (path, content) => {
        // 区分请求路径 / 授权路径 / 协调键 / 真实写入目标：真实目标重新通过
        // WorkspaceGrant 检查，写入落在真实目标上，软链接本身保持不变。
        const target = currentWriteTarget(path, grants)
        const key = target.targetPath
        await guard?.(
          target.viaSymlink ? [target.requestedPath, target.targetPath] : [target.requestedPath],
          'write',
        )
        let beforeBuffer: Buffer | null = null
        try {
          beforeBuffer = await readFile(key)
        } catch (error) {
          if ((error as { code?: string }).code !== 'ENOENT') throw error
        }
        if (coordination) {
          // 版本校验在锁内、写入前执行：读取后/本 run 启动后被其他会话修改则拒绝覆盖。
          assertWriteVersion({
            pathKey: key,
            requestedPathKey: target.requestedPath,
            currentVersion: contentVersion(beforeBuffer),
            nextContent: content,
            coordination,
          })
        }
        const before = beforeBuffer ? beforeBuffer.toString('utf8') : null
        // 备份与意图先落盘；这里失败会直接抛出，目标文件保持不变。
        collector.prepareWrite(path, before, content, {
          ...(target.viaSymlink ? { targetPath: target.targetPath } : {}),
        })
        await atomicWriteResolvedTarget(target, content, {
          grants,
          expectedVersion: contentVersion(beforeBuffer),
        })
        collector.commitWrite(path)
        if (coordination) {
          coordination.tracker.observe(key, contentVersion(content))
          coordination.coordinator.recordWrite(key, coordination.runId)
        }
      },
      mkdir: async (dir) => {
        assertWriteGrant(dir, grants)
        await guard?.([dir], 'create')
        await mkdir(dir, { recursive: true })
      },
    },
  })
  return withStrictArgumentGuard(wrapToolWithFileLock(raw, grants, coordination))
}

/**
 * edit 工具失败分类（第五轮 P1）：只认 Pi SDK 明确抛出的错误文案，
 * 不改变 Pi SDK 的匹配算法、写盘时机与授权检查。未识别的错误原样抛出。
 */
export type EditFailureCode =
  | 'EDIT_TARGET_NOT_FOUND'
  | 'EDIT_TARGET_AMBIGUOUS'
  | 'EDIT_NO_CHANGE'
  | 'EDIT_OVERLAPPING_CHANGES'
  | 'EDIT_INVALID_ARGUMENT'
  | 'EDIT_PERMISSION_DENIED'

export function classifyEditFailure(message: string): EditFailureCode | null {
  if (/Could not find (?:the exact text|edits\[\d+\]) in /i.test(message)) return 'EDIT_TARGET_NOT_FOUND'
  if (/Found \d+ occurrences of (?:the text|edits\[\d+\]) in /i.test(message)) {
    return 'EDIT_TARGET_AMBIGUOUS'
  }
  if (/No changes made to /i.test(message)) return 'EDIT_NO_CHANGE'
  if (/edits\[\d+\] and edits\[\d+\] overlap in /i.test(message)) return 'EDIT_OVERLAPPING_CHANGES'
  if (/oldText must not be empty|Edit tool input is invalid/i.test(message)) {
    return 'EDIT_INVALID_ARGUMENT'
  }
  if (/Could not edit file: .*Error code: (?:EACCES|EPERM)/i.test(message)) {
    return 'EDIT_PERMISSION_DENIED'
  }
  return null
}

/** 每种 edit 失败给模型的可行动指引（模型看到的是带行动建议的错误），不是自动重试。 */
const EDIT_FAILURE_GUIDANCE: Record<EditFailureCode, string> = {
  EDIT_TARGET_NOT_FOUND:
    '未在当前文件中找到 oldText。若目标内容已经生效（原文已被改为 newText），无需重复编辑；否则请用 read 重新读取该文件的最新内容，确认 oldText 与文件正文逐字符一致（包含空白与换行）后再调用 edit；不要原样重复这次失败的请求，也不要用 write 覆盖整个文件。',
  EDIT_TARGET_AMBIGUOUS:
    'oldText 在文件中出现多次。请补充相邻行作为上下文，使 oldText 在文件中唯一；不要猜测是哪一处。',
  EDIT_NO_CHANGE:
    'newText 与 oldText 相同，替换后内容没有变化，不需要重复执行。若要改别的文字，请提供不同的 oldText / newText。',
  EDIT_OVERLAPPING_CHANGES:
    '同一调用里的多个 edits 目标区域互相重叠。请把它们合并为一个编辑，或改为互不重叠的目标。',
  EDIT_INVALID_ARGUMENT: 'edit 参数无效：edits 必须是非空数组，每项 oldText 与 newText 为非空字符串。',
  EDIT_PERMISSION_DENIED: '没有编辑该文件的权限。请检查文件是否只读，或路径是否在授权范围内。',
}

/** 供系统提示词的最小 edit 使用指引（不强制每次编辑前都重新 read）。 */
export const EDIT_RETRY_GUIDELINE =
  'edit 匹配失败时，先用 read 重新读取文件最新内容再重试；不要原样重复失败的 edit，也不要因为局部编辑失败就用 write 覆盖整个文件。'

/** 行首缩进内部子串命中（缩进不一致）被拒绝时的补充说明。 */
const EDIT_INDENT_MISMATCH_DETAIL =
  'oldText 只匹配到某一行行首缩进的内部（行首缩进不一致），会把缩进敏感内容（如 Python / YAML）改坏。' +
  '已拒绝本次编辑；请重新 read 该文件并按真实缩进提供完整的行内容。'

function normalizeEditNewlines(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function splitEditBom(text: string): { bom: string; text: string } {
  return text.startsWith('\uFEFF') ? { bom: '\uFEFF', text: text.slice(1) } : { bom: '', text }
}

/**
 * 等价复刻 Pi SDK 1.10.0 `normalizeForFuzzyMatch`（按已安装版本 dist 源码核对）：
 * NFKC → 每行 trimEnd → 智能引号 / 破折号 / 特殊空格归一。
 * 仅用于预测 Pi 的匹配位置，不修改 Pi SDK 的匹配实现。
 */
function normalizeForFuzzyMatch(text: string): string {
  return text
    .normalize('NFKC')
    .split('\n')
    .map((line) => line.trimEnd())
    .join('\n')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, ' ')
}

interface EditMatchPrediction {
  found: boolean
  index: number
  matchLength: number
  usedFuzzyMatch: boolean
}

/** 等价复刻 Pi SDK 1.10.0 `fuzzyFindText`：先精确 indexOf，失败再按 fuzzy 归一后的内容 indexOf。 */
function predictEditMatch(content: string, oldText: string): EditMatchPrediction {
  const exactIndex = content.indexOf(oldText)
  if (exactIndex !== -1) {
    return { found: true, index: exactIndex, matchLength: oldText.length, usedFuzzyMatch: false }
  }
  const fuzzyContent = normalizeForFuzzyMatch(content)
  const fuzzyOldText = normalizeForFuzzyMatch(oldText)
  const fuzzyIndex = fuzzyContent.indexOf(fuzzyOldText)
  if (fuzzyIndex === -1) {
    return { found: false, index: -1, matchLength: 0, usedFuzzyMatch: false }
  }
  return { found: true, index: fuzzyIndex, matchLength: fuzzyOldText.length, usedFuzzyMatch: true }
}

/** 等价复刻 Pi SDK 1.10.0 `countOccurrences`。 */
function countFuzzyOccurrences(content: string, oldText: string): number {
  return normalizeForFuzzyMatch(content).split(normalizeForFuzzyMatch(oldText)).length - 1
}

function collectEditOldTexts(edits: readonly unknown[]): string[] {
  const oldTexts: string[] = []
  for (const entry of edits) {
    if (entry && typeof entry === 'object' && typeof (entry as { oldText?: unknown }).oldText === 'string') {
      oldTexts.push((entry as { oldText: string }).oldText)
    }
  }
  return oldTexts
}

/**
 * 按 Pi SDK 1.10.0 的真实匹配顺序（BOM 剥离 → LF 规范化 → 精确 / 模糊 indexOf）预测每条编辑
 * 的命中位置，返回第一条「只命中某行行首缩进内部」的危险 oldText；全部安全（或 Pi 会自行拒绝）
 * 时返回 null。
 *
 * 复刻原因：原实现用原文做精确 indexOf，命中不了 Pi 的模糊路径（行尾空白 trimEnd、NFKC、
 * 智能引号等），`  run()` 这样的 oldText 会在 `    run()  ` 上模糊命中到缩进内部并把缩进改坏。
 * 这里直接在与 Pi 相同的 base 内容与匹配顺序上取位置，因此不会因规范化前后字符长度变化而错位。
 */
export function findUnsafeIndentationEdit(content: string, oldTexts: readonly string[]): string | null {
  const { text } = splitEditBom(content)
  const normalizedContent = normalizeEditNewlines(text)
  const normalizedEdits = oldTexts.map(normalizeEditNewlines)
  // oldText 为空时 Pi 直接抛参数错误，不会写盘。
  if (normalizedEdits.some((oldText) => oldText.length === 0)) return null

  const usedFuzzyMatch = normalizedEdits.some(
    (oldText) => predictEditMatch(normalizedContent, oldText).usedFuzzyMatch,
  )
  // 与 Pi 一致：只要任一 edit 需要模糊路径，全部 edit 都在 fuzzy 归一后的 base 上匹配。
  const base = usedFuzzyMatch ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent

  for (const oldText of normalizedEdits) {
    const match = predictEditMatch(base, oldText)
    if (!match.found) continue
    // 多个候选由 Pi 的重复目标检查拒绝，不会写盘。
    if (countFuzzyOccurrences(base, oldText) > 1) continue
    // oldText 不以空白开头时，命中在缩进之后是正常匹配（行内片段替换），不能拒绝。
    if (!/^[ \t]/.test(normalizeForFuzzyMatch(oldText))) continue
    const first = match.index
    const lineStart = base.lastIndexOf('\n', first - 1) + 1
    if (first === lineStart) continue
    if (/^[ \t]+$/.test(base.slice(lineStart, first))) return oldText
  }
  return null
}

export function editFailureMessage(code: EditFailureCode, original: string): string {
  return `${describeError(code)}。${EDIT_FAILURE_GUIDANCE[code]}\n（原始错误：${original}）`
}

export interface EditGuardOptions {
  /** 兼容保留的前置读取通道：提供时在调用 Pi 前用磁盘内容预判一次缩进安全。 */
  readContent?: (requestedPath: string, cwd: string | undefined) => Promise<string | null>
  /** 可选：把本次 edit 输入交给工具实现，便于在真正写盘前用 Pi 实际读到的内容复核。 */
  onEditInput?: (input: unknown, ctx: unknown) => void
}

async function assertSafeEditIndentation(
  input: unknown,
  ctx: unknown,
  guard: EditGuardOptions,
): Promise<void> {
  if (!guard.readContent) return
  const args = input as { path?: unknown; edits?: unknown } | null
  if (!args || typeof args.path !== 'string' || !Array.isArray(args.edits)) return
  const oldTexts = collectEditOldTexts(args.edits)
  if (oldTexts.length === 0) return
  const cwd = (ctx as { cwd?: string } | undefined)?.cwd
  const raw = await guard.readContent(args.path, cwd).catch(() => null)
  if (raw === null) return
  if (findUnsafeIndentationEdit(raw, oldTexts) !== null) {
    throw new Error(`${describeError('EDIT_TARGET_NOT_FOUND')}。${EDIT_INDENT_MISMATCH_DETAIL}`)
  }
}

/**
 * 把 edit 的英文/内部匹配失败包装为稳定的业务错误码 + 中文恢复指引。
 * 只翻译失败文案：授权/方案门禁等带协议码的错误（PATH_OUTSIDE_GRANT、
 * GRANT_READ_ONLY、PROJECT_PROTECTED 等）不会被匹配，原样抛出。
 *
 * 额外在调用前拦一类确定的误修改：oldText 只命中行首缩进内部（缩进不一致）。
 * 不改 Pi SDK 的匹配算法，不绕过授权检查，不改变写盘时机。
 */
export function withEditFailureGuidance<T extends ToolDefinition>(tool: T, guard?: EditGuardOptions): T {
  const base = tool.execute
  return {
    ...tool,
    promptGuidelines: [...(tool.promptGuidelines ?? []), EDIT_RETRY_GUIDELINE],
    async execute(toolCallId, input, signal, onUpdate, ctx) {
      try {
        if (guard) {
          guard.onEditInput?.(input, ctx)
          await assertSafeEditIndentation(input, ctx, guard)
        }
        return await base(toolCallId, input, signal, onUpdate, ctx)
      } catch (error) {
        if (error instanceof Error) {
          const code = classifyEditFailure(error.message)
          if (code) throw new Error(editFailureMessage(code, error.message))
        }
        throw error
      }
    },
  } as T
}

export function createGrantedEditTool(
  grants: WorkspaceGrant[],
  collector: ChangeCollector,
  pi: PiModule,
  guard?: WriteProtectionGuard,
  coordination?: FileCoordination,
): ToolDefinition {
  // Pi 通过 operations.readFile 实际读到的原文（按绝对路径）。缩进保护在 writeFile 前用这
  // 同一份内容复核：不再额外读一次磁盘，也不存在「预检查读取 → Pi 再读」之间被外部修改
  // 导致校验失效的空档（TOCTOU）。
  const readContents = new Map<string, string>()
  const editInputs = new Map<string, string[]>()
  /** 本次 edit 调用内 Pi 实际读取到的版本：写盘前再核对磁盘，挡住窗口期外部修改。 */
  const readVersions = new Map<string, string | null>()

  const resolveEditPath = (requestedPath: string, cwd: string | undefined): string | null => {
    const raw = requestedPath.trim()
    if (!raw) return null
    return isAbsolute(raw) ? raw : resolve(cwd?.trim() ? cwd : '.', raw)
  }

  const rememberEditInput = (input: unknown, ctx: unknown): void => {
    const args = input as { path?: unknown; edits?: unknown } | null
    if (!args || typeof args.path !== 'string' || !Array.isArray(args.edits)) return
    const absolute = resolveEditPath(args.path, (ctx as { cwd?: string } | undefined)?.cwd)
    if (!absolute) return
    const oldTexts = collectEditOldTexts(args.edits)
    if (oldTexts.length === 0) return
    editInputs.set(absolute, oldTexts)
  }

  const assertSafeAtWrite = (path: string): void => {
    const oldTexts = editInputs.get(path)
    const raw = readContents.get(path)
    if (!oldTexts || raw === undefined) return
    if (findUnsafeIndentationEdit(raw, oldTexts) !== null) {
      throw new Error(`${describeError('EDIT_TARGET_NOT_FOUND')}。${EDIT_INDENT_MISMATCH_DETAIL}`)
    }
  }

  const editTool = pi.createEditTool('.', {
    operations: {
      readFile: async (path) => {
        const target = currentWriteTarget(path, grants)
        const buffer = await readFile(target.targetPath)
        readContents.set(path, buffer.toString('utf8'))
        readVersions.set(path, contentVersion(buffer))
        // 同时按真实目标记一份，避免 Pi 内部路径归一差异导致查不到。
        readVersions.set(target.targetPath, contentVersion(buffer))
        return buffer
      },
      writeFile: async (path, content) => {
        const target = currentWriteTarget(path, grants)
        const key = target.targetPath
        assertSafeAtWrite(path)
        await guard?.(
          target.viaSymlink ? [target.requestedPath, target.targetPath] : [target.requestedPath],
          'edit',
        )
        const readVersion =
          readVersions.get(path) !== undefined ? readVersions.get(path) : readVersions.get(key)
        if (coordination) {
          const currentVersion = await readDiskVersion(key)
          if (readVersion !== undefined && readVersion !== currentVersion) {
            throw fileConflictError('文件在本次编辑读取之后、写盘之前被其他会话或外部修改')
          }
        }
        const before = existsSync(key) ? readFileSync(key, 'utf8') : null
        collector.prepareWrite(path, before, content, {
          ...(target.viaSymlink ? { targetPath: target.targetPath } : {}),
        })
        await atomicWriteResolvedTarget(target, content, {
          grants,
          expectedVersion: readVersion,
        })
        collector.commitWrite(path)
        readVersions.delete(path)
        readVersions.delete(key)
        if (coordination) {
          coordination.tracker.observe(key, contentVersion(content))
          coordination.coordinator.recordWrite(key, coordination.runId)
        }
      },
      access: async (path) => {
        const target = resolveWriteTarget(path, grants)
        await access(target.targetPath, constants.R_OK | constants.W_OK)
      },
    },
  })
  return withStrictArgumentGuard(
    withEditFailureGuidance(wrapToolWithFileLock(editTool, grants, coordination), {
      onEditInput: rememberEditInput,
    }),
  )
}
