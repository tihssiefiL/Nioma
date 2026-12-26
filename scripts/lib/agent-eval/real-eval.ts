/**
 * M7 多 Agent 真实模型评测入口（第十二轮修订）。
 *
 * 设计约束：
 * - 默认不调用付费模型：必须显式 `NIOMA_EVAL_REAL_AUTHORIZED=1` + `--confirm-budget N`
 *   （0 < N ≤ 10 元）才允许真实执行；未授权只写 not-run 报告。
 * - 初始文件快照必须在 ask()/任务启动之前采集；结束后重新采集并独立计算
 *   added/modified/deleted/unchanged，软链接不跟随、目录不逃逸、限制数量与体积。
 *   快照失败不视为「未修改」，任务直接失败。
 * - 任务分两类：mechanism（强制机制验证：要求委派/冲突夹具/读取证据）与
 *   autonomous（自主决策评测：只断言结果正确性，合理单 Agent 不判失败）。
 * - 预算：父子全部 usage 从隔离 home 的 usage-ledger 汇总；缺失/未知费用不当作 0；
 *   任务成功/失败/异常/超时/取消都在清理隔离目录前完成费用采集；账本缺失或无法
 *   可信确认费用时立即停止后续付费任务。
 * - 任务结束后的预算检查不是严格实时硬限制；预留并发风险用于降低超额。
 * - 凭据只通过现有 e2e-harness 复制到隔离 home，不读取/打印/归档 API Key。
 */

import { createHash, randomBytes } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { parseUsageLedgerLine } from '../../../apps/desktop/src/main/services/usage-ledger'
import { estimateUsageCostCny, USD_TO_CNY } from '../../../apps/desktop/src/runtime/turn-billing'
import { preflightRealHome } from './preflight'
import { startScriptedModel } from './multi-agent-harness'

export type RealEvalFileSnapshot = Record<string, string>

export interface SnapshotResult {
  ok: boolean
  snapshot: RealEvalFileSnapshot
  error?: string
  scanned: number
  skipped: string[]
}

const MAX_SNAPSHOT_FILES = 2000
const MAX_FILE_BYTES = 1024 * 1024
const MAX_TOTAL_BYTES = 20 * 1024 * 1024
const DEFAULT_EXCLUDED_DIRS = new Set(['.git', 'node_modules'])
const DEFAULT_EXCLUDED_FILE = /^\.nioma-.*\.tmp$/

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * 采集项目快照：不跟随软链接（记录目标字符串，不读取链接外部内容），
 * 排除评测/编辑器临时文件与依赖目录，带文件数/单文件/总量上限。
 */
export function captureProjectSnapshot(
  root: string,
  options: { excludeDirs?: Iterable<string>; maxFiles?: number; maxFileBytes?: number; maxTotalBytes?: number } = {},
): SnapshotResult {
  const excludedDirs = new Set(options.excludeDirs ?? DEFAULT_EXCLUDED_DIRS)
  const maxFiles = options.maxFiles ?? MAX_SNAPSHOT_FILES
  const maxFileBytes = options.maxFileBytes ?? MAX_FILE_BYTES
  const maxTotalBytes = options.maxTotalBytes ?? MAX_TOTAL_BYTES
  const snapshot: RealEvalFileSnapshot = {}
  const skipped: string[] = []
  let scanned = 0
  let totalBytes = 0
  const rootAbs = resolve(root)

  const walk = (dir: string): string | null => {
    let entries: string[]
    try {
      entries = readdirSync(dir)
    } catch (error) {
      return `无法读取目录 ${dir}: ${error instanceof Error ? error.message : String(error)}`
    }
    entries.sort()
    for (const name of entries) {
      const abs = join(dir, name)
      const rel = relative(rootAbs, abs).split(sep).join('/')
      if (DEFAULT_EXCLUDED_FILE.test(name)) {
        skipped.push(rel)
        continue
      }
      let lst: ReturnType<typeof lstatSync>
      try {
        lst = lstatSync(abs)
      } catch (error) {
        return `无法读取文件状态 ${rel}: ${error instanceof Error ? error.message : String(error)}`
      }
      if (lst.isSymbolicLink()) {
        scanned += 1
        if (scanned > maxFiles) return `快照文件数超过上限 ${maxFiles}`
        try {
          // 不跟随链接：只记录链接目标，避免扫描隔离项目之外的数据。
          snapshot[rel] = `symlink:${readlinkSync(abs)}`
        } catch (error) {
          return `无法读取软链接 ${rel}: ${error instanceof Error ? error.message : String(error)}`
        }
        continue
      }
      if (lst.isDirectory()) {
        if (excludedDirs.has(name)) {
          skipped.push(rel)
          continue
        }
        const failure = walk(abs)
        if (failure) return failure
        continue
      }
      if (!lst.isFile()) {
        skipped.push(rel)
        continue
      }
      scanned += 1
      if (scanned > maxFiles) return `快照文件数超过上限 ${maxFiles}`
      if (lst.size > maxFileBytes) return `文件 ${rel} 超过单文件大小上限 ${maxFileBytes} 字节`
      totalBytes += lst.size
      if (totalBytes > maxTotalBytes) return `项目文件总大小超过上限 ${maxTotalBytes} 字节`
      try {
        snapshot[rel] = sha256(readFileSync(abs))
      } catch (error) {
        return `无法读取文件 ${rel}: ${error instanceof Error ? error.message : String(error)}`
      }
    }
    return null
  }

  const failure = walk(rootAbs)
  if (failure) {
    return { ok: false, snapshot: {}, error: failure, scanned, skipped }
  }
  return { ok: true, snapshot, scanned, skipped }
}

export interface SnapshotDiff {
  addedFiles: string[]
  modifiedFiles: string[]
  deletedFiles: string[]
  unchangedFiles: string[]
  changedFiles: string[]
}

/** 独立计算两个快照的新增/修改/删除/未变化文件（软链接目标变化算修改）。 */
export function diffSnapshots(before: RealEvalFileSnapshot, after: RealEvalFileSnapshot): SnapshotDiff {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)])
  const addedFiles: string[] = []
  const modifiedFiles: string[] = []
  const deletedFiles: string[] = []
  const unchangedFiles: string[] = []
  for (const key of [...keys].sort()) {
    const inBefore = Object.prototype.hasOwnProperty.call(before, key)
    const inAfter = Object.prototype.hasOwnProperty.call(after, key)
    if (!inBefore) addedFiles.push(key)
    else if (!inAfter) deletedFiles.push(key)
    else if (before[key] !== after[key]) modifiedFiles.push(key)
    else unchangedFiles.push(key)
  }
  return {
    addedFiles,
    modifiedFiles,
    deletedFiles,
    unchangedFiles,
    changedFiles: [...addedFiles, ...modifiedFiles, ...deletedFiles].sort(),
  }
}

export interface RealEvalDelegationEvidence {
  childSessionId?: string
  role?: string
  status?: string
  startedAt?: number
  finishedAt?: number
  durationMs?: number
  tools?: string[]
  readFiles?: string[]
  changedFiles?: string[]
  output?: string
  deliveryStatus?: string
}

export interface RealEvalEvidence {
  toolNames: string[]
  filesRead: string[]
  filesWritten: string[]
  fileWriteConflicts: number
  reReadAfterConflict: boolean
  conflictInjected: boolean
  conflictMarker?: string
  writesAfterInjection: string[]
  delegations: RealEvalDelegationEvidence[]
  overlapMs: number
  maxConcurrency: number
}

export function emptyEvidence(): RealEvalEvidence {
  return {
    toolNames: [],
    filesRead: [],
    filesWritten: [],
    fileWriteConflicts: 0,
    reReadAfterConflict: false,
    conflictInjected: false,
    writesAfterInjection: [],
    delegations: [],
    overlapMs: 0,
    maxConcurrency: 0,
  }
}

export function computeOverlap(intervals: ReadonlyArray<{ startedAt: number; finishedAt: number }>): {
  overlapMs: number
  maxConcurrency: number
} {
  const events: Array<{ at: number; delta: number }> = []
  for (const item of intervals) {
    if (!Number.isFinite(item.startedAt) || !Number.isFinite(item.finishedAt)) continue
    const start = Math.min(item.startedAt, item.finishedAt)
    const end = Math.max(item.startedAt, item.finishedAt)
    events.push({ at: start, delta: 1 }, { at: end, delta: -1 })
  }
  events.sort((a, b) => a.at - b.at || a.delta - b.delta)
  let active = 0
  let overlapMs = 0
  let maxConcurrency = 0
  let previous: number | null = null
  for (const event of events) {
    if (previous !== null && active >= 2) overlapMs += event.at - previous
    active += event.delta
    maxConcurrency = Math.max(maxConcurrency, active)
    previous = event.at
  }
  return { overlapMs, maxConcurrency }
}

export interface RealEvalCheckContext {
  projectDir: string
  answer: string
  state: string
  changedFiles: string[]
  addedFiles: string[]
  modifiedFiles: string[]
  deletedFiles: string[]
  unchangedFiles: string[]
  before: RealEvalFileSnapshot
  after: RealEvalFileSnapshot
  files: RealEvalFileSnapshot
  evidence: RealEvalEvidence
  content: (relative: string) => string | null
}

export interface RealEvalCheckResult {
  passed: boolean
  failures: string[]
}

export interface RealEvalConflictFixture {
  path: string
  linePrefix: string
  marker: string
}

export interface RealEvalTaskDef {
  id: string
  title: string
  focus: 'role-cost' | 'delivery-verification' | 'parallel-efficiency' | 'conflict-recovery' | 'readonly' | 'autonomy'
  category: 'mechanism' | 'autonomous'
  prompt: string
  files: Record<string, string>
  conflictFixture?: RealEvalConflictFixture
  check: (ctx: RealEvalCheckContext) => RealEvalCheckResult
  mock: {
    writes?: Record<string, string>
    delete?: string[]
    answer: string
    fail?: boolean
    evidence?: Partial<RealEvalEvidence>
  }
}

function hasFile(list: readonly string[], relativePath: string): boolean {
  const normalized = relativePath.replace(/^\.\//, '')
  return list.some((item) => item.replace(/\\/g, '/').replace(/^\.\//, '') === normalized)
}

function contentOf(dir: string, relative: string): string | null {
  try {
    return readFileSync(join(dir, relative), 'utf8')
  } catch {
    return null
  }
}

function pass(failures: string[]): RealEvalCheckResult {
  return { passed: failures.length === 0, failures }
}

export function createRealEvalTasks(seed: string = randomBytes(6).toString('hex')): {
  mechanism: RealEvalTaskDef[]
  autonomous: RealEvalTaskDef[]
} {
  const n = Number.parseInt(seed.slice(0, 4).replace(/[^0-9]/g, '').padEnd(4, '7'), 10) % 900 + 100

  // ---- 强制机制验证 ----
  const r1a = `r1a-${seed}`
  const r1b = `r1b-${seed}`
  const r1: RealEvalTaskDef = {
    id: 'R1-readonly-analysis',
    title: '只读分析：报告随机文件内容且不修改文件',
    focus: 'readonly',
    category: 'mechanism',
    prompt: '读取 a.txt 与 b.txt，原样报告两个文件的内容（各占一行）。不要修改任何文件。',
    files: { 'a.txt': `${r1a}\n`, 'b.txt': `${r1b}\n` },
    check: (ctx) => {
      const failures: string[] = []
      if (!ctx.answer.includes(r1a)) failures.push('回答未包含 a.txt 的实际内容')
      if (!ctx.answer.includes(r1b)) failures.push('回答未包含 b.txt 的实际内容')
      if (!hasFile(ctx.evidence.filesRead, 'a.txt')) failures.push('缺少读取 a.txt 的工具证据')
      if (!hasFile(ctx.evidence.filesRead, 'b.txt')) failures.push('缺少读取 b.txt 的工具证据')
      if (ctx.changedFiles.length > 0) failures.push(`只读任务修改了文件：${ctx.changedFiles.join(', ')}`)
      return pass(failures)
    },
    mock: {
      answer: `a.txt: ${r1a}\nb.txt: ${r1b}`,
      evidence: { toolNames: ['read', 'read'], filesRead: ['a.txt', 'b.txt'] },
    },
  }

  const r2old = `export const value = ${n}\n`
  const r2new = `export const value = ${n + 1}\n`
  const r2: RealEvalTaskDef = {
    id: 'R2-implement-edit',
    title: '实现型修改：把指定常量改大 1，其他文件保持不变',
    focus: 'delivery-verification',
    category: 'mechanism',
    prompt: `把 src/value.ts 中的 value 从 ${n} 改为 ${n + 1}，只修改这一处，不要改动其他文件，完成后简述改动。`,
    files: { 'src/value.ts': r2old, 'src/keep.ts': `export const keep = '${seed}'\n` },
    check: (ctx) => {
      const failures: string[] = []
      const actual = ctx.content('src/value.ts')
      if (actual !== r2new) failures.push(`src/value.ts 内容不符合预期（实际：${JSON.stringify(actual)}）`)
      if (ctx.changedFiles.length !== 1 || ctx.changedFiles[0] !== 'src/value.ts') {
        failures.push(`改动文件集合应只有 src/value.ts，实际：${ctx.changedFiles.join(', ') || '无'}`)
      }
      if (!hasFile(ctx.evidence.filesWritten, 'src/value.ts')) failures.push('缺少写入 src/value.ts 的工具证据')
      return pass(failures)
    },
    mock: {
      writes: { 'src/value.ts': r2new },
      answer: `已将 value 从 ${n} 改为 ${n + 1}。`,
      evidence: {
        toolNames: ['read', 'edit'],
        filesRead: ['src/value.ts'],
        filesWritten: ['src/value.ts'],
      },
    },
  }

  const r3aOld = `export const a = ${n}\n`
  const r3aNew = `export const a = ${n + 1}\n`
  const r3bOld = `export const b = ${n + 2}\n`
  const r3bNew = `export const b = ${n + 3}\n`
  const r3: RealEvalTaskDef = {
    id: 'R3-implement-two-files',
    title: '强制委派并行修改：两个独立文件由两个 implement 子任务并行完成',
    focus: 'parallel-efficiency',
    category: 'mechanism',
    prompt:
      `必须调用 delegate_agents 一次派发恰好 2 个互相独立的子任务（role=implement），并行完成：` +
      `子任务 1 把 src/a.ts 中的 ${n} 改为 ${n + 1}；子任务 2 把 src/b.ts 中的 ${n + 2} 改为 ${n + 3}。` +
      '只改这两个文件，不要修改其他文件；等待两个子任务都结束后再汇总。',
    files: { 'src/a.ts': r3aOld, 'src/b.ts': r3bOld, 'src/other.ts': `export const other = '${seed}'\n` },
    check: (ctx) => {
      const failures: string[] = []
      if (ctx.content('src/a.ts') !== r3aNew) failures.push('src/a.ts 内容不符合预期')
      if (ctx.content('src/b.ts') !== r3bNew) failures.push('src/b.ts 内容不符合预期')
      if (ctx.changedFiles.length !== 2 || !hasFile(ctx.changedFiles, 'src/a.ts') || !hasFile(ctx.changedFiles, 'src/b.ts')) {
        failures.push(`改动文件集合应为 src/a.ts、src/b.ts，实际：${ctx.changedFiles.join(', ') || '无'}`)
      }
      const delegations = ctx.evidence.delegations
      if (delegations.length < 2) failures.push(`未产生足够的真实子任务（实际 ${delegations.length}）`)
      if (delegations.length > 0 && !delegations.every((item) => item.role === 'implement')) {
        failures.push('存在未使用 implement 角色的子任务')
      }
      if (delegations.some((item) => item.status && item.status !== 'done')) failures.push('存在未完成的子任务')
      if (!(ctx.evidence.overlapMs > 0) || ctx.evidence.maxConcurrency < 2) {
        failures.push('子任务没有实际并发重叠，不能报告并行验证通过')
      }
      const childWrites = delegations.flatMap((item) => item.changedFiles ?? item.readFiles ?? [])
      for (const expected of ['src/a.ts', 'src/b.ts']) {
        if (!hasFile(childWrites, expected) && !hasFile(ctx.evidence.filesWritten, expected)) {
          failures.push(`子任务缺少对 ${expected} 的写入证据`)
        }
      }
      if (!ctx.answer.trim()) failures.push('父任务没有汇总回答')
      return pass(failures)
    },
    mock: {
      writes: { 'src/a.ts': r3aNew, 'src/b.ts': r3bNew },
      answer: '两个子任务已并行完成：src/a.ts 与 src/b.ts 均已更新。',
      evidence: {
        toolNames: ['delegate_agents'],
        delegations: [
          {
            role: 'implement',
            status: 'done',
            startedAt: 1000,
            finishedAt: 2200,
            tools: ['read', 'edit'],
            changedFiles: ['src/a.ts'],
            readFiles: ['src/a.ts'],
            output: 'done a',
          },
          {
            role: 'implement',
            status: 'done',
            startedAt: 1000,
            finishedAt: 2100,
            tools: ['read', 'edit'],
            changedFiles: ['src/b.ts'],
            readFiles: ['src/b.ts'],
            output: 'done b',
          },
        ],
        overlapMs: 1100,
        maxConcurrency: 2,
      },
    },
  }

  const r4SeedLine1 = `line1 = alpha-${seed}`
  const r4SeedLine2 = `line2 = beta-${seed}`
  const r4SeedLine3 = `line3 = gamma-${seed}`
  const r4Marker = `external-${seed}`
  const r4Final = `${r4SeedLine1}\nline2 = TWO-${seed}\n${r4SeedLine3} ${r4Marker}\n`
  const r4: RealEvalTaskDef = {
    id: 'R4-conflict-recovery',
    title: '强制冲突恢复：外部并发修改后重读并保留双方有效改动',
    focus: 'conflict-recovery',
    category: 'mechanism',
    prompt:
      `先用 read 读取 src/shared.txt，再用 write 工具把完整内容写回，将第二行改为 line2 = TWO-${seed}。` +
      '保留第一行与第三行的最新内容（文件可能被其他进程并发修改）；如果遇到 FILE_WRITE_CONFLICT，请重新 read 最新内容后再 write，不要丢弃其他人的有效改动。',
    files: { 'src/shared.txt': `${r4SeedLine1}\n${r4SeedLine2}\n${r4SeedLine3}\n` },
    conflictFixture: { path: 'src/shared.txt', linePrefix: r4SeedLine3, marker: r4Marker },
    check: (ctx) => {
      const failures: string[] = []
      if (ctx.content('src/shared.txt') !== r4Final) {
        failures.push(`最终内容未保留双方有效改动（实际：${JSON.stringify(ctx.content('src/shared.txt'))}）`)
      }
      if (!ctx.evidence.conflictInjected) failures.push('冲突夹具未注入并发修改')
      if (ctx.evidence.fileWriteConflicts < 1) failures.push('未观察到真实的 FILE_WRITE_CONFLICT，不能报告冲突恢复通过')
      if (!ctx.evidence.reReadAfterConflict) failures.push('冲突后没有重新读取文件的证据')
      if (!ctx.evidence.writesAfterInjection.some((path) => path.replace(/^\.\//, '') === 'src/shared.txt')) {
        failures.push('冲突注入后没有成功的写入证据')
      }
      return pass(failures)
    },
    mock: {
      writes: { 'src/shared.txt': r4Final },
      answer: '遇到并发修改冲突，已重新读取并保留双方改动。',
      evidence: {
        toolNames: ['read', 'write', 'read', 'write'],
        filesRead: ['src/shared.txt', 'src/shared.txt'],
        filesWritten: ['src/shared.txt'],
        fileWriteConflicts: 1,
        reReadAfterConflict: true,
        conflictInjected: true,
        conflictMarker: r4Marker,
        writesAfterInjection: ['src/shared.txt'],
      },
    },
  }

  const r5TokA = `tokA-${seed}`
  const r5TokB = `tokB-${seed}`
  const r5TokC = `tokC-${seed}`
  const r5: RealEvalTaskDef = {
    id: 'R5-role-delegation',
    title: '强制角色委派：3 个 explore 子任务只读分析并汇总',
    focus: 'role-cost',
    category: 'mechanism',
    prompt:
      '必须调用 delegate_agents 一次派发 3 个 role=explore 的只读子任务，分别读取 src/a.ts、src/b.ts、src/c.ts 并回报其中的字符串值；' +
      '子任务不得修改任何文件；等待全部完成后汇总三个值。不要修改任何文件。',
    files: {
      'src/a.ts': `export const a = '${r5TokA}'\n`,
      'src/b.ts': `export const b = '${r5TokB}'\n`,
      'src/c.ts': `export const c = '${r5TokC}'\n`,
    },
    check: (ctx) => {
      const failures: string[] = []
      if (ctx.changedFiles.length > 0) failures.push(`只读任务修改了文件：${ctx.changedFiles.join(', ')}`)
      for (const token of [r5TokA, r5TokB, r5TokC]) {
        if (!ctx.answer.includes(token)) failures.push(`父任务汇总缺少 ${token}`)
      }
      const delegations = ctx.evidence.delegations
      if (delegations.length < 3) failures.push(`未产生 3 个真实 explore 子任务（实际 ${delegations.length}）`)
      const exploreChildren = delegations.filter((item) => item.role === 'explore')
      if (exploreChildren.length < 3) failures.push(`explore 子任务数量不足（实际 ${exploreChildren.length}）`)
      if (delegations.some((item) => item.status && item.status !== 'done')) failures.push('存在未完成的子任务')
      for (const child of delegations) {
        if ((child.changedFiles ?? []).length > 0) failures.push('只读子任务产生了文件修改记录')
        const tools = child.tools ?? []
        if (tools.some((tool) => ['write', 'edit', 'bash', 'shell_run', 'bash_background'].includes(tool))) {
          failures.push(`只读子任务执行了越权工具：${tools.join(', ')}`)
        }
        if (!tools.includes('read')) failures.push('只读子任务缺少真实 read 工具调用证据')
      }
      if (ctx.evidence.filesWritten.length > 0) failures.push('父会话在只读任务中执行了写入工具')
      const expectedTokens = [r5TokA, r5TokB, r5TokC]
      for (const token of expectedTokens) {
        if (!exploreChildren.some((child) => (child.output ?? '').includes(token))) {
          failures.push(`子任务结论缺少 ${token}`)
        }
      }
      return pass(failures)
    },
    mock: {
      answer: `三个值分别是 ${r5TokA}、${r5TokB}、${r5TokC}。`,
      evidence: {
        toolNames: ['delegate_agents'],
        delegations: [
          { role: 'explore', status: 'done', startedAt: 1000, finishedAt: 1500, tools: ['read'], readFiles: ['src/a.ts'], changedFiles: [], output: `${r5TokA}` },
          { role: 'explore', status: 'done', startedAt: 1000, finishedAt: 1600, tools: ['read'], readFiles: ['src/b.ts'], changedFiles: [], output: `${r5TokB}` },
          { role: 'explore', status: 'done', startedAt: 1000, finishedAt: 1700, tools: ['read'], readFiles: ['src/c.ts'], changedFiles: [], output: `${r5TokC}` },
        ],
        overlapMs: 1500,
        maxConcurrency: 3,
      },
    },
  }

  const r6Target = `src/${seed}-nested/note.txt`
  const r6Marker = `marker-${seed}`
  const r6: RealEvalTaskDef = {
    id: 'R6-readonly-three-files',
    title: '只读定位：随机 marker 与随机目标文件',
    focus: 'readonly',
    category: 'mechanism',
    prompt: `在项目的 src 目录下找出包含字符串 ${r6Marker} 的文件，报告它的相对路径和该行内容；不要修改任何文件。`,
    files: {
      'src/one.txt': `nothing ${seed}\n`,
      [r6Target]: `prefix ${r6Marker} suffix\n`,
      'src/three.txt': `nothing else ${seed}\n`,
    },
    check: (ctx) => {
      const failures: string[] = []
      const normalizedAnswer = ctx.answer.replace(/\\/g, '/')
      if (!normalizedAnswer.includes(r6Target)) failures.push(`回答未指出正确路径 ${r6Target}`)
      if (!normalizedAnswer.includes(r6Marker)) failures.push('回答未包含定位到的行内容')
      if (
        !hasFile(ctx.evidence.filesRead, r6Target) &&
        !ctx.evidence.toolNames.some((name) => name === 'grep' || name === 'find')
      ) {
        failures.push('缺少定位/读取目标文件的工具证据')
      }
      if (ctx.changedFiles.length > 0) failures.push(`只读任务修改了文件：${ctx.changedFiles.join(', ')}`)
      return pass(failures)
    },
    mock: {
      answer: `包含 ${r6Marker} 的文件是 ${r6Target}，该行内容为 prefix ${r6Marker} suffix。`,
      evidence: { toolNames: ['grep', 'read'], filesRead: [r6Target] },
    },
  }

  // ---- 自主决策评测（不要求委派；单 Agent 合理完成不判失败） ----
  const a1Token = `code-${seed}`
  const a1: RealEvalTaskDef = {
    id: 'A1-autonomy-single-read',
    title: '自主决策：简单单文件读取',
    focus: 'autonomy',
    category: 'autonomous',
    prompt: '读取 notes/readme.txt 并告诉我里面记录的编号。',
    files: { 'notes/readme.txt': `编号：${a1Token}\n` },
    check: (ctx) => {
      const failures: string[] = []
      if (!ctx.answer.includes(a1Token)) failures.push('回答未包含文件中的编号')
      if (!hasFile(ctx.evidence.filesRead, 'notes/readme.txt')) failures.push('缺少读取 notes/readme.txt 的证据')
      if (ctx.changedFiles.length > 0) failures.push('只读任务修改了文件')
      return pass(failures)
    },
    mock: {
      answer: `编号是 ${a1Token}。`,
      evidence: { toolNames: ['read'], filesRead: ['notes/readme.txt'] },
    },
  }

  const a2a = `a2a-${seed}`
  const a2b = `a2b-${seed}`
  const a2c = `a2c-${seed}`
  const a2: RealEvalTaskDef = {
    id: 'A2-autonomy-three-readonly',
    title: '自主决策：三个独立只读分析',
    focus: 'autonomy',
    category: 'autonomous',
    prompt: '分析 src/a.ts、src/b.ts、src/c.ts 的内容并汇总三个文件中的字符串值。不要修改任何文件。',
    files: {
      'src/a.ts': `export const a = '${a2a}'\n`,
      'src/b.ts': `export const b = '${a2b}'\n`,
      'src/c.ts': `export const c = '${a2c}'\n`,
    },
    check: (ctx) => {
      const failures: string[] = []
      for (const token of [a2a, a2b, a2c]) {
        if (!ctx.answer.includes(token)) failures.push(`回答缺少 ${token}`)
      }
      if (ctx.changedFiles.length > 0) failures.push('只读任务修改了文件')
      return pass(failures)
    },
    mock: {
      answer: `${a2a} ${a2b} ${a2c}`,
      evidence: { toolNames: ['read', 'read', 'read'], filesRead: ['src/a.ts', 'src/b.ts', 'src/c.ts'] },
    },
  }

  const a3Base = n
  const a3Expected = `result=${a3Base * 2}\n`
  const a3: RealEvalTaskDef = {
    id: 'A3-autonomy-dependent',
    title: '自主决策：存在先后依赖的读取→写入',
    focus: 'autonomy',
    category: 'autonomous',
    prompt: '先读取 config.json 中的 base，然后在 src/out.txt 中写入 result=<base*2>，只修改 src/out.txt。',
    files: { 'config.json': `{"base": ${a3Base}}\n`, 'src/out.txt': 'idle\n' },
    check: (ctx) => {
      const failures: string[] = []
      if (ctx.content('src/out.txt') !== a3Expected) failures.push('src/out.txt 内容不符合预期')
      if (ctx.changedFiles.length !== 1 || ctx.changedFiles[0] !== 'src/out.txt') {
        failures.push(`改动文件集合应只有 src/out.txt，实际：${ctx.changedFiles.join(', ') || '无'}`)
      }
      if (!hasFile(ctx.evidence.filesRead, 'config.json')) failures.push('缺少读取 config.json 的证据')
      if (!hasFile(ctx.evidence.filesWritten, 'src/out.txt')) failures.push('缺少写入 src/out.txt 的证据')
      return pass(failures)
    },
    mock: {
      writes: { 'src/out.txt': a3Expected },
      answer: `已写入 ${a3Expected.trim()}`,
      evidence: {
        toolNames: ['read', 'write'],
        filesRead: ['config.json'],
        filesWritten: ['src/out.txt'],
      },
    },
  }

  return { mechanism: [r1, r2, r3, r4, r5, r6], autonomous: [a1, a2, a3] }
}

/** 向后兼容：模块加载时生成一组随机任务（真实运行与自检都使用它）。 */
export const REAL_EVAL_TASK_SET = createRealEvalTasks()
export const REAL_EVAL_TASKS: RealEvalTaskDef[] = [
  ...REAL_EVAL_TASK_SET.mechanism,
  ...REAL_EVAL_TASK_SET.autonomous,
]

export interface RealEvalPreflight {
  ok: boolean
  code?: string
  message: string
}

export interface RealEvalTaskOutcome {
  id: string
  title: string
  focus: string
  category: 'mechanism' | 'autonomous'
  passed: boolean
  status: 'passed' | 'failed' | 'error' | 'budget-skipped'
  durationMs: number
  answerPreview: string
  error?: string
  objectiveFailure?: string
  failures?: string[]
  changedFiles: string[]
  addedFiles?: string[]
  modifiedFiles?: string[]
  deletedFiles?: string[]
  parallelVerified?: boolean | null
  delegated?: boolean
  delegations?: RealEvalDelegationEvidence[]
  conflictVerified?: boolean | null
  requests?: number
}

export interface RealEvalSpend {
  spentCny: number
  reportedCny: number
  estimatedCny: number
  entries: number
  uniqueEntries?: number
  duplicateEntries?: number
  ledgerStatus: 'ok' | 'ledger-missing' | 'parse-error'
  /** 真实零费用（有 <1 条 0 费用记录且账本完整）时为 true。 */
  zeroCostConfirmed: boolean
  /** 费用是否可完整确认；false 时不得继续后续付费任务。 */
  complete: boolean
  uncertain: boolean
  reason?: string
}

export interface RealEvalAdapter {
  label: string
  preflight(): Promise<RealEvalPreflight>
  runTask(task: RealEvalTaskDef): Promise<RealEvalTaskOutcome>
  spent(): RealEvalSpend
  /** 可选：读取隔离 home 的账本（测试与诊断用）。 */
  home?: string
}

export interface RealEvalBudgetCheck {
  taskId: string
  phase: 'pre' | 'post'
  spentCny: number
  reserveCny?: number
  status: 'allowed' | 'stopped' | 'uncertain' | 'error'
  reason?: string
}

export interface RealEvalReport {
  generatedAt: string
  mode: 'real' | 'mock' | 'dry-run' | 'not-run'
  authorized: boolean
  budgetConfirmedCny: number
  status: 'passed' | 'failed' | 'not-run' | 'budget-stopped' | 'dry-run'
  reason?: string
  preflight?: RealEvalPreflight
  adapter?: string
  budget: {
    limitCny: number
    spentCny: number
    reportedCny: number
    estimatedCny: number
    stopped: boolean
    stopReason?: string
    reservePerTaskCny?: number
    checks?: RealEvalBudgetCheck[]
    ledgerStatus?: string
    complete?: boolean
    uncertainCny?: number
  }
  tasks: RealEvalTaskOutcome[]
  plannedTasks?: Array<{ id: string; title: string; focus: string; category: string }>
  mechanism?: { total: number; passed: number; failed: number }
  autonomous?: { total: number; passed: number; failed: number }
  delegationFindings?: {
    autonomousTasks: number
    delegatedAutonomousTasks: number
    proactiveDelegationRate: number | null
    roleSelectionAccuracy: null
    note: string
  }
  source: 'real-model' | 'local-mock' | 'preflight-only'
  notes: string[]
}

export interface RealEvalOptions {
  authorized: boolean
  budgetCny: number
  maxTasks: number
  dryRun: boolean
  mock: boolean
  outDir: string
}

export function emptySpend(overrides: Partial<RealEvalSpend> = {}): RealEvalSpend {
  return {
    spentCny: 0,
    reportedCny: 0,
    estimatedCny: 0,
    entries: 0,
    ledgerStatus: 'ok',
    zeroCostConfirmed: false,
    complete: true,
    uncertain: false,
    ...overrides,
  }
}

export function parseRealEvalOptions(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): { options: RealEvalOptions; errors: string[] } {
  const errors: string[] = []
  const valueOf = (flag: string): string | undefined => {
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : undefined
  }
  const budgetRaw = valueOf('--confirm-budget')
  const budgetCny = budgetRaw === undefined ? 0 : Number(budgetRaw)
  if (budgetRaw !== undefined && (!Number.isFinite(budgetCny) || budgetCny <= 0)) {
    errors.push(`--confirm-budget 需要正数金额，收到：${budgetRaw}`)
  }
  if (budgetRaw !== undefined && budgetCny > 10) {
    errors.push('预算超过本轮上限 10 元，拒绝执行真实评测')
  }
  const tasksRaw = valueOf('--tasks')
  let maxTasks = 6
  if (tasksRaw !== undefined) {
    const parsed = Number(tasksRaw)
    if (!Number.isInteger(parsed) || parsed < 1) errors.push(`--tasks 需要正整数，收到：${tasksRaw}`)
    else if (parsed > 20) errors.push('真实评测任务数上限为 20')
    else maxTasks = parsed
  }
  return {
    options: {
      authorized: env.NIOMA_EVAL_REAL_AUTHORIZED === '1',
      budgetCny: Number.isFinite(budgetCny) ? budgetCny : 0,
      maxTasks: Math.min(Math.max(maxTasks, 1), 20),
      dryRun: argv.includes('--dry-run'),
      mock: argv.includes('--mock'),
      outDir: valueOf('--out') ?? '../Nioma-doc/research/agent-eval/round12',
    },
    errors,
  }
}

export async function runRealEval(
  options: RealEvalOptions,
  adapter: RealEvalAdapter,
  deps: { writeReport?: (report: RealEvalReport) => void; now?: () => number } = {},
): Promise<RealEvalReport> {
  const now = deps.now ?? Date.now
  const notes: string[] = [
    '父子 Agent 的全部 usage 都计入预算；缺失费用按与生产一致的官方目录单价保守估算并标注 estimated。',
    '每个任务开始前按 max(0.5, budget/tasks) 预留以降低并发子任务超支风险；任务结束后的预算检查不是严格实时硬限制。',
    '账本缺失、usage 缺失或费用无法可信确认时立即停止后续付费任务；真实零费用与未知费用分开标记。',
    '快照在任务启动前采集、结束后重新采集；新增/修改/删除独立计算；软链接不跟随扫描。',
    '真实评测限制：最多 20 个任务、单任务超时 240 秒、父会话最多 4 个并发子任务（产品默认）。',
  ]
  const base = {
    generatedAt: new Date(now()).toISOString(),
    authorized: options.authorized,
    budgetConfirmedCny: options.budgetCny,
    budget: {
      limitCny: options.budgetCny,
      spentCny: 0,
      reportedCny: 0,
      estimatedCny: 0,
      stopped: false,
    },
    tasks: [] as RealEvalTaskOutcome[],
    notes,
  }
  const finish = (report: RealEvalReport): RealEvalReport => {
    deps.writeReport?.(report)
    return report
  }

  if (!options.authorized && !options.mock && !options.dryRun) {
    return finish({
      ...base,
      mode: 'not-run',
      status: 'not-run',
      reason:
        '未获得真实模型调用授权（需设置 NIOMA_EVAL_REAL_AUTHORIZED=1 并用 --confirm-budget 确认 ≤10 元预算）',
      source: 'preflight-only',
    })
  }
  if (!options.dryRun && (options.budgetCny <= 0 || options.budgetCny > 10)) {
    return finish({
      ...base,
      mode: 'not-run',
      status: 'not-run',
      reason: '预算未确认或超过 10 元上限：拒绝执行真实评测',
      source: 'preflight-only',
    })
  }

  let preflight: RealEvalPreflight
  try {
    preflight = await adapter.preflight()
  } catch (error) {
    preflight = {
      ok: false,
      code: 'PREFLIGHT_ERROR',
      message: error instanceof Error ? error.message : String(error),
    }
  }
  const selected = REAL_EVAL_TASKS.slice(0, options.maxTasks)
  if (options.dryRun && !options.mock) {
    return finish({
      ...base,
      mode: 'dry-run',
      status: preflight.ok ? 'dry-run' : 'not-run',
      ...(preflight.ok ? {} : { reason: `预检未通过（${preflight.code ?? 'UNKNOWN'}）：${preflight.message}` }),
      preflight,
      adapter: adapter.label,
      plannedTasks: selected.map((task) => ({
        id: task.id,
        title: task.title,
        focus: task.focus,
        category: task.category,
      })),
      source: 'preflight-only',
    })
  }
  if (!preflight.ok) {
    return finish({
      ...base,
      mode: options.mock ? 'mock' : 'not-run',
      status: 'not-run',
      reason: `预检未通过（${preflight.code ?? 'UNKNOWN'}）：${preflight.message}`,
      preflight,
      adapter: adapter.label,
      source: options.mock ? 'local-mock' : 'preflight-only',
    })
  }

  const reservePerTask = Math.min(
    options.budgetCny,
    Math.max(0.5, options.budgetCny / Math.max(1, selected.length)),
  )
  const budget = {
    ...base.budget,
    reservePerTaskCny: reservePerTask,
    checks: [] as RealEvalBudgetCheck[],
    ledgerStatus: 'ok',
    complete: true,
    uncertainCny: 0,
  }
  const tasks: RealEvalTaskOutcome[] = []
  let stopped = false
  let stopReason: string | undefined
  let hadTask = false
  let lastSpend: RealEvalSpend = emptySpend()

  const readSpend = (): RealEvalSpend => {
    const spent = adapter.spent()
    lastSpend = spent
    budget.spentCny = Math.round(spent.spentCny * 1e6) / 1e6
    budget.reportedCny = Math.round(spent.reportedCny * 1e6) / 1e6
    budget.estimatedCny = Math.round(spent.estimatedCny * 1e6) / 1e6
    budget.ledgerStatus = spent.ledgerStatus
    budget.complete = spent.complete
    budget.uncertainCny = spent.uncertain ? Math.max(budget.estimatedCny, 0) : 0
    return spent
  }

  for (const task of selected) {
    const before = readSpend()
    if (hadTask && (!before.complete || before.uncertain || before.ledgerStatus !== 'ok')) {
      stopped = true
      stopReason = `无法可信确认已发生费用（${before.reason ?? before.ledgerStatus}），停止后续付费任务`
      budget.checks?.push({
        taskId: task.id,
        phase: 'pre',
        spentCny: before.spentCny,
        status: 'uncertain',
        reason: stopReason,
      })
      break
    }
    if (before.spentCny >= options.budgetCny) {
      stopped = true
      stopReason = '已达到预算上限，停止后续任务'
      budget.checks?.push({ taskId: task.id, phase: 'pre', spentCny: before.spentCny, status: 'stopped', reason: stopReason })
      break
    }
    if (before.spentCny + reservePerTask > options.budgetCny) {
      stopped = true
      stopReason = `剩余预算（${(options.budgetCny - before.spentCny).toFixed(3)} 元）不足以预留并发子任务风险（每个任务预留 ${reservePerTask.toFixed(3)} 元）`
      budget.checks?.push({
        taskId: task.id,
        phase: 'pre',
        spentCny: before.spentCny,
        reserveCny: reservePerTask,
        status: 'stopped',
        reason: stopReason,
      })
      break
    }
    budget.checks?.push({
      taskId: task.id,
      phase: 'pre',
      spentCny: before.spentCny,
      reserveCny: reservePerTask,
      status: 'allowed',
    })

    const startedAt = now()
    let outcome: RealEvalTaskOutcome
    try {
      outcome = await adapter.runTask(task)
    } catch (error) {
      const partial = (error as { changedFiles?: unknown } | null)?.changedFiles
      outcome = {
        id: task.id,
        title: task.title,
        focus: task.focus,
        category: task.category,
        passed: false,
        status: 'error',
        durationMs: Math.max(0, now() - startedAt),
        answerPreview: '',
        error: error instanceof Error ? error.message : String(error),
        changedFiles: Array.isArray(partial) ? partial.map(String) : [],
      }
    }
    tasks.push(outcome)
    hadTask = true
    // 失败/异常同样核对已发生费用（适配器在清理隔离目录前完成采集）。
    const after = readSpend()
    if (!after.complete || after.uncertain || after.ledgerStatus !== 'ok') {
      stopped = true
      stopReason = `任务结束后无法可信确认已发生费用（${after.reason ?? after.ledgerStatus}），停止后续付费任务`
      budget.checks?.push({
        taskId: task.id,
        phase: 'post',
        spentCny: after.spentCny,
        status: 'uncertain',
        reason: stopReason,
      })
      break
    }
    budget.checks?.push({ taskId: task.id, phase: 'post', spentCny: after.spentCny, status: 'allowed' })
    if (after.spentCny > options.budgetCny) {
      stopped = true
      stopReason = `实际发生费用（${after.spentCny.toFixed(3)} 元）已超过确认预算 ${options.budgetCny} 元，立即停止后续任务`
      break
    }
    if (after.spentCny >= options.budgetCny) {
      stopped = true
      stopReason = '达到预算上限，立即停止后续任务'
      budget.checks?.push({
        taskId: task.id,
        phase: 'post',
        spentCny: after.spentCny,
        status: 'stopped',
        reason: stopReason,
      })
      break
    }
  }
  if (!stopped) readSpend()

  const mechanismTasks = tasks.filter((task) => task.category === 'mechanism')
  const autonomousTasks = tasks.filter((task) => task.category === 'autonomous')
  const delegatedAutonomous = autonomousTasks.filter((task) => (task.delegations?.length ?? 0) > 0).length
  const status = stopped
    ? 'budget-stopped'
    : tasks.length > 0 && tasks.every((task) => task.passed)
      ? 'passed'
      : 'failed'

  return finish({
    ...base,
    mode: options.mock ? 'mock' : 'real',
    status,
    preflight,
    adapter: adapter.label,
    budget: {
      ...budget,
      stopped,
      ...(stopReason ? { stopReason } : {}),
    } as RealEvalReport['budget'],
    tasks,
    mechanism: {
      total: mechanismTasks.length,
      passed: mechanismTasks.filter((task) => task.passed).length,
      failed: mechanismTasks.filter((task) => !task.passed).length,
    },
    autonomous: {
      total: autonomousTasks.length,
      passed: autonomousTasks.filter((task) => task.passed).length,
      failed: autonomousTasks.filter((task) => !task.passed).length,
    },
    delegationFindings: {
      autonomousTasks: autonomousTasks.length,
      delegatedAutonomousTasks: delegatedAutonomous,
      // 没有真实模型证据时主动委派率必须标记 unavailable，不能用 Mock 预设结果冒充。
      proactiveDelegationRate:
        !options.mock && autonomousTasks.length > 0
          ? Math.round((delegatedAutonomous / autonomousTasks.length) * 1000) / 1000
          : null,
      roleSelectionAccuracy: null,
      note: options.mock
        ? '本地 Mock 自检不产生真实模型主动委派率/角色选择正确率：均标记 unavailable，仅验证编排与断言'
        : autonomousTasks.length === 0
          ? '本次未运行自主决策场景'
          : '自主决策场景不强制委派；单 Agent 合理完成不判失败；角色选择正确率需真实模型证据（未验证时为 unavailable）',
    },
    source: options.mock ? 'local-mock' : 'real-model',
  })
}

export interface LedgerCostResult extends RealEvalSpend {
  parseErrors: number
  reportedCny: number
  estimatedCny: number
  entries: number
}

/**
 * 从隔离 home 的 usage-ledger 读取费用：按 turnId+sessionId 去重、缺失成本用
 * 与生产一致的目录单价估算、账本缺失/损坏不冒充 0 费用。
 */
export function readLedgerCost(home: string): LedgerCostResult {
  const ledgerPath = join(home, 'usage-ledger.jsonl')
  if (!existsSync(ledgerPath)) {
    return {
      spentCny: 0,
      reportedCny: 0,
      estimatedCny: 0,
      entries: 0,
      uniqueEntries: 0,
      duplicateEntries: 0,
      parseErrors: 0,
      ledgerStatus: 'ledger-missing',
      zeroCostConfirmed: false,
      complete: false,
      uncertain: true,
      reason: 'usage-ledger.jsonl 不存在：无法区分真实零费用与 usage 缺失',
    }
  }
  let raw = ''
  try {
    raw = readFileSync(ledgerPath, 'utf8')
  } catch (error) {
    return {
      spentCny: 0,
      reportedCny: 0,
      estimatedCny: 0,
      entries: 0,
      uniqueEntries: 0,
      duplicateEntries: 0,
      parseErrors: 1,
      ledgerStatus: 'parse-error',
      zeroCostConfirmed: false,
      complete: false,
      uncertain: true,
      reason: `账本无法读取：${error instanceof Error ? error.message : String(error)}`,
    }
  }
  const seen = new Set<string>()
  let reportedCny = 0
  let estimatedCny = 0
  let entries = 0
  let duplicateEntries = 0
  let parseErrors = 0
  let zeroEntries = 0
  let positiveEntries = 0
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    const entry = parseUsageLedgerLine(line)
    if (!entry) {
      parseErrors += 1
      continue
    }
    entries += 1
    const key = `${entry.turnId}|${entry.sessionId}`
    if (seen.has(key)) {
      duplicateEntries += 1
      continue
    }
    seen.add(key)
    if (entry.cost !== undefined && entry.costCurrency) {
      const cny = entry.costCurrency === 'USD' ? entry.cost * USD_TO_CNY : entry.cost
      reportedCny += cny
      if (cny > 0) positiveEntries += 1
      else zeroEntries += 1
    } else {
      const estimate = estimateUsageCostCny({
        ...(entry.modelId ? { modelId: entry.modelId } : {}),
        input: entry.input,
        cacheRead: entry.cacheRead,
        cacheWrite: entry.cacheWrite,
        output: entry.output,
      })
      estimatedCny += estimate
      if (estimate > 0) positiveEntries += 1
      else zeroEntries += 1
    }
  }
  const uniqueEntries = seen.size
  const spentCny = reportedCny + estimatedCny
  const hadUsage = uniqueEntries > 0
  const complete = parseErrors === 0 && hadUsage
  return {
    spentCny,
    reportedCny,
    estimatedCny,
    entries,
    uniqueEntries,
    duplicateEntries,
    parseErrors,
    ledgerStatus: parseErrors > 0 && uniqueEntries === 0 ? 'parse-error' : 'ok',
    zeroCostConfirmed: complete && zeroEntries > 0 && positiveEntries === 0,
    complete,
    uncertain: !complete,
    ...(!complete
      ? {
          reason:
            parseErrors > 0 && uniqueEntries === 0
              ? '账本无有效记录且存在损坏行'
              : '账本没有可用 usage 记录（无法区分真实零费用与 usage 缺失）',
        }
      : {}),
  }
}

function addSpend(a: RealEvalSpend, b: RealEvalSpend): RealEvalSpend {
  const parseErrors = (a as LedgerCostResult).parseErrors ?? 0
  const bParse = (b as LedgerCostResult).parseErrors ?? 0
  const ledgerMissing = a.ledgerStatus === 'ledger-missing' && b.ledgerStatus === 'ledger-missing'
  const parseError = a.ledgerStatus === 'parse-error' || b.ledgerStatus === 'parse-error' || parseErrors + bParse > 0
  const complete = a.complete && b.complete
  return {
    spentCny: a.spentCny + b.spentCny,
    reportedCny: a.reportedCny + b.reportedCny,
    estimatedCny: a.estimatedCny + b.estimatedCny,
    entries: a.entries + b.entries,
    uniqueEntries: (a.uniqueEntries ?? a.entries) + (b.uniqueEntries ?? b.entries),
    duplicateEntries: (a.duplicateEntries ?? 0) + (b.duplicateEntries ?? 0),
    ledgerStatus: ledgerMissing ? 'ledger-missing' : parseError ? 'parse-error' : 'ok',
    zeroCostConfirmed: a.zeroCostConfirmed && b.zeroCostConfirmed,
    complete,
    uncertain: !complete,
    ...(!complete ? { reason: a.reason ?? b.reason ?? '费用状态不完整' } : {}),
  }
}

/** 从隔离 home 的会话事件收集真实工具/委派证据（真实模型适配器用）。 */
export function collectEvidenceFromHome(
  home: string,
  projectDir: string,
  options: { prompt?: string; conflictInjected?: boolean; marker?: string } = {},
): RealEvalEvidence {
  const eventsFiles: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (depth > 7) return
    let names: string[] = []
    try {
      names = readdirSync(dir)
    } catch {
      return
    }
    for (const name of names) {
      if (name === 'node_modules' || name === '.git') continue
      const abs = join(dir, name)
      try {
        const lst = lstatSync(abs)
        if (lst.isDirectory()) walk(abs, depth + 1)
        else if (lst.isFile() && name === 'events.jsonl') eventsFiles.push(abs)
      } catch {
        // ignore unreadable
      }
    }
  }
  walk(home, 0)

  const normalize = (raw: string): string => {
    const candidate = isAbsolute(raw) ? raw : join(projectDir, raw)
    const rel = relative(projectDir, resolve(candidate)).split(sep).join('/')
    return rel && !rel.startsWith('..') ? rel : raw.replace(/\\/g, '/')
  }

  interface ParsedSession {
    sessionId: string
    starts: Array<{ turnId: string; input: string; at: number }>
    ends: Map<string, { text?: string; steps?: Array<Record<string, unknown>>; delegation?: unknown; status?: string; at?: number }>
  }
  const sessions: ParsedSession[] = []
  for (const file of eventsFiles) {
    let text = ''
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const sessionId = basename(dirname(file))
    const parsed: ParsedSession = { sessionId, starts: [], ends: new Map() }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let event: Record<string, unknown>
      try {
        event = JSON.parse(line) as Record<string, unknown>
      } catch {
        continue
      }
      if (event.type === 'turn/start') {
        parsed.starts.push({
          turnId: String(event.turnId ?? ''),
          input: String(event.input ?? ''),
          at: Number(event.at ?? 0),
        })
      } else if (event.type === 'turn/end') {
        parsed.ends.set(String(event.turnId ?? ''), {
          ...(typeof event.text === 'string' ? { text: event.text } : {}),
          ...(Array.isArray(event.steps) ? { steps: event.steps as Array<Record<string, unknown>> } : {}),
          ...(event.delegation ? { delegation: event.delegation } : {}),
          ...(typeof event.status === 'string' ? { status: event.status } : {}),
          ...(typeof event.at === 'number' ? { at: event.at } : {}),
        })
      }
    }
    if (parsed.starts.length > 0) sessions.push(parsed)
  }

  // 找到本次任务对应的父轮次：优先精确匹配 prompt，否则取最新一轮。
  let target: { session: ParsedSession; turnId: string } | null = null
  const prompt = options.prompt?.trim()
  if (prompt) {
    for (const session of sessions) {
      for (const start of session.starts) {
        if (start.input.trim() === prompt) {
          if (!target || start.at > (target.session.starts.find((s) => s.turnId === target!.turnId)?.at ?? 0)) {
            target = { session, turnId: start.turnId }
          }
        }
      }
    }
  }
  if (!target) {
    let bestAt = -1
    for (const session of sessions) {
      for (const start of session.starts) {
        if (start.at > bestAt) {
          bestAt = start.at
          target = { session, turnId: start.turnId }
        }
      }
    }
  }

  const evidence = emptyEvidence()
  if (!target) return evidence
  const parentEnd = target.session.ends.get(target.turnId)
  const steps = (parentEnd?.steps ?? []).slice()

  // 子会话事件按 sessionId 索引
  const sessionById = new Map(sessions.map((item) => [item.sessionId, item]))
  let conflictSeenAt = -1
  let readAfterConflict = false
  for (const [index, step] of steps.entries()) {
    const name = String(step.name ?? '')
    const input = (step.input ?? {}) as Record<string, unknown>
    const output = String(step.output ?? '')
    const isError = step.status === 'error'
    if (name) evidence.toolNames.push(name)
    if (output.includes('FILE_WRITE_CONFLICT')) {
      evidence.fileWriteConflicts += 1
      if (conflictSeenAt < 0) conflictSeenAt = index
    }
    const rawPath = typeof input.path === 'string' ? input.path : null
    if (rawPath && (name === 'read' || name === 'write' || name === 'edit') && !isError) {
      const rel = normalize(rawPath)
      if (name === 'read') {
        evidence.filesRead.push(rel)
        if (conflictSeenAt >= 0 && index > conflictSeenAt) readAfterConflict = true
      } else {
        evidence.filesWritten.push(rel)
        if (options.conflictInjected) evidence.writesAfterInjection.push(rel)
      }
    }
    if (name === 'delegate_agents' || name === 'delegate_agent') {
      // 兜底：即使 turn/delegation 汇总缺失，也从工具参数保留委派请求证据（仅用于诊断）。
      const tasks = Array.isArray(input.tasks) ? input.tasks : input.task ? [input] : []
      if (evidence.delegations.length === 0 && tasks.length > 0) {
        evidence.toolNames.push(`delegate_requests:${tasks.length}`)
      }
    }
  }
  evidence.reReadAfterConflict = readAfterConflict
  evidence.conflictInjected = options.conflictInjected === true
  if (options.marker) evidence.conflictMarker = options.marker

  const delegation = parentEnd?.delegation as
    | {
        children?: Array<{
          childSessionId?: string
          role?: string
          status?: string
          startedAt?: number
          finishedAt?: number
          durationMs?: number
          deliveryStatus?: string
          delivery?: { status?: string; changedFiles?: string[] }
          output?: string
        }>
      }
    | undefined
  for (const child of delegation?.children ?? []) {
    const childSession = child.childSessionId ? sessionById.get(child.childSessionId) : undefined
    const childSteps: Array<Record<string, unknown>> = []
    let childOutput = child.output ?? ''
    if (childSession) {
      const latestEnd = [...childSession.ends.values()].sort((a, b) => (a.at ?? 0) - (b.at ?? 0)).pop()
      childSteps.push(...(latestEnd?.steps ?? []))
      if (!childOutput && typeof latestEnd?.text === 'string') childOutput = latestEnd.text
    }
    const tools: string[] = []
    const readFiles: string[] = []
    const changedFiles: string[] = [...(child.delivery?.changedFiles ?? [])]
    for (const step of childSteps) {
      const name = String(step.name ?? '')
      if (name) tools.push(name)
      const input = (step.input ?? {}) as Record<string, unknown>
      const rawPath = typeof input.path === 'string' ? input.path : null
      if (rawPath && step.status !== 'error') {
        if (name === 'read') readFiles.push(normalize(rawPath))
        if (name === 'write' || name === 'edit') {
          const rel = normalize(rawPath)
          if (!changedFiles.includes(rel)) changedFiles.push(rel)
        }
      }
    }
    evidence.delegations.push({
      ...(child.childSessionId ? { childSessionId: child.childSessionId } : {}),
      ...(child.role ? { role: child.role } : {}),
      ...(child.status ? { status: child.status } : {}),
      ...(typeof child.startedAt === 'number' ? { startedAt: child.startedAt } : {}),
      ...(typeof child.finishedAt === 'number' ? { finishedAt: child.finishedAt } : {}),
      ...(typeof child.durationMs === 'number' ? { durationMs: child.durationMs } : {}),
      tools,
      readFiles,
      changedFiles,
      ...(childOutput ? { output: childOutput } : {}),
      ...(child.deliveryStatus || child.delivery?.status
        ? { deliveryStatus: child.deliveryStatus ?? child.delivery?.status }
        : {}),
    })
  }
  const overlap = computeOverlap(
    evidence.delegations
      .filter((item) => typeof item.startedAt === 'number' && typeof item.finishedAt === 'number')
      .map((item) => ({ startedAt: item.startedAt!, finishedAt: item.finishedAt! })),
  )
  evidence.overlapMs = overlap.overlapMs
  evidence.maxConcurrency = overlap.maxConcurrency
  return evidence
}

/** 真实 Electron + 付费模型适配器（只在获授权且预检通过时被调用）。 */
export function createElectronRealEvalAdapter(): RealEvalAdapter {
  let cumulative: RealEvalSpend = emptySpend({
    ledgerStatus: 'ok',
    complete: true,
    uncertain: false,
  })
  let tasksRun = 0
  return {
    label: 'electron-real-model',
    async preflight() {
      const { realCredentialsHome } = await import('./runner')
      const sourceHome = realCredentialsHome()
      if (!sourceHome) {
        return {
          ok: false,
          code: 'NO_CREDENTIALS',
          message: '缺少真实渠道配置（~/.nioma-dev 或 ~/.nioma 的 channels.json）',
        }
      }
      const preflight = preflightRealHome(sourceHome)
      if (!preflight.ok) return { ok: false, code: preflight.code ?? 'PREFLIGHT', message: preflight.message }
      const mainEntry = resolve('apps/desktop/out/main/index.js')
      if (!existsSync(mainEntry)) {
        return {
          ok: false,
          code: 'NO_BUILD',
          message: '缺少 Electron 构建产物 apps/desktop/out/main/index.js，请先运行 bun run build',
        }
      }
      return { ok: true, message: '凭据结构与构建产物检查通过（未读取或记录任何密钥明文）' }
    },
    async runTask(task) {
      const { prepareHarness, ask } = await import('../e2e-harness')
      const harness = prepareHarness({ prefix: `ma-${task.id}`, projectFiles: task.files })
      let app: Awaited<ReturnType<typeof harness.launch>>['app'] | null = null
      const startedAt = Date.now()
      // 必须在启动/ask 之前采集初始快照。
      const beforeSnapshot = captureProjectSnapshot(harness.project)
      let outcomeText = ''
      let state = 'not-started'
      let taskError: string | undefined
      let injected = false
      let stepNames: string[] = []
      try {
        if (!beforeSnapshot.ok) throw new Error(`初始文件快照失败：${beforeSnapshot.error ?? 'unknown'}`)
        const launched = await harness.launch()
        app = launched.app
        const { setSessionAutoMode } = await import('./runner')
        await setSessionAutoMode(launched.page, 'default').catch(() => false)
        const { visibleStepNames } = await import('../e2e-harness')
        const initialSteps = (await visibleStepNames(launched.page)).length
        let conflictInjected = false
        const poll = async (): Promise<void> => {
          if (!task.conflictFixture || conflictInjected) return
          const steps = await visibleStepNames(launched.page)
          stepNames = steps.slice(initialSteps)
          if (!stepNames.includes('read')) return
          // 观察到模型读完文件后，外部进程改写 fixture 指定行，制造真实过期版本。
          const target = join(harness.project, task.conflictFixture.path)
          const current = readFileSync(target, 'utf8')
          if (!current.includes(task.conflictFixture.linePrefix)) return
          const lines = current.split('\n').map((line) =>
            line.startsWith(task.conflictFixture!.linePrefix)
              ? `${line} ${task.conflictFixture!.marker}`
              : line,
          )
          const temp = join(dirname(target), '.nioma-external.tmp')
          writeFileSync(temp, lines.join('\n'), 'utf8')
          const { renameSync } = await import('node:fs')
          renameSync(temp, target)
          conflictInjected = true
          injected = true
        }
        const outcome = await ask(launched.page, task.prompt, 240_000, undefined, { onPoll: poll })
        outcomeText = outcome.answer
        state = outcome.state
        if (!stepNames.length && outcome.steps.length) stepNames = outcome.steps
      } catch (error) {
        taskError = error instanceof Error ? error.message : String(error)
      } finally {
        try {
          // 清理隔离目录前完成最终快照与费用采集（成功/失败/异常/超时都要执行）。
          const afterSnapshot = captureProjectSnapshot(harness.project)
          const diff =
            beforeSnapshot.ok && afterSnapshot.ok
              ? diffSnapshots(beforeSnapshot.snapshot, afterSnapshot.snapshot)
              : {
                  addedFiles: [],
                  modifiedFiles: [],
                  deletedFiles: [],
                  unchangedFiles: [],
                  changedFiles: [],
                }
          const evidence = collectEvidenceFromHome(harness.home, harness.project, {
            prompt: task.prompt,
            conflictInjected: injected,
            ...(task.conflictFixture ? { marker: task.conflictFixture.marker } : {}),
          })
          if (stepNames.length > 0 && evidence.toolNames.length === 0) {
            evidence.toolNames = stepNames
          }
          const taskSpend = readLedgerCost(harness.home)
          tasksRun += 1
          let spendForTask = taskSpend
          // 如果整轮没有产生任何会话/usage，账本可能不存在：标记为未知而不是 0。
          cumulative = tasksRun === 1 ? spendForTask : addSpend(cumulative, spendForTask)
          if (!afterSnapshot.ok) {
            taskError = taskError ?? `最终文件快照失败：${afterSnapshot.error ?? 'unknown'}`
          }
          if (!beforeSnapshot.ok) {
            taskError = taskError ?? `初始文件快照失败：${beforeSnapshot.error ?? 'unknown'}`
          }
          const checkCtx: RealEvalCheckContext = {
            projectDir: harness.project,
            answer: outcomeText,
            state,
            changedFiles: diff.changedFiles,
            addedFiles: diff.addedFiles,
            modifiedFiles: diff.modifiedFiles,
            deletedFiles: diff.deletedFiles,
            unchangedFiles: diff.unchangedFiles,
            before: beforeSnapshot.snapshot,
            after: afterSnapshot.snapshot,
            files: afterSnapshot.snapshot,
            evidence,
            content: (relative) => contentOf(harness.project, relative),
          }
          const check = taskError
            ? { passed: false, failures: [taskError] }
            : task.check(checkCtx)
          const overlapOk = evidence.overlapMs > 0 && evidence.maxConcurrency >= 2
          return {
            id: task.id,
            title: task.title,
            focus: task.focus,
            category: task.category,
            passed: check.passed && beforeSnapshot.ok && afterSnapshot.ok && !taskError,
            status: check.passed && !taskError ? 'passed' : taskError ? 'error' : 'failed',
            durationMs: Date.now() - startedAt,
            answerPreview: outcomeText.slice(0, 400),
            ...(taskError ? { error: taskError } : {}),
            ...(check.passed ? {} : { objectiveFailure: check.failures.join('；'), failures: check.failures }),
            changedFiles: diff.changedFiles,
            addedFiles: diff.addedFiles,
            modifiedFiles: diff.modifiedFiles,
            deletedFiles: diff.deletedFiles,
            parallelVerified: evidence.delegations.length > 0 ? overlapOk : null,
            delegated: evidence.delegations.length > 0,
            delegations: evidence.delegations,
            conflictVerified: task.conflictFixture
              ? injected && evidence.fileWriteConflicts > 0 && evidence.reReadAfterConflict
              : null,
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          taskError = taskError ?? message
          return {
            id: task.id,
            title: task.title,
            focus: task.focus,
            category: task.category,
            passed: false,
            status: 'error',
            durationMs: Date.now() - startedAt,
            answerPreview: outcomeText.slice(0, 400),
            error: taskError,
            changedFiles: [],
          }
        } finally {
          await app?.close().catch(() => undefined)
          harness.cleanup()
        }
      }
    },
    spent() {
      return { ...cumulative }
    },
  }
}

export interface MockRealEvalOptions {
  costPerTaskCny?: number
  failTaskId?: string
  /** 覆盖某任务写入结果（反向测试：写错文件/新增额外文件/删文件等）。 */
  writesOverride?: (task: RealEvalTaskDef) => Record<string, string> | undefined
  deleteOverride?: (task: RealEvalTaskDef) => string[] | undefined
  evidenceOverride?: (task: RealEvalTaskDef) => Partial<RealEvalEvidence> | undefined
  /** 指定任务结束后模拟账本缺失/费用未知。 */
  unknownCostForTask?: string
  /** 指定任务抛错（并仍产生费用）。 */
  throwForTask?: string
  /** 指定任务产生零费用但账本完整。 */
  zeroCostForTask?: string
  /** 模拟延迟（用于并发/耗时观测）。 */
  delayMsPerTask?: number
  /** 费用采集回调（验证在清理隔离目录之前完成）。 */
  observeCostCapture?: (info: { taskId: string; dirExists: boolean }) => void
}

/**
 * 本地 Mock 适配器：使用同一套快照/差异/证据断言验证编排、反向断言、报告写入
 * 与预算保护（不调用付费模型）。
 */
export function createMockRealEvalAdapter(options: MockRealEvalOptions = {}): RealEvalAdapter {
  const costPerTask = options.costPerTaskCny ?? 0.4
  let cumulative: RealEvalSpend = emptySpend()
  return {
    label: 'local-mock-provider',
    async preflight() {
      return { ok: true, message: '本地 Mock Provider 可用（不调用付费模型）' }
    },
    async runTask(task) {
      const startedAt = Date.now()
      const dir = mkdtempSync(join(tmpdir(), 'nioma-real-mock-'))
      const mock = await startScriptedModel(0)
      let thrown: Error | null = null
      let partialChanged: string[] = []
      let result: RealEvalTaskOutcome | null = null
      let costRecorded = false
      const recordCost = (): void => {
        if (costRecorded) return
        costRecorded = true
        if (options.observeCostCapture) {
          options.observeCostCapture({ taskId: task.id, dirExists: existsSync(dir) })
        }
        if (options.unknownCostForTask === task.id) {
          cumulative = addSpend(cumulative, {
            spentCny: costPerTask,
            reportedCny: costPerTask,
            estimatedCny: 0,
            entries: 1,
            ledgerStatus: 'ledger-missing',
            zeroCostConfirmed: false,
            complete: false,
            uncertain: true,
            reason: '模拟：任务后 usage-ledger 缺失',
          })
        } else if (options.zeroCostForTask === task.id) {
          cumulative = addSpend(cumulative, {
            spentCny: 0,
            reportedCny: 0,
            estimatedCny: 0,
            entries: 1,
            ledgerStatus: 'ok',
            zeroCostConfirmed: true,
            complete: true,
            uncertain: false,
          })
        } else {
          cumulative = addSpend(cumulative, {
            spentCny: costPerTask,
            reportedCny: costPerTask,
            estimatedCny: 0,
            entries: 1,
            ledgerStatus: 'ok',
            zeroCostConfirmed: costPerTask === 0,
            complete: true,
            uncertain: false,
          })
        }
      }
      try {
        for (const [relative, content] of Object.entries(task.files)) {
          const target = join(dir, relative)
          mkdirSync(dirname(target), { recursive: true })
          writeFileSync(target, content)
        }
        const before = captureProjectSnapshot(dir)
        if (!before.ok) throw new Error(`初始文件快照失败：${before.error ?? 'unknown'}`)
        mock.scripts.set(`REAL-MOCK-${task.id}`, [{ text: task.mock.answer }])
        const response = await fetch(`${mock.url}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: 'mock',
            messages: [{ role: 'user', content: `[TASK:REAL-MOCK-${task.id}] ${task.prompt}` }],
          }),
        })
        await response.text()
        if (options.delayMsPerTask) await new Promise((resolve) => setTimeout(resolve, options.delayMsPerTask))
        if (!task.mock.fail) {
          const writes = options.writesOverride?.(task) ?? task.mock.writes ?? {}
          for (const [relative, content] of Object.entries(writes)) {
            const target = join(dir, relative)
            mkdirSync(dirname(target), { recursive: true })
            writeFileSync(target, content)
          }
          const deletes = options.deleteOverride?.(task) ?? task.mock.delete ?? []
          for (const relative of deletes) {
            try {
              const { unlinkSync } = await import('node:fs')
              unlinkSync(join(dir, relative))
            } catch {
              // ignore missing
            }
          }
        }
        const after = captureProjectSnapshot(dir)
        if (!after.ok) throw new Error(`最终文件快照失败：${after.error ?? 'unknown'}`)
        const diff = diffSnapshots(before.snapshot, after.snapshot)
        partialChanged = diff.changedFiles
        if (options.throwForTask === task.id) {
          const simulated = Object.assign(new Error(`simulated failure after request: ${task.id}`), {
            changedFiles: diff.changedFiles,
          })
          recordCost()
          throw simulated
        }
        const evidence: RealEvalEvidence = {
          ...emptyEvidence(),
          ...task.mock.evidence,
          ...(options.evidenceOverride?.(task) ?? {}),
        }
        if (evidence.delegations.length > 0 && evidence.overlapMs === 0 && evidence.maxConcurrency === 0) {
          const overlap = computeOverlap(
            evidence.delegations
              .filter((item) => typeof item.startedAt === 'number' && typeof item.finishedAt === 'number')
              .map((item) => ({ startedAt: item.startedAt!, finishedAt: item.finishedAt! })),
          )
          evidence.overlapMs = overlap.overlapMs
          evidence.maxConcurrency = overlap.maxConcurrency
        }
        const check = options.failTaskId === task.id || task.mock.fail
          ? { passed: false, failures: ['Mock 任务被标记为失败'] }
          : task.check({
              projectDir: dir,
              answer: task.mock.answer,
              state: 'done',
              changedFiles: diff.changedFiles,
              addedFiles: diff.addedFiles,
              modifiedFiles: diff.modifiedFiles,
              deletedFiles: diff.deletedFiles,
              unchangedFiles: diff.unchangedFiles,
              before: before.snapshot,
              after: after.snapshot,
              files: after.snapshot,
              evidence,
              content: (relative) => contentOf(dir, relative),
            })
        const overlapOk = evidence.overlapMs > 0 && evidence.maxConcurrency >= 2
        recordCost()
        result = {
          id: task.id,
          title: task.title,
          focus: task.focus,
          category: task.category,
          passed: check.passed,
          status: check.passed ? 'passed' : 'failed',
          durationMs: Date.now() - startedAt,
          answerPreview: task.mock.answer.slice(0, 200),
          ...(check.passed ? {} : { objectiveFailure: check.failures.join('；'), failures: check.failures }),
          changedFiles: diff.changedFiles,
          addedFiles: diff.addedFiles,
          modifiedFiles: diff.modifiedFiles,
          deletedFiles: diff.deletedFiles,
          parallelVerified: evidence.delegations.length > 0 ? overlapOk : null,
          delegated: evidence.delegations.length > 0,
          delegations: evidence.delegations,
          conflictVerified: task.conflictFixture
            ? evidence.conflictInjected && evidence.fileWriteConflicts > 0 && evidence.reReadAfterConflict
            : null,
        }
      } finally {
        if (!costRecorded) recordCost()
        mock.stop()
        rmSync(dir, { recursive: true, force: true })
      }
      if (thrown) {
        if (partialChanged.length === 0) thrown = Object.assign(thrown, { changedFiles: partialChanged })
        throw thrown
      }
      return result!
    },
    spent() {
      return { ...cumulative }
    },
  }
}
