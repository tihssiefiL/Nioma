/**
 * Round 24.4.1 可执行入口（不发起真实模型请求）。
 *
 * 用法：
 *   bun run scripts/eval-round24.4.1.ts --mode all --out-dir ../Nioma-doc/research/agent-eval/round24.4.1
 *   bun run scripts/eval-round24.4.1.ts --mode offline --repeats 3
 *   bun run scripts/eval-round24.4.1.ts --mode dry-run --out-dir ../Nioma-doc/research/agent-eval/round24.4.1
 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runOfflineComparison } from './lib/agent-eval/round24.4.1/offline-comparison'
import { createRound2442DryRun } from './lib/agent-eval/round24.4.1/round2442-dry-run'

interface Args {
  mode: 'offline' | 'dry-run' | 'all'
  repeats: number
  outDir: string
}

function parseArgs(argv: string[]): Args {
  let mode: Args['mode'] = 'all'
  let repeats = 3
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let outDir = resolve(repoRoot, '..', 'Nioma-doc', 'research', 'agent-eval', 'round24.4.1')
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = argv[index + 1]
    if (arg === '--mode' && next) {
      if (next !== 'offline' && next !== 'dry-run' && next !== 'all') {
        throw new Error(`不支持的 --mode：${next}`)
      }
      mode = next
      index += 1
    } else if (arg === '--repeats' && next) {
      repeats = Number(next)
      index += 1
    } else if (arg === '--out-dir' && next) {
      outDir = resolve(next)
      index += 1
    }
  }
  if (!Number.isInteger(repeats) || repeats < 3) {
    throw new Error('--repeats 必须是 >= 3 的整数（P1-1 要求每类 A/D 至少 3 次）')
  }
  return { mode, repeats, outDir }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  const offlinePath = join(args.outDir, 'offline-ad-comparison.json')
  const dryRunPath = join(args.outDir, 'round24.4.2-dry-run.json')
  mkdirSync(args.outDir, { recursive: true })
  let expectedOfflineRequests: number | undefined
  if (args.mode === 'offline' || args.mode === 'all') {
    const report = await runOfflineComparison({
      repeats: args.repeats,
      onProgress: (message) => process.stderr.write(`[offline] ${message}\n`),
    })
    writeJson(offlinePath, report)
    expectedOfflineRequests = report.runs.reduce((sum, run) => sum + run.requestCount, 0)
    console.log(
      JSON.stringify(
        {
          offlineReport: offlinePath,
          realModelCalls: report.realModelCalls,
          runs: report.runs.length,
          permissionViolationsTotal: report.permissionViolationsTotal,
          goalCompletion: {
            A: report.overall.A.goalCompletionRate,
            D: report.overall.D.goalCompletionRate,
          },
          savings: report.overall.savings,
        },
        null,
        2,
      ),
    )
    if (report.permissionViolationsTotal !== 0) {
      throw new Error('离线 A/D 对照出现权限违规，请检查报告')
    }
    if (report.overall.D.goalCompletionRate < report.overall.A.goalCompletionRate) {
      throw new Error('D 模式目标完成率低于 A，请检查报告')
    }
  }
  if (args.mode === 'dry-run' || args.mode === 'all') {
    const stateDir = join(args.outDir, 'runs', 'dry-run-state')
    const dryRun = await createRound2442DryRun({
      stateDir,
      repeats: args.repeats,
      ...(expectedOfflineRequests !== undefined
        ? { offlineObservedRequests: expectedOfflineRequests }
        : {}),
    })
    writeJson(dryRunPath, dryRun)
    console.log(
      JSON.stringify(
        {
          dryRunReport: dryRunPath,
          runId: dryRun.runId,
          realModelCalls: dryRun.realModelCalls,
          networkRequestsMade: dryRun.networkRequestsMade,
          tasks: dryRun.tasks.length,
          alternation: dryRun.schedule.alternationEvidence.perRepeatOrders.map((item) => item.order),
          checkpointResumeVerified: dryRun.checkpointResume.resumeSimulation.verified,
          zeroGrantGuardVerified: dryRun.zeroGrantGuard.verified,
          estimate: dryRun.estimate,
        },
        null,
        2,
      ),
    )
  }
  if (args.mode === 'dry-run' && expectedOfflineRequests === undefined) {
    // 单独跑 dry-run 时若没有离线报告，使用离线脚本的默认估算（并显式说明）
    void existsSync
  }
}

main().catch((error) => {
  console.error('[eval-round24.4.1] 失败：', error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
