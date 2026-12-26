import { describe, expect, it } from 'vitest'
import { analyzeHistoryDedup, computeHistoryGrowthCurve, type HistoryDedupEntry } from './history-dedup-shadow'
import {
  evaluateToolSchemes,
  groupSummaries,
  summarizeSchemeResults,
  TOOL_GROUP_CATALOG,
  TOOL_SHADOW_SCENARIOS,
} from './tool-group-shadow'
import { buildRealToolSet } from '../../../../../scripts/lib/real-tools'

function entry(partial: Partial<HistoryDedupEntry> & { turn: number; resultText: string }): HistoryDedupEntry {
  return {
    toolCallId: `call-${partial.turn}`,
    toolName: 'read',
    args: { path: 'src/a.txt' },
    ...partial,
  }
}

describe('tool grouping shadow', () => {
  const tools = buildRealToolSet().tools

  it('41 个工具全部有分组元数据且覆盖真实工具名', () => {
    expect(TOOL_GROUP_CATALOG.map((t) => t.name).sort()).toEqual(tools.map((t) => t.name).sort())
    expect(groupSummaries(tools).reduce((sum, group) => sum + group.toolCount, 0)).toBe(41)
    const browser = groupSummaries(tools).find((group) => group.group === 'browser')!
    expect(browser.toolCount).toBe(10)
    expect(browser.onDemandCandidates).toBe(10)
  })

  it('影子方案不遗漏场景实际使用的工具，并计算潜在节省与额外发现轮次', () => {
    const scenario = TOOL_SHADOW_SCENARIOS.find((item) => item.id === 'file-edit')!
    const results = evaluateToolSchemes(scenario, tools)
    const full = results.find((r) => r.scheme === 'full')!
    const hybrid = results.find((r) => r.scheme === 'hybrid')!
    expect(full.omittedUsedTools).toEqual([])
    expect(hybrid.omittedUsedTools).toEqual([])
    expect(hybrid.savedTokensVsFull).toBeGreaterThan(0)
    expect(hybrid.safetyViolation).toBe(false)
    expect(hybrid.extraDiscoveryRounds).toBe(0)

    const browser = TOOL_SHADOW_SCENARIOS.find((item) => item.id === 'browser')!
    const browserResults = evaluateToolSchemes(browser, tools)
    const catalog = browserResults.find((r) => r.scheme === 'catalog-discovery')!
    expect(catalog.extraDiscoveryRounds).toBe(1)
    expect(catalog.omittedUsedTools).toEqual([])
    expect(catalog.savedTokensVsFull).toBeGreaterThan(0)
  })

  it('按场景分组可能遗漏工具：影子评估明确统计遗漏率与安全工具遗漏', () => {
    // 强制构造一个分组方案遗漏使用的工具（只读 profile 却调用 edit）
    const scenario = {
      id: 'mismatch',
      title: '场景信号与实际使用不一致',
      profile: 'read_only' as const,
      usedTools: ['read', 'edit', 'ask_user'],
      signals: { explicitIntent: 'none' as const },
    }
    const results = evaluateToolSchemes(scenario, tools)
    const grouped = results.find((r) => r.scheme === 'grouped-deterministic')!
    expect(grouped.omittedUsedTools).toContain('edit')
    expect(grouped.omissionRate).toBeGreaterThan(0)
    const askScenario = {
      id: 'missing-ask',
      title: '缺少安全交互工具',
      profile: 'read_only' as const,
      usedTools: ['ask_user'],
      signals: { explicitIntent: 'none' as const },
    }
    const askGrouped = evaluateToolSchemes(askScenario, tools).find(
      (r) => r.scheme === 'grouped-deterministic',
    )!
    // ask_user 属于 interaction 组，确定性只读方案保留该组
    expect(askGrouped.safetyViolation).toBe(false)
  })

  it('所有影子场景都输出四方案并汇总', () => {
    const all = TOOL_SHADOW_SCENARIOS.flatMap((scenario) => evaluateToolSchemes(scenario, tools))
    expect(all).toHaveLength(TOOL_SHADOW_SCENARIOS.length * 4)
    const summaries = summarizeSchemeResults(all)
    const full = summaries.find((item) => item.scheme === 'full')!
    expect(full.omittedUsedToolTotal).toBe(0)
    expect(full.safetyViolations).toBe(0)
    expect(full.averageSavedTokens).toBe(0)
    const hybrid = summaries.find((item) => item.scheme === 'hybrid')!
    expect(hybrid.omittedUsedToolTotal).toBe(0)
    expect(hybrid.averageSavedTokens).toBeGreaterThan(0)
  })
})

describe('history dedup shadow', () => {
  it('TR1 同文件连续重复读取：保留最新一份，旧重复项仅影子节省', () => {
    const content = 'A'.repeat(4000)
    const result = analyzeHistoryDedup([
      entry({ turn: 1, resultText: content, fileStateVersion: 'v1', retrievable: true }),
      entry({ turn: 2, resultText: content, fileStateVersion: 'v1', retrievable: true }),
      entry({ turn: 3, resultText: content, fileStateVersion: 'v1', retrievable: true }),
    ])
    expect(result.safeDedupEntryCount).toBe(2)
    expect(result.safeDedupCharacters).toBe(8000)
    expect(result.safeSavingTokens).toBe(2000)
    expect(result.duplicateGroupCount).toBe(2)
    expect(result.pairingSafe).toBe(true)
  })

  it('TR2 文件修改后再次读取：跨副作用屏障不计安全重复，不错误复用旧内容', () => {
    const v1 = 'OLD_VERSION_CONTENT'.repeat(200)
    const v2 = 'NEW_VERSION_CONTENT'.repeat(200)
    const result = analyzeHistoryDedup([
      entry({ turn: 1, resultText: v1, args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', fileStateVersion: 'v1' }),
      entry({ turn: 2, toolName: 'edit', args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', resultText: 'edited' }),
      entry({ turn: 3, resultText: v2, args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', fileStateVersion: 'v2' }),
      // 修改后重复读取新版本：两次都在同一版本且无副作用，安全重复
      entry({ turn: 4, resultText: v2, args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', fileStateVersion: 'v2' }),
    ])
    expect(result.safeDedupEntryCount).toBe(1)
    expect(result.safeDedupCharacters).toBe(v2.length)
    // 旧版本被新版本取代，仅作为带版本说明候选
    expect(result.supersededVersionEntryCount).toBe(1)
    expect(result.supersededVersionCharacters).toBe(v1.length)
  })

  it('TR3 外部修改后再次读取：状态版本变化即失效，不按同路径误判重复', () => {
    const content = 'SAME_TEXT_EXTERNAL_TOUCH'.repeat(100)
    const result = analyzeHistoryDedup([
      entry({ turn: 1, resultText: content, args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', fileStateVersion: 'v1' }),
      entry({ turn: 2, resultText: content, args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', fileStateVersion: 'v2-external' }),
    ])
    expect(result.safeDedupEntryCount).toBe(0)
    expect(result.exactDuplicateEntryCount).toBe(0)
    // 版本变化被记录为被取代候选（带版本说明），不会静默当作重复
    expect(result.supersededVersionEntryCount).toBe(1)
  })

  it('TR4 重复大型命令日志：同一命令无状态变化时计入安全候选并分类', () => {
    const log = 'L'.repeat(12000)
    const result = analyzeHistoryDedup([
      entry({ turn: 1, toolName: 'bash', args: { command: 'npm test' }, resultText: log }),
      entry({ turn: 2, toolName: 'bash', args: { command: 'npm test' }, resultText: log }),
      entry({ turn: 3, toolName: 'bash', args: { command: 'npm test' }, resultText: log }),
    ])
    expect(result.safeDedupEntryCount).toBe(2)
    expect(result.safeDedupCharacters).toBe(24000)
    expect(result.categories['large-success-output'].entries).toBe(2)
  })

  it('TR5 关键错误历史输出：标记待复核，不自动当作安全移除', () => {
    const errorLog = 'ERROR_DETAILS'.repeat(500)
    const result = analyzeHistoryDedup([
      entry({ turn: 1, toolName: 'bash', args: { command: 'npm test' }, resultText: errorLog, isError: true }),
      entry({ turn: 2, toolName: 'bash', args: { command: 'npm test' }, resultText: errorLog }),
      entry({ turn: 3, toolName: 'bash', args: { command: 'npm test' }, resultText: 'PASS' }),
    ])
    expect(result.reviewCandidateEntryCount).toBeGreaterThanOrEqual(1)
    // 错误正文不能被自动安全替换
    expect(result.safeDedupCharacters).toBeLessThan(errorLog.length)
  })

  it('不可取回/不完整结果不计入安全替换，配对仍安全', () => {
    const text = 'X'.repeat(3000)
    const result = analyzeHistoryDedup([
      entry({ turn: 1, resultText: text, retrievable: false }),
      entry({ turn: 2, resultText: text, retrievable: false }),
      entry({ turn: 3, toolName: 'read', args: { path: 'src/b.txt' }, resultText: text, complete: false }),
      entry({ turn: 4, toolName: 'read', args: { path: 'src/b.txt' }, resultText: text, complete: false }),
    ])
    expect(result.excludedUnsafeEntryCount).toBe(2)
    expect(result.safeDedupEntryCount).toBe(0)
    expect(result.pairingSafe).toBe(true)
  })

  it('增长曲线对比原始、安全去重与版本感知方案', () => {
    const entries: HistoryDedupEntry[] = []
    for (let i = 1; i <= 60; i += 1) {
      entries.push(
        entry({
          turn: i,
          resultText: (i % 3 === 0 ? 'B' : 'A').repeat(2000),
          args: { path: i % 3 === 0 ? 'src/b.txt' : 'src/a.txt' },
          resourcePath: i % 3 === 0 ? 'src/b.txt' : 'src/a.txt',
          fileStateVersion: 'v1',
        }),
      )
    }
    const points = computeHistoryGrowthCurve(entries, [10, 40, 60])
    expect(points).toHaveLength(3)
    expect(points[0]!.originalTokens).toBeGreaterThan(points[0]!.safeDedupTokens)
    expect(points[2]!.safeDedupTokens).toBeGreaterThan(0)
  })
})
