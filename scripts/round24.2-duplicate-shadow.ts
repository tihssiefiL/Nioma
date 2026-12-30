/**
 * Round 24.2 重复内容治理影子验证脚本（只统计，不修改生产上下文）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { analyzeDuplicateShadow, buildDuplicateShadowFixture } from '../apps/desktop/src/main/services/round24-2-duplicate-shadow'

const outDir = process.argv[2] ?? resolve('../Nioma-doc/research/agent-eval/round24.2')
mkdirSync(outDir, { recursive: true })
const report = analyzeDuplicateShadow(buildDuplicateShadowFixture())
writeFileSync(resolve(outDir, 'duplicate-shadow.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8')
console.log(JSON.stringify({ totals: report.totals, integrity: report.integrity, crossScope: report.crossScope, compaction: report.compaction, safePotentialSavings: report.safePotentialSavings, candidates: report.candidates.length, rejectedReasons: report.rejected.map((item) => item.reason) }, null, 2))
