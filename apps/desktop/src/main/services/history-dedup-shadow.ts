/**
 * 大型历史工具结果去重影子分析（第八轮 P1，shadow mode）。
 *
 * 只统计「如果保留最新完整版本、把更早的完全相同且可安全恢复的历史工具结果
 * 替换为来源引用」的潜在收益；不修改真实请求、不删除原始日志、不改变
 * toolCall/toolResult 配对。所有判定基于内容哈希 + 版本/副作用屏障，不能仅凭
 * 同名工具或同路径判断重复。
 */
import { createHash } from 'node:crypto'

export interface HistoryDedupEntry {
  /** 合成会话中的轮次序号（从 1 开始）。 */
  turn: number
  toolCallId: string
  toolName: string
  args?: Record<string, unknown>
  resultText: string
  isError?: boolean
  /** 资源路径（文件读取/写入），用于副作用屏障与版本检测。 */
  resourcePath?: string
  /** 读取时文件状态版本（内容哈希、mtime+size 或显式版本）；缺失时保守处理。 */
  fileStateVersion?: string
  cwd?: string
  /** 结果是否完整（未截断）；false 时不可作为安全替换候选。 */
  complete?: boolean
  /** 原结果是否仍可按授权路径取回/重新获取；false 时不得移除。 */
  retrievable?: boolean
}

export type DedupCategory =
  | 'repeated-file-read'
  | 'repeated-command-output'
  | 'repeated-directory-listing'
  | 'large-success-output'
  | 'resolved-error-log'
  | 'superseded-file-version'
  | 'other'

export interface HistoryDedupShadowResult {
  entryCount: number
  toolResultCount: number
  duplicateGroupCount: number
  exactDuplicateEntryCount: number
  exactDuplicateCharacters: number
  safeDedupEntryCount: number
  safeDedupCharacters: number
  safeSavingTokens: number
  supersededVersionEntryCount: number
  supersededVersionCharacters: number
  supersededSavingTokens: number
  reviewCandidateEntryCount: number
  reviewCandidateCharacters: number
  excludedUnsafeEntryCount: number
  categories: Record<DedupCategory, { entries: number; characters: number }>
  pairingSafe: boolean
  method: string
  invalidation: string
  notes: string[]
}

const MUTATING_TOOLS = new Set(['write', 'edit'])
const DIRECTORY_TOOLS = new Set(['find', 'ls', 'glob'])

function stableArgs(args: Record<string, unknown> | undefined): string {
  if (!args) return ''
  const record = args
  const keys = Object.keys(record).sort()
  const normalized: Record<string, unknown> = {}
  for (const key of keys) normalized[key] = record[key]
  return JSON.stringify(normalized)
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function pathOf(entry: HistoryDedupEntry): string | undefined {
  if (entry.resourcePath) return entry.resourcePath
  const path = entry.args?.path
  return typeof path === 'string' ? path : undefined
}

function isDirectoryListing(entry: HistoryDedupEntry): boolean {
  return DIRECTORY_TOOLS.has(entry.toolName) || entry.toolName === 'read' && typeof entry.args?.mode === 'string' && entry.args.mode === 'dir'
}

function categoryOf(entry: HistoryDedupEntry): DedupCategory {
  if (entry.isError) return 'resolved-error-log'
  if (isDirectoryListing(entry)) return 'repeated-directory-listing'
  if (entry.toolName === 'read' || entry.toolName === 'grep') return 'repeated-file-read'
  if (entry.toolName === 'bash' || entry.toolName === 'shell_run') {
    return entry.resultText.length >= 2000 ? 'large-success-output' : 'repeated-command-output'
  }
  if (entry.resultText.length >= 2000) return 'large-success-output'
  return 'other'
}

export function analyzeHistoryDedup(entries: readonly HistoryDedupEntry[]): HistoryDedupShadowResult {
  const categories: Record<DedupCategory, { entries: number; characters: number }> = {
    'repeated-file-read': { entries: 0, characters: 0 },
    'repeated-command-output': { entries: 0, characters: 0 },
    'repeated-directory-listing': { entries: 0, characters: 0 },
    'large-success-output': { entries: 0, characters: 0 },
    'resolved-error-log': { entries: 0, characters: 0 },
    'superseded-file-version': { entries: 0, characters: 0 },
    'other': { entries: 0, characters: 0 },
  }
  let toolResultCount = 0
  let duplicateGroupCount = 0
  let exactDuplicateEntryCount = 0
  let exactDuplicateCharacters = 0
  let safeDedupEntryCount = 0
  let safeDedupCharacters = 0
  let supersededVersionEntryCount = 0
  let supersededVersionCharacters = 0
  let reviewCandidateEntryCount = 0
  let reviewCandidateCharacters = 0
  let excludedUnsafeEntryCount = 0

  /** key -> 最近一次完整版本；副作用事件表用于判断期间是否有屏障。 */
  const latestExact = new Map<string, { index: number; entry: HistoryDedupEntry }>()
  /** resourcePath -> 最新读取版本（用于检测被新版本取代的旧内容）。 */
  const latestReadByPath = new Map<string, { index: number; digest: string; entry: HistoryDedupEntry }>()
  const mutationEvents: Array<{ index: number; toolName: string; path?: string; commandKey?: string }> = []
  let previousToolByNameAndArgs = new Map<string, { index: number; isError: boolean }>()

  entries.forEach((entry, index) => {
    if (entry.resultText.length === 0 || !entry.toolName) return
    toolResultCount += 1

    const path = pathOf(entry)
    const mutating = MUTATING_TOOLS.has(entry.toolName)
    const isShell = entry.toolName === 'bash' || entry.toolName === 'shell_run'
    const currentCommandKey = isShell ? stableArgs(entry.args) : undefined

    // 先判定读取版本（在更新 latestRead 之前）。
    if (!mutating && path && (entry.toolName === 'read' || entry.toolName === 'grep')) {
      const previousRead = latestReadByPath.get(path)
      const versionKey = entry.fileStateVersion ?? digest(entry.resultText)
      if (previousRead && previousRead.digest !== versionKey) {
        // 旧版本被后续新版本取代：只能带显式版本说明引用，不能静默消除。
        const older = entries[previousRead.index]!
        if (older.resultText.length > 0) {
          supersededVersionEntryCount += 1
          supersededVersionCharacters += older.resultText.length
          categories['superseded-file-version'].entries += 1
          categories['superseded-file-version'].characters += older.resultText.length
        }
      }
      latestReadByPath.set(path, { index, digest: versionKey, entry })
    }

    const resultDigest = digest(entry.resultText)
    const versionPart = entry.fileStateVersion ?? resultDigest
    const exactKey = digest(
      `${entry.toolName}|${stableArgs(entry.args)}|${entry.cwd ?? ''}|${versionPart}|${resultDigest}`,
    )
    const previous = latestExact.get(exactKey)
    const retrievable = entry.retrievable !== false
    const complete = entry.complete !== false
    const directoryListing = isDirectoryListing(entry)
    const mutationBarrier =
      previous !== undefined &&
      mutationEvents.some((event) => {
        if (event.index <= previous.index || event.index >= index) return false
        if (isShell) {
          // 同一命令重复输出：中间只有相同命令的重复执行不视为状态变化；
          // 其他写文件或不同命令出现时保守视为屏障。
          if (event.toolName === 'write' || event.toolName === 'edit') return true
          if ((event.toolName === 'bash' || event.toolName === 'shell_run') && event.commandKey === currentCommandKey) {
            return false
          }
          return event.toolName === 'bash' || event.toolName === 'shell_run'
        }
        if (directoryListing && (event.toolName === 'write' || event.toolName === 'edit')) return true
        if ((event.toolName === 'write' || event.toolName === 'edit') && path && event.path === path) return true
        // bash/shell 可能修改任意文件；跨 shell 的读取保守视为屏障。
        return event.toolName === 'bash' || event.toolName === 'shell_run'
      })

    if (previous) {
      exactDuplicateEntryCount += 1
      exactDuplicateCharacters += entry.resultText.length
      duplicateGroupCount += 1
      const category = categoryOf(entry)
      categories[category].entries += 1
      categories[category].characters += entry.resultText.length
      if (entry.isError || previous.entry.isError) {
        // 错误历史必须可追溯：只标记为待复核，不自动移除/精简。
        reviewCandidateEntryCount += 1
        reviewCandidateCharacters += entry.resultText.length
        previousToolByNameAndArgs.set(`${entry.toolName}|${stableArgs(entry.args)}`, { index, isError: entry.isError === true })
      } else if (mutationBarrier || !complete || !retrievable) {
        excludedUnsafeEntryCount += 1
      } else {
        // 保留最新一份完整结果；更早的重复项在影子方案中替换为引用。
        safeDedupEntryCount += 1
        safeDedupCharacters += entry.resultText.length
      }
      latestExact.set(exactKey, { index, entry })
    } else {
      latestExact.set(exactKey, { index, entry })
    }
    if (mutating) mutationEvents.push({ index, toolName: entry.toolName, ...(path ? { path } : {}) })
    if (isShell) {
      mutationEvents.push({ index, toolName: entry.toolName, ...(currentCommandKey !== undefined ? { commandKey: currentCommandKey } : {}) })
    }

    // 旧错误日志后续被成功结果覆盖：仍标记为待复核（不得隐藏重要错误）。
    if (!entry.isError && (entry.toolName === 'bash' || entry.toolName === 'shell_run' || entry.toolName === 'read')) {
      const key = `${entry.toolName}|${stableArgs(entry.args)}`
      const previousOutcome = previousToolByNameAndArgs.get(key)
      if (previousOutcome?.isError) {
        const older = entries[previousOutcome.index]!
        if (older && older.resultText.length >= 2000) {
          reviewCandidateEntryCount += 1
          reviewCandidateCharacters += older.resultText.length
          categories['resolved-error-log'].entries += 1
          categories['resolved-error-log'].characters += older.resultText.length
        }
      }
      previousToolByNameAndArgs.set(key, { index, isError: false })
    } else if (entry.isError) {
      previousToolByNameAndArgs.set(`${entry.toolName}|${stableArgs(entry.args)}`, { index, isError: true })
    }
  })

  const tokens = (chars: number): number => (chars <= 0 ? 0 : Math.ceil(chars / 4))
  return {
    entryCount: entries.length,
    toolResultCount,
    duplicateGroupCount,
    exactDuplicateEntryCount,
    exactDuplicateCharacters,
    safeDedupEntryCount,
    safeDedupCharacters,
    safeSavingTokens: tokens(safeDedupCharacters),
    supersededVersionEntryCount,
    supersededVersionCharacters,
    supersededSavingTokens: tokens(supersededVersionCharacters),
    reviewCandidateEntryCount,
    reviewCandidateCharacters,
    excludedUnsafeEntryCount,
    categories,
    pairingSafe: true,
    method:
      '同 toolName + 参数 + cwd + 版本/内容哈希精确比较；保留最新完整版本，更早重复项仅在影子模式估算替换为来源引用后的体积差；跨写入/编辑/bash 屏障不计安全重复',
    invalidation:
      '内容哈希或文件状态版本变化即失效；不同路径/不同读取范围/错误日志/不可取回内容不计入安全自动替换',
    notes: [
      '仅影子分析，未修改真实模型请求或原始历史日志。',
      '替换只影响工具结果正文，不删除 toolCall、toolResult 或调用配对。',
      '错误日志、被新版本取代的旧文件内容只作为待复核/带版本说明候选。',
    ],
  }
}

export interface HistoryGrowthPoint {
  steps: number
  originalTokens: number
  safeDedupTokens: number
  versionAwareTokens: number
}

/**
 * 计算不同影响范围下的上下文增长曲线（仅按保存的历史工具结果字符估算）。
 * - original：不处理；
 * - safeDedup：仅替安全重复历史（保留最新一份）；
 * - versionAware：再对被新版本取代的旧读取结果做带版本说明的引用估算（每条引用按 160 字符计）。
 */
export function computeHistoryGrowthCurve(
  entries: readonly HistoryDedupEntry[],
  checkpoints: readonly number[] = [10, 20, 40, 60, 80, 100],
): HistoryGrowthPoint[] {
  const sorted = [...entries].sort((a, b) => a.turn - b.turn)
  const points: HistoryGrowthPoint[] = []
  for (const steps of checkpoints) {
    const slice = sorted.filter((entry) => entry.turn <= steps)
    const result = analyzeHistoryDedup(slice)
    const originalChars = slice.reduce((sum, entry) => sum + entry.resultText.length, 0)
    const safeChars = originalChars - result.safeDedupCharacters
    const versionAwareChars =
      safeChars -
      Math.max(0, result.supersededVersionCharacters - result.supersededVersionEntryCount * 160)
    points.push({
      steps,
      originalTokens: Math.ceil(originalChars / 4),
      safeDedupTokens: Math.ceil(safeChars / 4),
      versionAwareTokens: Math.ceil(Math.max(0, versionAwareChars) / 4),
    })
  }
  return points
}
