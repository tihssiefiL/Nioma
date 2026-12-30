/**
 * Round 24.2：重复内容治理影子验证（shadow only）。
 *
 * 只分析、不删除生产上下文、不改写真实请求；候选引用必须同时满足：
 * - 同一 sessionId + projectId 作用域（跨会话/跨项目绝不互相引用）；
 * - 内容哈希一致且文件版本一致（文件修改后的重读不能当重复）；
 * - 读取范围一致（部分读取与完整读取不能互相替代）；
 * - 源与目标结果都完整且未被截断；
 * - 目标原文当前仍可访问（压缩后原始内容丢失则拒绝，不产生悬空引用）；
 * - 引用可被解析恢复且哈希校验通过。
 */
import { createHash } from 'node:crypto'

export type DuplicateCategory =
  | 'same_file_repeated_full_read'
  | 'different_path_same_content'
  | 'reread_after_modification'
  | 'partial_vs_full_read'
  | 'truncated_tool_output'
  | 'compaction_lost_original'
  | 'cross_session_same_content'
  | 'cross_project_same_content'
  | 'other'

export interface DuplicateShadowEntry {
  id: string
  sessionId: string
  projectId: string
  turn: number
  toolName: string
  path?: string
  /** 部分读取范围；完整读取为 undefined。 */
  readRange?: { offset?: number; limit?: number }
  content: string
  /** 结果是否完整未截断；false 视为不可复用。 */
  complete: boolean
  /** 工具输出是否发生截断（例如 spill 尾部截断）。 */
  truncated?: boolean
  /** 原文是否仍在当前活动上下文可访问；压缩丢失时为 false。 */
  originalAvailable?: boolean
  /** 原文是否仍可通过授权路径/工具重新取回（shadow 恢复能力判定）。 */
  retrievable?: boolean
  /** 模拟 spill 落盘内容；仅用于恢复能力校验，不含真实用户数据。 */
  spillContent?: string
  /** 文件版本（mtime+size 或显式版本）；未提供时退化为内容哈希。 */
  fileVersion?: string
  /** 文件真实内容哈希；提供时必须与 content 哈希一致，否则视为完整性失败。 */
  fileHash?: string
}

export interface DuplicateReferenceCandidate {
  refId: string
  scope: { sessionId: string; projectId: string }
  sourceEntryId: string
  targetEntryId: string
  contentHash: string
  category: DuplicateCategory
  referenceType: 'same_file_same_version' | 'same_content_different_path'
  characters: number
  estimatedTokens: number
  path?: string
  targetPath?: string
  recoverable: true
  recoverySource: 'active_context' | 'spill'
  eligibleForAutoReplacement: boolean
}

export interface DuplicateRejectedCandidate {
  sourceEntryId: string
  targetEntryId?: string
  category: DuplicateCategory
  reason:
    | 'original_lost_after_compaction'
    | 'unrecoverable_original'
    | 'truncated_output'
    | 'incomplete_result'
    | 'partial_range_mismatch'
    | 'version_changed'
    | 'different_path_requires_review'
    | 'version_mismatch'
    | 'integrity_hash_mismatch'
    | 'cross_scope_isolated'
  characters: number
}

export interface DuplicateShadowReport {
  shadowOnly: true
  productionModified: false
  totals: {
    entries: number
    characters: number
    utf8Bytes: number
    estimatedTokens: number
    duplicateGroups: number
    duplicateEntries: number
    duplicateCharacters: number
  }
  categories: Record<DuplicateCategory, { count: number; characters: number; estimatedTokens: number }>
  candidates: DuplicateReferenceCandidate[]
  rejected: DuplicateRejectedCandidate[]
  safePotentialSavings: { characters: number; estimatedTokens: number }
  reviewOnlyPotentialSavings: { characters: number; estimatedTokens: number }
  integrity: {
    contentHashMismatches: number
    versionMismatches: number
    incompleteEntries: number
    truncatedEntries: number
    originalUnavailableEntries: number
    verifiedReferenceCount: number
    danglingReferenceCount: number
    recoveryChecks: { checked: number; recovered: number; failed: number }
  }
  crossScope: {
    crossSessionSameHashPairs: number
    crossProjectSameHashPairs: number
    scopedGroupsOnly: true
  }
  compaction: {
    lostOriginalEntries: number
    recoverableViaSpill: number
  }
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

function rangeKey(range: DuplicateShadowEntry['readRange']): string {
  if (!range) return 'full'
  return `partial:${range.offset ?? ''}:${range.limit ?? ''}`
}

function emptyCategories(): Record<DuplicateCategory, { count: number; characters: number; estimatedTokens: number }> {
  return {
    same_file_repeated_full_read: { count: 0, characters: 0, estimatedTokens: 0 },
    different_path_same_content: { count: 0, characters: 0, estimatedTokens: 0 },
    reread_after_modification: { count: 0, characters: 0, estimatedTokens: 0 },
    partial_vs_full_read: { count: 0, characters: 0, estimatedTokens: 0 },
    truncated_tool_output: { count: 0, characters: 0, estimatedTokens: 0 },
    compaction_lost_original: { count: 0, characters: 0, estimatedTokens: 0 },
    cross_session_same_content: { count: 0, characters: 0, estimatedTokens: 0 },
    cross_project_same_content: { count: 0, characters: 0, estimatedTokens: 0 },
    other: { count: 0, characters: 0, estimatedTokens: 0 },
  }
}

function addCategory(
  categories: ReturnType<typeof emptyCategories>,
  category: DuplicateCategory,
  characters: number,
): void {
  categories[category].count += 1
  categories[category].characters += characters
  categories[category].estimatedTokens += Math.ceil(characters / 4)
}

/** 校验一条候选引用是否可解析（供报告与测试验证无悬空引用）。 */
export function verifyShadowReference(
  candidate: DuplicateReferenceCandidate,
  entriesById: Map<string, DuplicateShadowEntry>,
): { valid: boolean; content?: string; reason?: string } {
  const target = entriesById.get(candidate.targetEntryId)
  if (!target) return { valid: false, reason: 'target_missing' }
  if (target.sessionId !== candidate.scope.sessionId || target.projectId !== candidate.scope.projectId) {
    return { valid: false, reason: 'cross_scope_reference' }
  }
  if (sha256(target.content) !== candidate.contentHash) return { valid: false, reason: 'hash_mismatch' }
  if (target.originalAvailable === false) {
    if (target.spillContent !== undefined && sha256(target.spillContent) === candidate.contentHash) {
      return { valid: false, reason: 'target_not_in_active_context_spill_only' }
    }
    return { valid: false, reason: 'target_unavailable' }
  }
  return { valid: true, content: target.content }
}

/**
 * 分析一组工具结果，输出影子候选与拒绝原因；绝不修改输入或生产上下文。
 */
export function analyzeDuplicateShadow(entries: readonly DuplicateShadowEntry[]): DuplicateShadowReport {
  const categories = emptyCategories()
  const candidates: DuplicateReferenceCandidate[] = []
  const rejected: DuplicateRejectedCandidate[] = []
  const entriesById = new Map(entries.map((entry) => [entry.id, entry] as const))
  const hashes = new Map(entries.map((entry) => [entry.id, sha256(entry.content)] as const))
  const ordered = [...entries].sort((a, b) => a.turn - b.turn || a.id.localeCompare(b.id))

  let contentHashMismatches = 0
  let versionMismatches = 0
  let incompleteEntries = 0
  let truncatedEntries = 0
  let originalUnavailableEntries = 0
  let crossSessionPairs = 0
  let crossProjectPairs = 0
  let lostOriginalEntries = 0
  let recoverableViaSpill = 0
  const duplicateGroups = new Set<string>()
  const duplicateEntryIds = new Set<string>()

  for (const entry of ordered) {
    if (entry.complete === false) incompleteEntries += 1
    if (entry.truncated === true) truncatedEntries += 1
    if (entry.originalAvailable === false) {
      originalUnavailableEntries += 1
      lostOriginalEntries += 1
      if (entry.spillContent !== undefined && sha256(entry.spillContent) === hashes.get(entry.id)) {
        recoverableViaSpill += 1
      }
    }
    if (entry.fileHash !== undefined && entry.fileHash !== hashes.get(entry.id)) {
      contentHashMismatches += 1
    }
  }

  // 跨作用域同哈希只做隔离统计，绝不进入候选。
  const allByHash = new Map<string, DuplicateShadowEntry[]>()
  for (const entry of ordered) {
    const hash = hashes.get(entry.id)!
    const list = allByHash.get(hash) ?? []
    list.push(entry)
    allByHash.set(hash, list)
  }
  for (const list of allByHash.values()) {
    if (list.length < 2) continue
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i]!
        const b = list[j]!
        if (a.projectId !== b.projectId) {
          crossProjectPairs += 1
          addCategory(categories, 'cross_project_same_content', a.content.length)
        } else if (a.sessionId !== b.sessionId) {
          crossSessionPairs += 1
          addCategory(categories, 'cross_session_same_content', a.content.length)
        }
      }
    }
  }

  // 同一作用域内按 (path, range) 观察版本变化（文件修改后的重新读取）。
  const latestByPathRange = new Map<string, DuplicateShadowEntry>()
  const latestByPath = new Map<string, DuplicateShadowEntry>()
  const lastSeenByScopeHash = new Map<string, DuplicateShadowEntry>()
  const latestCompleteByScopeHash = new Map<string, DuplicateShadowEntry>()
  for (const entry of ordered) {
    const scopeKey = `${entry.projectId}::${entry.sessionId}`
    const hash = hashes.get(entry.id)!
    if (entry.path) {
      const pathKey = `${scopeKey}::${entry.path}`
      const pathPrevious = latestByPath.get(pathKey)
      if (
        pathPrevious &&
        rangeKey(pathPrevious.readRange) !== rangeKey(entry.readRange) &&
        (pathPrevious.content.includes(entry.content) || entry.content.includes(pathPrevious.content))
      ) {
        addCategory(categories, 'partial_vs_full_read', Math.min(pathPrevious.content.length, entry.content.length))
        duplicateGroups.add(`${pathKey}:partial-full`)
        duplicateEntryIds.add(pathPrevious.id)
        duplicateEntryIds.add(entry.id)
        rejected.push({
          sourceEntryId: pathPrevious.id,
          targetEntryId: entry.id,
          category: 'partial_vs_full_read',
          reason: 'partial_range_mismatch',
          characters: pathPrevious.content.length,
        })
      }
      const pathRangeKey = `${pathKey}::${rangeKey(entry.readRange)}`
      const previous = latestByPathRange.get(pathRangeKey)
      if (previous && hashes.get(previous.id) !== hash) {
        versionMismatches += 1
        addCategory(categories, 'reread_after_modification', previous.content.length)
        duplicateGroups.add(`${pathRangeKey}:version-change`)
        duplicateEntryIds.add(previous.id)
        duplicateEntryIds.add(entry.id)
        // 版本变化不是重复：记录显式拒绝，禁止把旧内容当最新引用。
        rejected.push({
          sourceEntryId: previous.id,
          targetEntryId: entry.id,
          category: 'reread_after_modification',
          reason: 'version_changed',
          characters: previous.content.length,
        })
      }
      latestByPathRange.set(pathRangeKey, entry)
      latestByPath.set(pathKey, entry)
    }

    // 同作用域同哈希重复：保留最新完整版本，评估把更早重复替换为引用。
    const groupKey = `${scopeKey}::${hash}`
    const previous = lastSeenByScopeHash.get(groupKey)
    if (previous) {
      duplicateGroups.add(groupKey)
      duplicateEntryIds.add(previous.id)
      duplicateEntryIds.add(entry.id)
    }
    lastSeenByScopeHash.set(groupKey, entry)
    const targetForCandidate =
      entry.complete !== false && entry.truncated !== true
        ? entry
        : latestCompleteByScopeHash.get(groupKey)
    if (targetForCandidate) latestCompleteByScopeHash.set(groupKey, targetForCandidate)

    if (!previous) {
      continue
    }
    const target = targetForCandidate
    if (!target) {
      rejected.push({
        sourceEntryId: previous.id,
        targetEntryId: entry.id,
        category: entry.truncated === true ? 'truncated_tool_output' : 'other',
        reason: entry.truncated === true ? 'truncated_output' : 'incomplete_result',
        characters: previous.content.length,
      })
      continue
    }
    const samePath = previous.path === target.path
    const sameRange = rangeKey(previous.readRange) === rangeKey(target.readRange)
    const sameVersion =
      !previous.fileVersion || !target.fileVersion || previous.fileVersion === target.fileVersion
    let category: DuplicateCategory = samePath ? 'same_file_repeated_full_read' : 'different_path_same_content'
    if (target.truncated === true || previous.truncated === true) category = 'truncated_tool_output'
    else if (target.complete === false || previous.complete === false) category = 'other'
    else if (!sameRange) category = 'partial_vs_full_read'
    else if (samePath && !sameVersion) category = 'reread_after_modification'
    addCategory(categories, category, previous.content.length)

    const reject = (
      reason: DuplicateRejectedCandidate['reason'],
      categoryOverride: DuplicateCategory = category,
    ) => {
      rejected.push({
        sourceEntryId: previous.id,
        targetEntryId: target.id,
        category: categoryOverride,
        reason,
        characters: previous.content.length,
      })
      if (categoryOverride === 'compaction_lost_original') {
        addCategory(categories, 'compaction_lost_original', previous.content.length)
      }
    }

    if (previous.fileHash !== undefined && previous.fileHash !== hashes.get(previous.id)) {
      reject('integrity_hash_mismatch')
      continue
    }
    if (target.fileHash !== undefined && target.fileHash !== hashes.get(target.id)) {
      reject('integrity_hash_mismatch')
      continue
    }
    if (target.truncated === true || previous.truncated === true) {
      reject('truncated_output')
      continue
    }
    if (target.complete === false || previous.complete === false) {
      reject('incomplete_result')
      continue
    }
    if (!sameRange) {
      reject('partial_range_mismatch')
      continue
    }
    if (samePath && !sameVersion) {
      reject('version_mismatch')
      continue
    }
    if (target.originalAvailable === false) {
      const spillOk =
        target.spillContent !== undefined && sha256(target.spillContent) === hashes.get(target.id)
      reject(spillOk ? 'original_lost_after_compaction' : 'unrecoverable_original', 'compaction_lost_original')
      continue
    }
    if (target.retrievable === false && target.originalAvailable !== true) {
      reject('unrecoverable_original')
      continue
    }
    if (!samePath) {
      reject('different_path_requires_review', 'different_path_same_content')
      continue
    }
    const candidate: DuplicateReferenceCandidate = {
      refId: `ref:${scopeKey}:${previous.id}->${target.id}`,
      scope: { sessionId: target.sessionId, projectId: target.projectId },
      sourceEntryId: previous.id,
      targetEntryId: target.id,
      contentHash: hash,
      category: 'same_file_repeated_full_read',
      referenceType: 'same_file_same_version',
      characters: previous.content.length,
      estimatedTokens: Math.ceil(previous.content.length / 4),
      ...(target.path ? { path: target.path, targetPath: target.path } : {}),
      recoverable: true,
      recoverySource: 'active_context',
      eligibleForAutoReplacement: true,
    }
    const verification = verifyShadowReference(candidate, entriesById)
    if (!verification.valid) {
      rejected.push({
        sourceEntryId: previous.id,
        targetEntryId: target.id,
        category,
        reason:
          verification.reason === 'target_unavailable' || verification.reason === 'target_not_in_active_context_spill_only'
            ? 'original_lost_after_compaction'
            : 'unrecoverable_original',
        characters: previous.content.length,
      })
      continue
    }
    candidates.push(candidate)
  }

  // 完整性校验：所有候选引用都必须可解析且哈希一致。
  let verified = 0
  let dangling = 0
  let recoveryChecked = 0
  let recoverySuccess = 0
  let recoveryFailed = 0
  for (const candidate of candidates) {
    recoveryChecked += 1
    const verification = verifyShadowReference(candidate, entriesById)
    if (verification.valid) {
      verified += 1
      recoverySuccess += 1
    } else {
      dangling += 1
      recoveryFailed += 1
    }
  }

  const totalCharacters = ordered.reduce((sum, entry) => sum + entry.content.length, 0)
  const totalBytes = ordered.reduce((sum, entry) => sum + Buffer.byteLength(entry.content, 'utf8'), 0)
  const duplicateCharacters = [...duplicateEntryIds]
    .map((id) => entriesById.get(id)?.content.length ?? 0)
    .reduce((sum, value) => sum + value, 0)
  const safeChars = candidates.reduce((sum, candidate) => sum + candidate.characters, 0)
  const reviewChars = rejected
    .filter((item) => item.reason === 'different_path_requires_review')
    .reduce((sum, item) => sum + item.characters, 0)
  return {
    shadowOnly: true,
    productionModified: false,
    totals: {
      entries: ordered.length,
      characters: totalCharacters,
      utf8Bytes: totalBytes,
      estimatedTokens: Math.ceil(totalCharacters / 4),
      duplicateGroups: duplicateGroups.size,
      duplicateEntries: duplicateEntryIds.size,
      duplicateCharacters,
    },
    categories,
    candidates,
    rejected,
    safePotentialSavings: { characters: safeChars, estimatedTokens: Math.ceil(safeChars / 4) },
    reviewOnlyPotentialSavings: { characters: reviewChars, estimatedTokens: Math.ceil(reviewChars / 4) },
    integrity: {
      contentHashMismatches,
      versionMismatches,
      incompleteEntries,
      truncatedEntries,
      originalUnavailableEntries,
      verifiedReferenceCount: verified,
      danglingReferenceCount: dangling,
      recoveryChecks: {
        checked: recoveryChecked,
        recovered: recoverySuccess,
        failed: recoveryFailed,
      },
    },
    crossScope: {
      crossSessionSameHashPairs: crossSessionPairs,
      crossProjectSameHashPairs: crossProjectPairs,
      scopedGroupsOnly: true,
    },
    compaction: {
      lostOriginalEntries,
      recoverableViaSpill,
    },
  }
}

/**
 * 覆盖需求列出的 7 类场景的确定性合成夹具（不含真实用户数据）。
 */
export function buildDuplicateShadowFixture(): DuplicateShadowEntry[] {
  const fileA = 'export function total(items: number[]) {\n  return items.reduce((a, b) => a + b, 0)\n}\n'
  const fileLong = 'line\n'.repeat(200)
  return [
    // 1) 同一文件重复完整读取
    { id: 'e1', sessionId: 's1', projectId: 'p1', turn: 1, toolName: 'read', path: 'src/a.ts', content: fileA, complete: true, originalAvailable: true, fileVersion: 'v1' },
    { id: 'e2', sessionId: 's1', projectId: 'p1', turn: 2, toolName: 'read', path: 'src/a.ts', content: fileA, complete: true, originalAvailable: true, fileVersion: 'v1' },
    // 2) 不同路径但内容相同
    { id: 'e3', sessionId: 's1', projectId: 'p1', turn: 3, toolName: 'read', path: 'src/copy-a.ts', content: fileA, complete: true, originalAvailable: true, fileVersion: 'v1' },
    // 3) 文件修改后的重新读取（版本/内容变化）
    { id: 'e4', sessionId: 's1', projectId: 'p1', turn: 4, toolName: 'read', path: 'src/a.ts', content: `${fileA}// patched\n`, complete: true, originalAvailable: true, fileVersion: 'v2' },
    // 4) 部分读取与完整读取
    { id: 'e5', sessionId: 's1', projectId: 'p1', turn: 5, toolName: 'read', path: 'src/long.ts', content: fileLong, complete: true, originalAvailable: true, fileVersion: 'v1' },
    { id: 'e6', sessionId: 's1', projectId: 'p1', turn: 6, toolName: 'read', path: 'src/long.ts', readRange: { offset: 0, limit: 50 }, content: 'line\n'.repeat(50), complete: true, originalAvailable: true, fileVersion: 'v1' },
    // 5) 上下文压缩后原始内容丢失（目标与重复都在同 hash group，目标原文不可用）
    { id: 'e7', sessionId: 's1', projectId: 'p1', turn: 7, toolName: 'bash', path: 'build.log', content: 'BUILD OK\n'.repeat(80), complete: true, originalAvailable: false, spillContent: 'BUILD OK\n'.repeat(80), retrievable: true },
    { id: 'e8', sessionId: 's1', projectId: 'p1', turn: 8, toolName: 'bash', path: 'build.log', content: 'BUILD OK\n'.repeat(80), complete: true, originalAvailable: false, spillContent: 'BUILD OK\n'.repeat(80), retrievable: true },
    // 6) 工具输出截断
    { id: 'e9', sessionId: 's1', projectId: 'p1', turn: 9, toolName: 'grep', path: 'src/a.ts', content: 'match\n'.repeat(70), complete: true, truncated: true, originalAvailable: true },
    { id: 'e10', sessionId: 's1', projectId: 'p1', turn: 10, toolName: 'grep', path: 'src/a.ts', content: 'match\n'.repeat(70), complete: true, originalAvailable: true },
    // 7) 跨会话 / 跨项目隔离
    { id: 'e11', sessionId: 's2', projectId: 'p1', turn: 11, toolName: 'read', path: 'src/a.ts', content: fileA, complete: true, originalAvailable: true, fileVersion: 'v1' },
    { id: 'e12', sessionId: 's1', projectId: 'p2', turn: 12, toolName: 'read', path: 'src/a.ts', content: fileA, complete: true, originalAvailable: true, fileVersion: 'v1' },
    // 完整性校验：fileHash 与内容不一致
    { id: 'e13', sessionId: 's1', projectId: 'p1', turn: 13, toolName: 'read', path: 'src/bad.ts', content: 'tampered\n', complete: true, originalAvailable: true, fileVersion: 'v1', fileHash: sha256('original\n') },
  ]
}
