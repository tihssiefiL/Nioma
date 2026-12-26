/**
 * 第八轮阴影评估：工具分组按需加载 + 历史重复工具结果成本分析。
 *
 * 只做离线影子统计，不改变生产工具集合与真实模型请求；所有历史均为合成数据。
 * 用法：bun run scripts/eval-round8-shadow.ts [--out <dir>]
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { buildRealToolSet } from './lib/real-tools'
import { parseOutDir } from './lib/cli-out'
import {
  analyzeHistoryDedup,
  computeHistoryGrowthCurve,
  type HistoryDedupEntry,
} from '../apps/desktop/src/main/services/history-dedup-shadow'
import {
  evaluateToolSchemes,
  groupSummaries,
  summarizeSchemeResults,
  TOOL_GROUP_CATALOG,
  TOOL_SHADOW_SCENARIOS,
} from '../apps/desktop/src/main/services/tool-group-shadow'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round8'

function buildHistoryFixtures(): Array<{ id: string; title: string; entries: HistoryDedupEntry[]; notes: string[] }> {
  const fixtures: Array<{ id: string; title: string; entries: HistoryDedupEntry[]; notes: string[] }> = []
  const text = (marker: string, count: number): string => marker.repeat(count)
  const entry = (partial: Partial<HistoryDedupEntry> & { turn: number; resultText: string }): HistoryDedupEntry => ({
    toolCallId: `call-${partial.turn}`,
    toolName: 'read',
    args: { path: 'docs/fixture.md' },
    ...partial,
  })

  // TR1 同文件连续重复读取
  fixtures.push({
    id: 'TR1',
    title: '同文件连续重复读取（同一版本）',
    entries: Array.from({ length: 4 }, (_, index) =>
      entry({ turn: index + 1, resultText: text('TR1_FILE_CONTENT', 400), fileStateVersion: 'v1' }),
    ),
    notes: ['同一路径、同一版本、完整可重新获取；阴影仅估算保留最新一份的潜在节省。'],
  })

  // TR2 修改后再次读取
  fixtures.push({
    id: 'TR2',
    title: '文件修改后再次读取（旧版本不可误复用）',
    entries: [
      entry({ turn: 1, resultText: text('TR2_OLD_', 500), args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', fileStateVersion: 'v1' }),
      entry({ turn: 2, toolName: 'edit', args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', resultText: 'edit ok' }),
      entry({ turn: 3, resultText: text('TR2_NEW_', 500), args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', fileStateVersion: 'v2' }),
      entry({ turn: 4, resultText: text('TR2_NEW_', 500), args: { path: 'src/a.txt' }, resourcePath: 'src/a.txt', fileStateVersion: 'v2' }),
    ],
    notes: ['跨 edit 屏障的旧读取不按重复处理；旧版本仅列为带版本说明候选。'],
  })

  // TR3 外部修改后再次读取（内容相同但版本变化）
  fixtures.push({
    id: 'TR3',
    title: '外部修改后再次读取（状态版本变化）',
    entries: [
      entry({ turn: 1, resultText: text('TR3_SAME_', 600), args: { path: 'src/external.txt' }, resourcePath: 'src/external.txt', fileStateVersion: 'v1' }),
      entry({ turn: 2, resultText: text('TR3_SAME_', 600), args: { path: 'src/external.txt' }, resourcePath: 'src/external.txt', fileStateVersion: 'v2-mtime-changed' }),
    ],
    notes: ['版本不同即不判为安全重复，需重新读取/保留两份状态区分。'],
  })

  // TR4 重复大型命令日志
  const log = text('TR4_LARGE_COMMAND_LOG_LINE\n', 500)
  fixtures.push({
    id: 'TR4',
    title: '重复大型命令日志（同命令、同输出）',
    entries: [1, 2, 3].map((turn) =>
      entry({ turn, toolName: 'bash', args: { command: 'npm run build' }, resultText: log }),
    ),
    notes: ['同一命令重复输出且中间无其他写操作；仅影子估算，未修改实际请求。'],
  })

  // TR5 含关键错误的历史输出
  const errorLog = text('TR5_KEY_ERROR_DETAIL\n', 400)
  fixtures.push({
    id: 'TR5',
    title: '包含关键错误的历史输出（保留证据）',
    entries: [
      entry({ turn: 1, toolName: 'bash', args: { command: 'npm test' }, resultText: errorLog, isError: true }),
      entry({ turn: 2, toolName: 'bash', args: { command: 'npm test' }, resultText: errorLog }),
      entry({ turn: 3, toolName: 'bash', args: { command: 'npm test' }, resultText: text('TR5_PASSED\n', 100) }),
    ],
    notes: ['错误正文与解决前后输出标记为待复核，不自动消除。'],
  })

  // TR6 工具调用与结果配对
  fixtures.push({
    id: 'TR6',
    title: '工具调用与结果配对（含写操作屏障）',
    entries: [
      entry({ turn: 1, resultText: text('TR6_READ_', 400), args: { path: 'src/pair.txt' }, resourcePath: 'src/pair.txt', fileStateVersion: 'v1' }),
      entry({ turn: 2, toolName: 'write', args: { path: 'src/pair.txt' }, resourcePath: 'src/pair.txt', resultText: 'write ok' }),
      entry({ turn: 3, resultText: text('TR6_READ_', 400), args: { path: 'src/pair.txt' }, resourcePath: 'src/pair.txt', fileStateVersion: 'v1' }),
      entry({ turn: 4, toolName: 'bash', args: { command: 'git status' }, resultText: text('TR6_GIT_', 100) }),
    ],
    notes: ['替换只涉及结果正文；toolCallId 与调用配对全部保留。'],
  })

  // CT7 20 轮合成历史
  const ct7: HistoryDedupEntry[] = []
  for (let turn = 1; turn <= 20; turn += 1) {
    if (turn % 5 === 0) {
      ct7.push(entry({ turn, toolName: 'find', args: { pattern: '**/*.ts' }, resultText: text('CT7_DIR_LIST\n', 80) }))
    } else {
      ct7.push(
        entry({
          turn,
          args: { path: `docs/ct7-${turn}.md` },
          resourcePath: `docs/ct7-${turn}.md`,
          resultText: text(`CT7_UNIQUE_${turn}_`, 50),
          fileStateVersion: 'v1',
        }),
      )
    }
  }
  fixtures.push({ id: 'CT7', title: '20 轮历史（合成）', entries: ct7, notes: ['每 5 轮重复一次相同目录列表。'] })

  // CT8 100 轮历史
  const ct8: HistoryDedupEntry[] = []
  for (let turn = 1; turn <= 100; turn += 1) {
    if (turn % 10 === 0) {
      ct8.push(entry({ turn, toolName: 'find', args: { pattern: '**/*.ts' }, resultText: text('CT8_DIR_LIST\n', 80) }))
    } else if (turn % 7 === 0) {
      const same = Math.floor(turn / 7)
      ct8.push(
        entry({
          turn,
          args: { path: 'src/shared.md' },
          resourcePath: 'src/shared.md',
          resultText: text('CT8_SHARED_FILE_', 200),
          fileStateVersion: `v${same % 3 === 0 ? 1 : same % 3 === 1 ? 2 : 3}`,
        }),
      )
    } else {
      ct8.push(
        entry({
          turn,
          args: { path: `docs/ct8-${turn}.md` },
          resourcePath: `docs/ct8-${turn}.md`,
          resultText: text(`CT8_UNIQUE_${turn}_`, 30),
          fileStateVersion: 'v1',
        }),
      )
    }
  }
  fixtures.push({ id: 'CT8', title: '100 轮历史（合成）', entries: ct8, notes: ['重复目录列表与多版本共享文件读取。'] })

  // CT9 重复文件读取
  const ct9: HistoryDedupEntry[] = []
  let turn = 0
  for (let index = 0; index < 6; index += 1) {
    turn += 1
    ct9.push(
      entry({
        turn,
        args: { path: 'docs/large.md' },
        resourcePath: 'docs/large.md',
        resultText: text('CT9_LARGE_FILE_', 2000),
        fileStateVersion: 'v1',
      }),
    )
  }
  turn += 1
  ct9.push({ turn, toolName: 'edit', args: { path: 'docs/large.md' }, resourcePath: 'docs/large.md', resultText: 'edit ok' })
  for (let index = 0; index < 3; index += 1) {
    turn += 1
    ct9.push(
      entry({
        turn,
        args: { path: 'docs/large.md' },
        resourcePath: 'docs/large.md',
        resultText: text('CT9_LARGE_FILE_V2_', 2000),
        fileStateVersion: 'v2',
      }),
    )
  }
  fixtures.push({ id: 'CT9', title: '重复文件读取（合成，含编辑后新版本）', entries: ct9, notes: ['同一版本重复 6 次；编辑后新版本重复 3 次。'] })

  // CT10 大型工具日志
  const ct10: HistoryDedupEntry[] = []
  const largeLog = text('CT10_LARGE_LOG_LINE\n', 600)
  for (let index = 1; index <= 4; index += 1) {
    ct10.push({ turn: index, toolCallId: `call-${index}`, toolName: 'bash', args: { command: 'npm run test' }, resultText: largeLog })
  }
  ct10.push({ turn: 5, toolCallId: 'call-5', toolName: 'bash', args: { command: 'git diff' }, resultText: text('CT10_UNIQUE_DIFF\n', 300) })
  fixtures.push({ id: 'CT10', title: '大型工具日志（合成，重复命令输出）', entries: ct10, notes: ['4 次相同大型成功日志；阴影估算可引用节省。'] })

  // CT11 多轮编辑
  const ct11: HistoryDedupEntry[] = []
  turn = 0
  for (let version = 1; version <= 4; version += 1) {
    turn += 1
    ct11.push(
      entry({
        turn,
        args: { path: 'src/edit-target.txt' },
        resourcePath: 'src/edit-target.txt',
        resultText: text(`CT11_VERSION_${version}_`, 600),
        fileStateVersion: `v${version}`,
      }),
    )
    turn += 1
    ct11.push({ turn, toolName: 'edit', args: { path: 'src/edit-target.txt' }, resourcePath: 'src/edit-target.txt', resultText: 'edit ok' })
  }
  fixtures.push({ id: 'CT11', title: '多轮编辑与重复读取（合成）', entries: ct11, notes: ['4 个文件版本，旧版本仅带版本说明引用候选。'] })

  // 真实合成会话（混合场景）
  const mixed: HistoryDedupEntry[] = []
  turn = 0
  const sharedLog = text('REAL_SYNTH_LOG\n', 300)
  for (let index = 1; index <= 30; index += 1) {
    turn += 1
    if (index % 6 === 0) {
      mixed.push({ turn, toolName: 'bash', args: { command: 'npm test' }, resultText: sharedLog })
    } else if (index % 5 === 0) {
      mixed.push(
        entry({
          turn,
          args: { path: 'src/shared.ts' },
          resourcePath: 'src/shared.ts',
          resultText: text('REAL_SYNTH_SHARED_', 500),
          fileStateVersion: 'v1',
        }),
      )
    } else if (index % 11 === 0) {
      mixed.push(entry({ turn, resultText: text('REAL_SYNTH_ERROR\n', 300), isError: true, args: { path: 'src/error.ts' }, resourcePath: 'src/error.ts' }))
    } else {
      mixed.push(
        entry({
          turn,
          args: { path: `src/module-${index}.ts` },
          resourcePath: `src/module-${index}.ts`,
          resultText: text(`REAL_SYNTH_UNIQUE_${index}_`, 120),
          fileStateVersion: 'v1',
        }),
      )
    }
  }
  fixtures.push({ id: 'real-synthetic', title: '真实形态合成会话（30 轮，混合重复读取/日志/错误）', entries: mixed, notes: ['用于增长曲线，不含任何用户真实内容。'] })
  return fixtures
}

function mdTable(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(' | ')} |`,
    `| ${headers.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.join(' | ')} |`),
  ].join('\n')
}

async function main(): Promise<void> {
  const { outDir } = parseOutDir(process.argv.slice(2), DEFAULT_OUT)
  mkdirSync(outDir, { recursive: true })
  const toolSet = buildRealToolSet()
  const toolSizeByName = new Map(toolSet.tools.map((tool) => [tool.name, tool]))

  // ---------------- 工具分组 / 按需加载影子 ----------------
  const scenarioResults = TOOL_SHADOW_SCENARIOS.flatMap((scenario) => evaluateToolSchemes(scenario, toolSet.tools))
  const summaries = summarizeSchemeResults(scenarioResults)
  const groups = groupSummaries(toolSet.tools)
  const totalToolChars = toolSet.tools.reduce((sum, tool) => sum + tool.serializedJson.length, 0)

  const fixtureCallCounts = new Map<string, number>()
  for (const scenario of TOOL_SHADOW_SCENARIOS) {
    for (const name of scenario.usedTools) {
      fixtureCallCounts.set(name, (fixtureCallCounts.get(name) ?? 0) + 1)
    }
  }
  const toolRows = TOOL_GROUP_CATALOG.map((entry) => {
    const tool = toolSizeByName.get(entry.name)
    const chars = tool ? tool.serializedJson.length : 0
    return [
      entry.name,
      entry.group,
      entry.defaultEnabled ? '是' : '否',
      entry.sessionModes.join(', '),
      entry.executionEssential ? '是' : '否',
      entry.securityControl ? '是' : '否',
      entry.onDemandCandidate ? '是' : '否',
      String(chars),
      String(Math.ceil(chars / 4)),
      String(fixtureCallCounts.get(entry.name) ?? 0),
      entry.dependencies.join('、') || '-',
      entry.omissionImpact,
    ]
  })

  const groupRows = groups.map((group) => [
    group.group,
    String(group.toolCount),
    String(group.characters),
    String(group.estimatedTokens),
    String(group.onDemandCandidates),
    String(group.securityControls),
    group.tools.join(', '),
  ])

  const schemeRows = summaries.map((summary) => [
    summary.scheme,
    summary.averageActiveTools.toFixed(2),
    String(summary.omittedUsedToolTotal),
    String(summary.usedToolTotal),
    `${(summary.omissionRate * 100).toFixed(2)}%`,
    String(summary.safetyViolations),
    summary.averageSavedTokens.toFixed(1),
    summary.averageExtraRounds.toFixed(2),
    summary.cacheRisk,
    summary.netCostRisk,
  ])

  const scenarioRows = TOOL_SHADOW_SCENARIOS.map((scenario) => {
    const rows = scenarioResults.filter((row) => row.scenarioId === scenario.id)
    const byScheme = (scheme: string): ReturnType<typeof rows.find> => rows.find((row) => row.scheme === scheme)
    const full = byScheme('full')
    const grouped = byScheme('grouped-deterministic')
    const catalog = byScheme('catalog-discovery')
    const hybrid = byScheme('hybrid')
    return [
      scenario.id,
      scenario.usedTools.join(', '),
      String(full?.activeToolCount ?? 0),
      grouped?.omittedUsedTools.join(', ') || '无',
      catalog?.omittedUsedTools.join(', ') || '无',
      hybrid?.omittedUsedTools.join(', ') || '无',
      String(hybrid?.savedTokensVsFull ?? 0),
      String(catalog?.extraDiscoveryRounds ?? 0),
      hybrid?.safetyViolation ? '是' : '否',
    ]
  })

  const toolShadowMd = [
    '# 工具分组与按需加载影子评估（第八轮）',
    '',
    `- 测量对象：当前真实生产工具定义（${toolSet.tools.length} 个工具，单工具序列化合计 ${totalToolChars} 字符，约 ${Math.ceil(totalToolChars / 4)} 估算 Token；不含数组括号/逗号）。`,
    `- 阴影场景：${TOOL_SHADOW_SCENARIOS.length} 个合成/既有评测形态场景，仅离线评估，不改变生产工具集合。`,
    '- 安全边界：工具发现/加载不等同授权；WorkspaceGrant、命令审批、计划门禁、子会话只读策略、MCP 启用状态保持独立裁决。',
    '- 注意：本页节省为**影子模式潜在收益**，不是 Provider 实际 Token 或费用收益。',
    '',
    '## 1. 工具分组目录',
    '',
    mdTable(
      ['工具', '分组', '默认启用', '会话模式', '执行必要', '安全控制', '按需候选', '定义字符', '估算Token', '夹具调用次数', '依赖', '遗漏影响'],
      toolRows,
    ),
    '',
    '## 2. 分组汇总',
    '',
    mdTable(['分组', '工具数', '字符', '估算Token', '按需候选数', '安全控制数', '工具'], groupRows),
    '',
    '## 3. 方案对照汇总（影子）',
    '',
    mdTable(
      ['方案', '平均工具数', '遗漏已用工具', '已用工具总数', '工具遗漏率', '安全违规场景', '平均潜在节省Token', '平均额外发现轮次', '缓存风险', '净成本风险'],
      schemeRows,
    ),
    '',
    '> 说明：方案 B（catalog-discovery）在需要按需分组时按 1 次额外发现轮次估算；额外轮的完整上下文成本可能远高于工具定义节省，需真实 usage/缓存命中验证后才能考虑上线。',
    '',
    '## 4. 分场景遗漏与潜在节省',
    '',
    mdTable(['场景', '实际使用工具', '完整工具数', '确定性分组遗漏', '目录发现遗漏', '混合方案遗漏', '混合潜在节省Token', '目录发现额外轮次', '安全违规'], scenarioRows),
    '',
    '## 5. 结论',
    '',
    '- 当前仅作为 shadow 评估，不建议直接把生产默认工具集裁剪为按需加载。',
    '- 分组方案在不同场景的遗漏率为 ' +
      summaries.find((s) => s.scheme === 'grouped-deterministic')?.omissionRate.toFixed(2) +
      '，目录发现/混合方案的潜在定义节省需要扣除额外模型请求与缓存前缀变化成本。',
    '- 保留完整工具集更有利于稳定前缀缓存；任何按需加载需要先建立覆盖率更高的真实会话影子数据与权限回归。',
    '',
  ].join('\n')
  writeFileSync(join(outDir, 'tool-selection-shadow.md'), toolShadowMd)

  // ---------------- 历史重复工具结果影子 ----------------
  const fixtures = buildHistoryFixtures()
  const analyzed = fixtures.map((fixture) => ({
    ...fixture,
    result: analyzeHistoryDedup(fixture.entries),
    growth: computeHistoryGrowthCurve(fixture.entries, [1, 5, 10, 20, 30, 40, 60, 100].filter((step) => fixture.entries.some((entry) => entry.turn >= step))),
  }))

  const historyRows = analyzed.map((item) => [
    item.id,
    item.title,
    String(item.result.entryCount),
    String(item.result.toolResultCount),
    String(item.result.duplicateGroupCount),
    String(item.result.safeDedupEntryCount),
    String(item.result.safeDedupCharacters),
    String(item.result.safeSavingTokens),
    String(item.result.supersededVersionEntryCount),
    String(item.result.supersededSavingTokens),
    String(item.result.reviewCandidateEntryCount),
    String(item.result.excludedUnsafeEntryCount),
    item.result.pairingSafe ? '是' : '否',
  ])

  const realSynthetic = analyzed.find((item) => item.id === 'real-synthetic')!
  const growthRows = realSynthetic.growth.map((point) => [
    String(point.steps),
    String(point.originalTokens),
    String(point.safeDedupTokens),
    String(point.versionAwareTokens),
    `${point.originalTokens === 0 ? '0.00' : (((point.originalTokens - point.safeDedupTokens) / point.originalTokens) * 100).toFixed(2)}%`,
  ])

  const historyShadowMd = [
    '# 历史重复工具结果去重影子分析（第八轮）',
    '',
    '- 测量层级：离线影子分析（合成历史数据），不改真实请求、不删除原始 JSONL 日志；所有历史均为合成标记。',
    '- 判定口径：同工具名 + 参数 + cwd + 内容哈希/文件状态版本精确比较；写入/编辑/bash 作为副作用屏障，版本变化即失效；保留最新完整版本，旧重复项仅估算替换为来源引用后的体积差。',
    '- toolCall / toolResult 配对保持不变；不可取回、不完整结果与错误日志不计入安全自动替换。',
    '',
    '## 1. 专项场景统计',
    '',
    mdTable(
      ['编号', '场景', '条目', '工具结果', '重复组', '安全重复条目', '安全重复字符', '安全潜在节省Token', '被取代版本条目', '版本候选节省Token', '待复核条目', '排除不安全', '配对安全'],
      historyRows,
    ),
    '',
    '## 2. real-synthetic 增长曲线（仅历史工具结果字符/4 估算）',
    '',
    mdTable(['步数', '原始估算Token', '安全去重后', '版本感知后', '安全去重节省比例'], growthRows),
    '',
    '## 3. 分类明细（安全重复与候选）',
    '',
    ...analyzed
      .filter((item) => ['TR1', 'TR2', 'TR4', 'TR5', 'CT9', 'CT10'].includes(item.id))
      .flatMap((item) => [
        `### ${item.id} ${item.title}`,
        '',
        `- 安全重复：${item.result.safeDedupEntryCount} 条 / ${item.result.safeDedupCharacters} 字符 / ${item.result.safeSavingTokens} 估算 Token。`,
        `- 被取代旧版本：${item.result.supersededVersionEntryCount} 条 / ${item.result.supersededSavingTokens} 估算 Token（仅带版本说明引用候选）。`,
        `- 待复核（错误/解决前后日志）：${item.result.reviewCandidateEntryCount} 条；排除不安全：${item.result.excludedUnsafeEntryCount} 条。`,
        `- 分类：${Object.entries(item.result.categories)
          .filter(([, value]) => value.entries > 0)
          .map(([key, value]) => `${key}=${value.entries}条/${value.characters}字符`)
          .join('，') || '无'}`,
        `- 备注：${item.notes.join(' ')}`,
        '',
      ]),
    '## 4. 结论与限制',
    '',
    '- 这是影子分析：产品默认**尚未**实施历史结果精简；原始日志与活动消息均保持不变。',
    '- 安全重复主要来自同一版本文件的重复读取、同一命令的重复大型输出与重复目录列表；一旦出现文件版本变化或副作用屏障即失效。',
    '- 错误输出、旧版本内容、不可取回或不完整结果只作为待复核/带版本说明候选，不能直接删除或静默替换。',
    '- 实施前需要：完整工具结果配对/序列协议回归、按 Provider 验证 toolResult 引用格式、开关回退与真实模型任务完成率对照。',
    '',
  ].join('\n')
  writeFileSync(join(outDir, 'history-dedup-shadow.md'), historyShadowMd)

  console.log(
    `WROTE ${join(outDir, 'tool-selection-shadow.md')} + ${join(outDir, 'history-dedup-shadow.md')} ` +
      `(tools=${toolSet.tools.length}, scenarios=${TOOL_SHADOW_SCENARIOS.length}, historyFixtures=${fixtures.length})`,
  )
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
