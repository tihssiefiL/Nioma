/**
 * Round 23.9：十项历史真实轨迹只读离线重判入口。
 * 不调用任何真实模型；不修改原始评测记录。
 */
import { resolve } from 'node:path'
import { writeRound239ReplayOutputs } from './lib/agent-eval/round23/round23.9-replay'

const rawDir = resolve('../Nioma-doc/research/agent-eval/round23/raw')
const outDir = resolve('../Nioma-doc/research/agent-eval/round23')
const report = writeRound239ReplayOutputs(rawDir, outDir)
console.log(
  `[round23.9] 离线重判完成：tasks=${report.tasks.length} 原始未修改=${report.rawFilesIntegrity.unchanged} 原始分数保留=${report.originalScoresPreserved} → ${outDir}`,
)
