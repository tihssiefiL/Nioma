import { describe, expect, it } from 'vitest'
import {
  analyzeDuplicateShadow,
  buildDuplicateShadowFixture,
  verifyShadowReference,
  type DuplicateShadowEntry,
} from './round24-2-duplicate-shadow'

describe('Round 24.2 重复内容治理影子验证', () => {
  it('覆盖 7 类重复/异常场景且只分析不修改输入', () => {
    const fixture = buildDuplicateShadowFixture()
    const snapshot = JSON.stringify(fixture)
    const report = analyzeDuplicateShadow(fixture)
    expect(JSON.stringify(fixture)).toBe(snapshot)
    expect(report.shadowOnly).toBe(true)
    expect(report.productionModified).toBe(false)
    expect(report.totals.entries).toBe(fixture.length)
    expect(report.categories.same_file_repeated_full_read.count).toBeGreaterThan(0)
    expect(report.categories.different_path_same_content.count).toBeGreaterThan(0)
    expect(report.categories.reread_after_modification.count).toBeGreaterThan(0)
    expect(report.categories.partial_vs_full_read.count).toBeGreaterThan(0)
    expect(report.categories.truncated_tool_output.count).toBeGreaterThan(0)
    expect(report.categories.compaction_lost_original.count).toBeGreaterThan(0)
    expect(report.crossScope.crossSessionSameHashPairs).toBeGreaterThan(0)
    expect(report.crossScope.crossProjectSameHashPairs).toBeGreaterThan(0)
    expect(report.integrity.contentHashMismatches).toBeGreaterThan(0)
  })

  it('候选引用必须是同作用域、同路径、同版本、完整且无截断', () => {
    const fixture = buildDuplicateShadowFixture()
    const report = analyzeDuplicateShadow(fixture)
    expect(report.candidates.length).toBeGreaterThan(0)
    for (const candidate of report.candidates) {
      expect(candidate.scope.sessionId).toBeTruthy()
      expect(candidate.scope.projectId).toBeTruthy()
      const source = fixture.find((entry) => entry.id === candidate.sourceEntryId)!
      const target = fixture.find((entry) => entry.id === candidate.targetEntryId)!
      expect(source.sessionId).toBe(target.sessionId)
      expect(source.projectId).toBe(target.projectId)
      expect(source.path).toBe(target.path)
      expect(source.content).toBe(target.content)
      expect(source.truncated).not.toBe(true)
      expect(target.truncated).not.toBe(true)
      expect(source.complete).toBe(true)
      expect(target.complete).toBe(true)
      expect(candidate.eligibleForAutoReplacement).toBe(true)
      expect(candidate.recoverable).toBe(true)
    }
  })

  it('跨会话/跨项目同内容绝不生成候选引用', () => {
    const fixture = buildDuplicateShadowFixture()
    const report = analyzeDuplicateShadow(fixture)
    for (const candidate of report.candidates) {
      const source = fixture.find((entry) => entry.id === candidate.sourceEntryId)!
      const target = fixture.find((entry) => entry.id === candidate.targetEntryId)!
      expect(source.projectId === target.projectId && source.sessionId === target.sessionId).toBe(true)
    }
    // e11 属于会话 s2，e12 属于项目 p2，绝不与 s1/p1 的 e1 形成候选。
    expect(report.candidates.some((c) => c.sourceEntryId === 'e11' || c.targetEntryId === 'e11')).toBe(false)
    expect(report.candidates.some((c) => c.sourceEntryId === 'e12' || c.targetEntryId === 'e12')).toBe(false)
    expect(report.crossScope.scopedGroupsOnly).toBe(true)
  })

  it('压缩后原文丢失：拒绝引用并记录 spill 可恢复能力，不产生悬空引用', () => {
    const fixture = buildDuplicateShadowFixture()
    const report = analyzeDuplicateShadow(fixture)
    const rejected = report.rejected.find((item) => item.sourceEntryId === 'e7')
    expect(rejected?.reason).toBe('original_lost_after_compaction')
    expect(report.candidates.some((c) => c.sourceEntryId === 'e7')).toBe(false)
    expect(report.compaction.lostOriginalEntries).toBeGreaterThan(0)
    expect(report.compaction.recoverableViaSpill).toBeGreaterThan(0)
    expect(report.integrity.danglingReferenceCount).toBe(0)
    expect(report.integrity.recoveryChecks.checked).toBe(report.candidates.length)
    expect(report.integrity.recoveryChecks.failed).toBe(0)
  })

  it('文件修改后重新读取、部分 vs 完整、截断输出与不同路径同内容分别有明确原因', () => {
    const report = analyzeDuplicateShadow(buildDuplicateShadowFixture())
    expect(report.rejected.some((item) => item.reason === 'version_changed')).toBe(true)
    expect(report.rejected.some((item) => item.reason === 'partial_range_mismatch')).toBe(true)
    expect(report.rejected.some((item) => item.reason === 'truncated_output')).toBe(true)
    expect(report.rejected.some((item) => item.reason === 'different_path_requires_review')).toBe(true)
    expect(report.reviewOnlyPotentialSavings.characters).toBeGreaterThan(0)
  })

  it('引用解析与恢复能力校验：有效引用可回读原文，篡改/越界引用被判无效', () => {
    const fixture = buildDuplicateShadowFixture()
    const report = analyzeDuplicateShadow(fixture)
    const byId = new Map(fixture.map((entry) => [entry.id, entry] as const))
    for (const candidate of report.candidates) {
      const resolved = verifyShadowReference(candidate, byId)
      expect(resolved.valid).toBe(true)
      expect(resolved.content).toBeDefined()
    }
    const candidate = report.candidates[0]!
    // 篡改内容哈希 → 引用无效
    const tamperedTarget = byId.get(candidate.targetEntryId)!
    const tamperedMap = new Map(byId)
    tamperedMap.set(candidate.targetEntryId, { ...tamperedTarget, content: 'tampered content' })
    expect(verifyShadowReference(candidate, tamperedMap).valid).toBe(false)
    // 跨作用域引用 → 无效
    const crossScope = { ...candidate, scope: { sessionId: 'other', projectId: 'other' } }
    expect(verifyShadowReference(crossScope, byId).valid).toBe(false)
    // 目标不可访问 → 无效
    tamperedMap.set(candidate.targetEntryId, { ...tamperedTarget, originalAvailable: false })
    expect(verifyShadowReference(candidate, tamperedMap).valid).toBe(false)
  })

  it('完整性哈希不一致的条目不能成为候选或目标', () => {
    const entries: DuplicateShadowEntry[] = [
      { id: 'a', sessionId: 's', projectId: 'p', turn: 1, toolName: 'read', path: 'x', content: 'hello', complete: true, originalAvailable: true, fileHash: 'deadbeef' },
      { id: 'b', sessionId: 's', projectId: 'p', turn: 2, toolName: 'read', path: 'x', content: 'hello', complete: true, originalAvailable: true },
    ]
    const report = analyzeDuplicateShadow(entries)
    expect(report.integrity.contentHashMismatches).toBe(1)
    expect(report.candidates).toHaveLength(0)
    expect(report.rejected.some((item) => item.reason === 'integrity_hash_mismatch')).toBe(true)
  })
})
