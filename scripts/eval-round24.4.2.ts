/**
 * Round 24.4.2 独立 CLI 入口（Round 24.4.1.1 P1-4）。
 *
 * 用法：
 *   bun run scripts/eval-round24.4.2.ts                    # 默认 dry-run（零真实请求）
 *   bun run scripts/eval-round24.4.2.ts --mode mock        # 本地 Mock Provider 跑通真实执行框架
 *   bun run scripts/eval-round24.4.2.ts --mode real ...    # 需单独显式授权
 *
 * 真实执行授权必须同时满足 CLI 参数与环境变量：
 *   --mode real --authorize-real --allow-real-network --confirm-credentials
 *   NIOMA_ROUND2442_REAL_AUTHORIZED=1
 *   NIOMA_ROUND2442_ALLOW_NETWORK=1
 *   NIOMA_ROUND2442_REAL_EXECUTION_AUTHORIZED=1（用户单独授权标记）
 *   NIOMA_ROUND2442_API_KEY=<真实凭据>（只读取存在性并透传，绝不写入报告/日志/checkpoint）
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRound2442DryRun } from './lib/agent-eval/round24.4.1/round2442-dry-run'
import { runRound2442Execution } from './lib/agent-eval/round24.4.1/round2442-executor'

interface CliArgs {
  mode: 'dry-run' | 'mock' | 'real'
  runId?: string
  stateDir?: string
  outDir: string
  repeats: number
  resume: boolean
  authorizeReal: boolean
  allowRealNetwork: boolean
  confirmCredentials: boolean
}

function parseArgs(argv: string[]): CliArgs {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  let mode: CliArgs['mode'] = 'dry-run'
  let runId: string | undefined
  let stateDir: string | undefined
  let outDir = resolve(repoRoot, '..', 'Nioma-doc', 'research', 'agent-eval', 'round24.4.5')
  let repeats = 3
  let resume = false
  let authorizeReal = false
  let allowRealNetwork = false
  let confirmCredentials = false
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const next = argv[index + 1]
    if (arg === '--mode' && next) {
      if (next !== 'dry-run' && next !== 'mock' && next !== 'real') {
        throw new Error(`不支持的 --mode：${next}`)
      }
      mode = next
      index += 1
    } else if (arg === '--run-id' && next) {
      runId = next
      index += 1
    } else if (arg === '--state-dir' && next) {
      stateDir = resolve(next)
      index += 1
    } else if (arg === '--out-dir' && next) {
      outDir = resolve(next)
      index += 1
    } else if (arg === '--repeats' && next) {
      repeats = Number(next)
      index += 1
    } else if (arg === '--resume') {
      resume = true
    } else if (arg === '--authorize-real') {
      authorizeReal = true
    } else if (arg === '--allow-real-network') {
      allowRealNetwork = true
    } else if (arg === '--confirm-credentials') {
      confirmCredentials = true
    } else if (arg) {
      throw new Error(`未知参数：${arg}`)
    }
  }
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('--repeats 必须是正整数')
  return {
    mode,
    ...(runId ? { runId } : {}),
    ...(stateDir ? { stateDir } : {}),
    outDir,
    repeats,
    resume,
    authorizeReal,
    allowRealNetwork,
    confirmCredentials,
  }
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (args.resume && !args.runId) throw new Error('恢复必须指定原 --run-id')
  const env = process.env
  const hasCredential = Boolean(env.NIOMA_ROUND2442_API_KEY && env.NIOMA_ROUND2442_API_KEY.length > 0)
  const credentialsAvailable = hasCredential && args.confirmCredentials
  const authorized =
    args.authorizeReal &&
    env.NIOMA_ROUND2442_REAL_AUTHORIZED === '1' &&
    env.NIOMA_ROUND2442_REAL_EXECUTION_AUTHORIZED === '1'
  const allowRealNetwork = args.allowRealNetwork && env.NIOMA_ROUND2442_ALLOW_NETWORK === '1'
  const authorization = { authorized, credentialsAvailable, allowRealNetwork }

  if (args.mode === 'dry-run') {
    const stateDir = args.stateDir ?? join(args.outDir, 'runs', 'dry-run-state')
    const dryRun = await createRound2442DryRun({
      ...(args.runId ? { runId: args.runId } : {}),
      stateDir,
      repeats: args.repeats,
      resume: args.resume,
    })
    const dryRunPath = join(args.outDir, 'round24.4.2-dry-run.json')
    writeJson(dryRunPath, dryRun)
    console.log(
      JSON.stringify(
        {
          mode: 'dry-run',
          dryRunReport: dryRunPath,
          runId: dryRun.runId,
          realModelCalls: dryRun.realModelCalls,
          networkRequestsMade: dryRun.networkRequestsMade,
          tasks: dryRun.tasks.length,
          checkpointResumeVerified: dryRun.checkpointResume.resumeSimulation.verified,
          zeroGrantGuardVerified: dryRun.zeroGrantGuard.verified,
        },
        null,
        2,
      ),
    )
    return
  }

  if (args.mode === 'mock') {
    const runId = args.runId ?? `round2442-mock-${Date.now().toString(36)}`
    const stateDir = args.stateDir ?? join(args.outDir, 'runs', 'mock-execution-state')
    const reportPath = join(args.outDir, 'round24.4.2-mock-execution.json')
    const report = await runRound2442Execution({
      executionMode: 'mock',
      runId,
      stateDir,
      repeats: args.repeats,
      resume: args.resume,
      reportPath,
      onProgress: (message) => process.stderr.write(`[mock] ${message}\n`),
    })
    console.log(
      JSON.stringify(
        {
          mode: 'mock',
          reportPath,
          runId,
          realModelCalls: report.realModelCalls,
          externalNetworkRequests: report.externalNetworkRequests,
          localMockRequests: report.localMockRequests,
          completedTasks: report.checkpoint.completedTasks,
          totalTasks: report.checkpoint.totalTasks,
          budgetRequests: report.budget.requests,
          costAmount: report.budget.costAmount,
          firstByteLatencyMsMean: report.latency.firstByteLatencyMsMean,
        },
        null,
        2,
      ),
    )
    if (report.checkpoint.completedTasks !== report.checkpoint.totalTasks ||
        report.budget.exceeded || report.budget.pendingReservations || report.guard.rejectedCount) {
      process.exitCode = 1
    }
    return
  }

  // real 模式：必须通过所有授权检查。
  if (!authorized || !credentialsAvailable || !allowRealNetwork) {
    throw new Error(
      '真实执行授权不完整：需要 --authorize-real --allow-real-network --confirm-credentials 且环境变量 ' +
        'NIOMA_ROUND2442_REAL_AUTHORIZED=1、NIOMA_ROUND2442_ALLOW_NETWORK=1、' +
        'NIOMA_ROUND2442_REAL_EXECUTION_AUTHORIZED=1、NIOMA_ROUND2442_API_KEY 存在；拒绝发起真实请求',
    )
  }
  const apiKey = env.NIOMA_ROUND2442_API_KEY!
  delete env.NIOMA_ROUND2442_API_KEY
  const report = await runRound2442Execution({
    executionMode: 'real',
    runId: args.runId ?? `round2442-real-${Date.now().toString(36)}`,
    stateDir: args.stateDir ?? join(args.outDir, 'runs', 'real-execution-state'),
    repeats: args.repeats, resume: args.resume, authorization,
    upstreamBaseUrl: 'https://api.deepseek.com/v1', apiKey,
    reportPath: join(args.outDir, 'round24.4.2-real-execution.json'),
  })
  console.log(JSON.stringify({ runId: report.runId, budget: report.budget, checkpoint: report.checkpoint }))
  if (report.checkpoint.completedTasks !== report.checkpoint.totalTasks) process.exitCode = 1
}

main().catch((error) => {
  console.error('[eval-round24.4.2] 失败：', error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
