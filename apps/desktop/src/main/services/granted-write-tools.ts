import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { constants, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { createTwoFilesPatch, diffLines } from 'diff'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
import type { ChangedFile, ProtectedWriteOperation } from '@nioma/protocol'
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

export function createGrantedEditTool(
  grants: WorkspaceGrant[],
  collector: ChangeCollector,
  pi: PiModule,
  guard?: WriteProtectionGuard,
): ToolDefinition {
  return pi.createEditTool('.', {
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
  })
}
