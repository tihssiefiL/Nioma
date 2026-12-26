import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { createTwoFilesPatch, diffLines } from 'diff'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
import { describeError, type ChangedFile, type ProtectedWriteOperation } from '@nioma/protocol'
import { assertWriteGrant, type WorkspaceGrant } from './workspace'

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
  before: string | null
  beforeHash: string | null
  after: string
  afterHash: string
  isNew: boolean
  backupPath: string | null
  afterBackupPath: string | null
  /** 增量推送是否已经报过这个版本；写入后置脏，推送后清掉。 */
  dirty: boolean
}

interface WriteJournalLine {
  sessionId?: string
  runId?: string
  path: string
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
  constructor(
    private readonly backupDir: string | null = null,
    private readonly meta: { sessionId?: string; runId?: string } = {},
  ) {}

  /**
   * 写入前：保存原始内容与写入意图、生成写入后的快照。
   * 这里抛错时调用方还没有动目标文件，原文件保持不变。
   */
  prepareWrite(path: string, before: string | null, after: string): void {
    const existing = this.entries.get(path)
    const beforeHash = existing ? existing.beforeHash : before === null ? null : hashContent(before)
    const afterHash = hashContent(after)

    let backupPath = existing?.backupPath ?? null
    let isNew = existing ? existing.isNew : before === null

    if (this.backupDir) {
      mkdirSync(this.backupDir, { recursive: true })
      if (!existing && before !== null) {
        backupPath = join(this.backupDir, `${this.backupSeq++}.bak`)
        writeFileSync(backupPath, before, 'utf8')
      }
      const afterBackupPath = join(this.backupDir, `${this.backupSeq++}.after.bak`)
      writeFileSync(afterBackupPath, after, 'utf8')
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
      })
      this.pending.set(path, {
        before: existing ? existing.before : before,
        beforeHash,
        after,
        afterHash,
        isNew,
        backupPath,
        afterBackupPath,
        dirty: true,
      })
      return
    }

    this.pending.set(path, {
      before: existing ? existing.before : before,
      beforeHash,
      after,
      afterHash,
      isNew,
      backupPath,
      afterBackupPath: null,
      dirty: true,
    })
  }

  /** 目标文件已成功写入后提交改动条目。 */
  commitWrite(path: string): void {
    const staged = this.pending.get(path)
    if (!staged) return
    this.pending.delete(path)
    const existing = this.entries.get(path)
    if (existing) {
      // 同一轮多次写入：保留第一次的 before / 备份，只更新最终内容与摘要。
      this.entries.set(path, {
        ...existing,
        after: staged.after,
        afterHash: staged.afterHash,
        afterBackupPath: staged.afterBackupPath,
        dirty: true,
      })
      return
    }
    this.entries.set(path, staged)
  }

  private appendJournal(line: WriteJournalLine): void {
    if (!this.backupDir) return
    appendFileSync(join(this.backupDir, 'journal.jsonl'), `${JSON.stringify(line)}\n`, 'utf8')
  }

  /**
   * 直接记录一次已完成写入（测试与不需要分步的调用方）。
   * 有备份目录时仍先写备份与快照，再进入总账。
   */
  track(path: string, before: string | null, after: string): void {
    this.prepareWrite(path, before, after)
    this.commitWrite(path)
  }

  /** 某个文件本轮最初的原始内容（撤销时作为三方合并的 base）。 */
  beforeOf(path: string): string | null | undefined {
    const entry = this.entries.get(path)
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

    for (const [path, entry] of this.entries) {
      if (!entry.dirty) continue
      entry.dirty = false
      const change = describeChange(path, entry)
      if (change) files.push(change)
    }

    return files
  }

  finalize(): ChangedFile[] {
    const files: ChangedFile[] = []

    for (const [path, entry] of this.entries) {
      const change = describeChange(path, entry)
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
    ...(diffTruncated ? { diffTruncated: true } : {}),
  }
}

export function createGrantedWriteTool(
  grants: WorkspaceGrant[],
  collector: ChangeCollector,
  pi: PiModule,
  guard?: WriteProtectionGuard,
): ToolDefinition {
  return pi.createWriteTool('.', {
    operations: {
      writeFile: async (path, content) => {
        assertWriteGrant(path, grants)
        await guard?.([path], 'write')
        const before = existsSync(path) ? readFileSync(path, 'utf8') : null
        // 备份与意图先落盘；这里失败会直接抛出，目标文件保持不变。
        collector.prepareWrite(path, before, content)
        await writeFile(path, content, 'utf8')
        collector.commitWrite(path)
      },
      mkdir: async (dir) => {
        assertWriteGrant(dir, grants)
        await guard?.([dir], 'create')
        await mkdir(dir, { recursive: true })
      },
    },
  })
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
    '未在当前文件中找到 oldText。请用 read 重新读取该文件的最新内容，确认 oldText 与文件正文逐字符一致（包含空白与换行）后再调用 edit；不要原样重复这次失败的请求，也不要用 write 覆盖整个文件。',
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

function stripLeadingBom(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text
}

/**
 * 判断 oldText 是否只会命中了“某行行首缩进的内部”而不是行首/非空白文本。
 *
 * 只复现这一步判断（不走 Pi 的模糊归一化），用于拦截缩进不一致的误修改：
 * 例如文件行是 `    indented`，oldText 是 `  indented`，Pi 的 indexOf 会在
 * 偏移 2 处“精确”命中，结果把 4 空格缩进改成 2 空格。仅当旧文本在文件中
 * 恰好只有这一处命中时才拦截（多处命中交给 Pi 的重复目标拒绝）。
 */
function matchesInsideLineIndentation(content: string, oldText: string): boolean {
  // 只有 oldText 本身以空白开头时才可能把行首缩进截成两段（如 `    indented` 匹配
  // `  indented`）。若 oldText 从行内正文开始（前面是完整行缩进，如 `return x`），
  // 命中在缩进之后是正常匹配，不能拒绝。
  if (!/^[ \t]/.test(oldText)) return false
  const first = content.indexOf(oldText)
  if (first === -1) return false
  if (content.indexOf(oldText, first + 1) !== -1) return false
  const lineStart = content.lastIndexOf('\n', first - 1) + 1
  if (first === lineStart) return false
  return /^[ \t]+$/.test(content.slice(lineStart, first))
}

export function editFailureMessage(code: EditFailureCode, original: string): string {
  return `${describeError(code)}。${EDIT_FAILURE_GUIDANCE[code]}\n（原始错误：${original}）`
}

export interface EditGuardOptions {
  /** 读取待编辑文件的当前内容（路径解析失败 / 无权限时返回 null，交给 Pi 走原有错误）。 */
  readContent: (requestedPath: string, cwd: string | undefined) => Promise<string | null>
}

async function assertSafeEditIndentation(
  input: unknown,
  ctx: unknown,
  guard: EditGuardOptions,
): Promise<void> {
  const args = input as { path?: unknown; edits?: unknown } | null
  if (!args || typeof args.path !== 'string' || !Array.isArray(args.edits)) return
  const edits = args.edits.filter(
    (entry): entry is { oldText: string } =>
      !!entry &&
      typeof entry === 'object' &&
      typeof (entry as { oldText?: unknown }).oldText === 'string',
  )
  if (edits.length === 0) return
  const cwd = (ctx as { cwd?: string } | undefined)?.cwd
  const raw = await guard.readContent(args.path, cwd).catch(() => null)
  if (raw === null) return
  const content = normalizeEditNewlines(stripLeadingBom(raw))
  for (const edit of edits) {
    const oldText = normalizeEditNewlines(edit.oldText)
    if (!oldText) continue
    if (matchesInsideLineIndentation(content, oldText)) {
      throw new Error(`${describeError('EDIT_TARGET_NOT_FOUND')}。${EDIT_INDENT_MISMATCH_DETAIL}`)
    }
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
        if (guard) await assertSafeEditIndentation(input, ctx, guard)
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
): ToolDefinition {
  const readContentForGuard = async (
    requestedPath: string,
    cwd: string | undefined,
  ): Promise<string | null> => {
    const raw = requestedPath.trim()
    if (!raw) return null
    const absolute = isAbsolute(raw) ? raw : resolve(cwd?.trim() ? cwd : '.', raw)
    // 授权检查复用同一套 assertWriteGrant；拒绍时抛错，外层 catch 后返回 null
    // （交给 Pi 的访问检查报原有错误，不在这里改变错误语义）。
    assertWriteGrant(absolute, grants)
    return readFile(absolute, 'utf8')
  }
  return withEditFailureGuidance(
    pi.createEditTool('.', {
      operations: {
        readFile: async (path) => {
          assertWriteGrant(path, grants)
          return readFile(path)
        },
        writeFile: async (path, content) => {
          assertWriteGrant(path, grants)
          await guard?.([path], 'edit')
          const before = existsSync(path) ? readFileSync(path, 'utf8') : null
          collector.prepareWrite(path, before, content)
          await writeFile(path, content, 'utf8')
          collector.commitWrite(path)
        },
        access: async (path) => {
          assertWriteGrant(path, grants)
          await access(path, constants.R_OK | constants.W_OK)
        },
      },
    }),
    { readContent: (requestedPath, cwd) => readContentForGuard(requestedPath, cwd) },
  )
}
