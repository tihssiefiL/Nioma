/**
 * Agent 核心能力离线评测 CLI。
 *
 * 用法：
 *   bun run scripts/agent-eval.ts --mode offline --suite first-batch
 *   bun run scripts/agent-eval.ts --mode offline --case A1,A2 --repeat 2
 *   bun run scripts/agent-eval.ts --mode offline --suite first-batch --output <dir>
 *   bun run scripts/agent-eval.ts --mode real --case A1 --repeat 1
 *
 * 说明：
 * - offline：脚本化 mock 模型驱动真实 Electron 应用 + 真实 Agent 运行时 + 真实工具；
 *   不调用真实模型，token 指标记无样本（null）。
 * - real：使用真实渠道凭据（~/.nioma-dev 或 ~/.nioma）；缺少凭据时明确输出 not-run，
 *   绝不伪造真实模型结果。
 * - 每条（用例 × 重复）生成一条 CaseResult；计划内未运行用例（C2/D1/D2）以 not-run 记录。
 */

import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { CaseResult, ExecutionMode } from './lib/agent-eval/types'
import { EVAL_CASES, PLANNED_CASES, FIRST_BATCH_SUITE, selectCases } from './lib/agent-eval/cases'
import { plannedNotRunResult, runEvalCase } from './lib/agent-eval/runner'
import {
  buildFailureFiles,
  buildMarkdownReport,
  buildReportJson,
  buildToolDiagnosticsMarkdown,
  summarizeForConsole,
  type ReportMeta,
} from './lib/agent-eval/reporter'
import {
  collectEvalVersionInfo,
  computeBuildDigest,
} from './lib/agent-eval/version-info'

interface CliOptions {
  mode: ExecutionMode
  caseIds?: string[]
  suite?: string
  repeat: number
  model?: string
  output?: string
  help: boolean
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { mode: 'offline', repeat: 1, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index] ?? ''
    if (!raw.startsWith('--')) continue
    const [flag, inlineValue] = raw.slice(2).split('=')
    const nextValue = (): string | undefined => {
      if (inlineValue !== undefined) return inlineValue
      const next = argv[index + 1]
      if (next !== undefined && !next.startsWith('--')) {
        index += 1
        return next
      }
      return undefined
    }
    switch (flag) {
      case 'mode': {
        const value = nextValue()
        if (value !== 'offline' && value !== 'real') throw new Error(`--mode 只支持 offline|real，收到：${value}`)
        options.mode = value
        break
      }
      case 'case': {
        const value = nextValue() ?? ''
        options.caseIds = value.split(',').map((item) => item.trim()).filter(Boolean)
        break
      }
      case 'suite': {
        const value = nextValue()
        if (value) options.suite = value
        break
      }
      case 'repeat': {
        const value = Number(nextValue())
        if (!Number.isInteger(value) || value < 1 || value > 20) {
          throw new Error(`--repeat 需为 1..20 的整数，收到：${nextValue()}`)
        }
        options.repeat = value
        break
      }
      case 'model': {
        const value = nextValue()
        if (value) options.model = value
        break
      }
      case 'output': {
        const value = nextValue()
        if (value) options.output = value
        break
      }
      case 'help':
      case 'h':
        options.help = true
        break
      default:
        throw new Error(`未知参数：--${flag}`)
    }
  }
  return options
}

function gitCommit(): string {
  try {
    const out = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    return out || 'unknown'
  } catch {
    return 'unknown'
  }
}

function runtimeLabel(): string {
  const bun = (process.versions as { bun?: string }).bun
  return bun ? `bun ${bun}` : process.version
}

function newRunId(mode: ExecutionMode, now: Date): string {
  const stamp = now.toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `eval-${mode}-${stamp}-${Math.random().toString(36).slice(2, 6)}`
}

function usage(): string {
  return [
    'Agent 核心能力离线评测',
    '',
    '参数：',
    '  --mode offline|real     执行模式（默认 offline）',
    '  --suite <name>          套件（默认 first-batch）',
    '  --case A1,A2            只运行指定用例（逗号分隔，可包含 C2/D1/D2 查看未运行说明）',
    '  --repeat N              每个用例重复次数（1..20，默认 1）',
    '  --model <id>            offline：覆盖 mock 渠道模型名；real：在真实渠道中选用该模型',
    '  --output <dir>          写入结果文件：<mode>-result.json、<mode>-report.md、failures/',
    '  --help                  显示帮助',
    '',
    `可用用例：${[...EVAL_CASES.map((item) => item.id), ...PLANNED_CASES.map((item) => item.id)].join('、')}`,
    '（C2/D1/D2 为登记用例，本批显式 not-run，不计入通过数）',
  ].join('\n')
}

async function main(): Promise<void> {
  let options: CliOptions
  try {
    options = parseArgs(process.argv.slice(2))
  } catch (error) {
    console.error(`[agent-eval] ${error instanceof Error ? error.message : String(error)}`)
    console.error(usage())
    process.exitCode = 2
    return
  }
  if (options.help) {
    console.log(usage())
    return
  }

  const suite = options.suite ?? (options.caseIds ? 'custom' : FIRST_BATCH_SUITE)
  const selection = selectCases(
    options.caseIds ? { caseIds: options.caseIds } : { suite: options.suite ?? FIRST_BATCH_SUITE },
  )
  if (selection.cases.length === 0 && selection.planned.length === 0) {
    console.error(`[agent-eval] 没有匹配的用例：suite=${suite}`)
    process.exitCode = 2
    return
  }

  const repoRoot = resolve(import.meta.dir, '..')
  // 构建产物明显过期 / 缺失时停止生成正式基线（评测实际运行的是 out/ 里的构建产物）。
  const buildCheck = computeBuildDigest(repoRoot)
  if (!buildCheck.present || buildCheck.stale) {
    console.error('[agent-eval] 构建产物缺失或已过期，停止生成正式评测结果：')
    for (const reason of buildCheck.staleReasons) console.error(`  - ${reason}`)
    console.error('  请先执行 `bun run build`，再重新运行评测。')
    process.exitCode = 1
    return
  }

  const startedAt = Date.now()
  const startedAtIso = new Date(startedAt).toISOString()
  const now = new Date(startedAt)
  const runId = newRunId(options.mode, now)
  const commit = gitCommit()
  // 版本快照在运行开始时采集：HEAD / 分支 / 工作树状态 / 评测源码摘要 / 构建产物摘要。
  const versionBase = collectEvalVersionInfo({
    repoRoot,
    startedAt: startedAtIso,
    finishedAt: startedAtIso,
    caseVersions: Object.fromEntries(selection.cases.map((item) => [item.id, item.version])),
    params: {},
  })
  console.log(
    `[agent-eval] 版本：HEAD ${versionBase.git.head}${versionBase.git.dirty ? '（工作树有未提交修改）' : ''}，评测源码摘要 ${versionBase.evalSourceDigest.slice(0, 12)}，构建产物摘要 ${versionBase.buildDigest?.slice(0, 12) ?? '缺失'}`,
  )

  const results: CaseResult[] = []
  for (let repeatIndex = 0; repeatIndex < options.repeat; repeatIndex += 1) {
    for (const def of selection.cases) {
      console.log(
        `[agent-eval] 运行 ${def.id}（${def.title}）${options.repeat > 1 ? ` #${repeatIndex + 1}` : ''}…`,
      )
      const result = await runEvalCase(def, {
        mode: options.mode,
        runId,
        gitCommit: commit,
        repeatIndex,
        modelOverride: options.model ?? null,
        timestamp: new Date().toISOString(),
      })
      results.push(result)
      console.log(
        `[agent-eval] ${def.id}${repeatIndex > 0 ? `#${repeatIndex + 1}` : ''} → 断言 ${result.assertionStatus} / 终态 ${result.runtimeStatus}${
          result.failureCategory ? ` / 分类 ${result.failureCategory}` : ''
        }`,
      )
    }
  }

  // 登记但未运行的后续用例：显式 not-run（只记录一次，不算通过）。
  for (const planned of selection.planned) {
    if (!EVAL_CASES.some((item) => item.id === planned.id)) {
      results.push(
        plannedNotRunResult(planned, {
          mode: options.mode,
          runId,
          gitCommit: commit,
          repeatIndex: 0,
          timestamp: new Date().toISOString(),
          errorCode: 'PLANNED_NOT_RUN',
        }),
      )
    }
  }

  const meta: ReportMeta = {
    runId,
    generatedAt: new Date().toISOString(),
    gitCommit: commit,
    executionMode: options.mode,
    model: options.model ?? null,
    provider: null,
    suite,
    repeat: options.repeat,
    caseIds: results.map((item) => item.caseId).filter((id, i, arr) => arr.indexOf(id) === i),
    wallMs: Date.now() - startedAt,
    node: runtimeLabel(),
    platform: `${process.platform} ${process.arch}`,
  }
  // 实际模型 / 渠道来自结果（不同用例在 real 模式下可能不同；取首个已记录的）。
  const firstRecorded = results.find((item) => item.model !== null)
  meta.model = firstRecorded?.model ?? options.model ?? null
  meta.provider = firstRecorded?.provider ?? null
  meta.version = {
    ...versionBase,
    finishedAt: new Date().toISOString(),
    params: {
      suite,
      repeat: options.repeat,
      caseIds: selection.cases.map((item) => item.id),
      mode: options.mode,
      model: meta.model,
      provider: meta.provider,
      output: options.output ?? null,
    },
  }

  console.log('')
  console.log(summarizeForConsole(results, meta))

  if (options.output) {
    const outDir = resolve(options.output)
    mkdirSync(outDir, { recursive: true })
    const resultFile = join(outDir, `${options.mode}-result.json`)
    const reportFile = join(outDir, `${options.mode}-report.md`)
    writeFileSync(resultFile, `${JSON.stringify(buildReportJson(results, meta), null, 2)}\n`)
    writeFileSync(reportFile, `${buildMarkdownReport(results, meta)}\n`)
    writeFileSync(
      join(outDir, 'tool-diagnostics.md'),
      `${buildToolDiagnosticsMarkdown(results, meta)}\n`,
    )
    const failuresDir = join(outDir, 'failures')
    rmSync(failuresDir, { recursive: true, force: true })
    mkdirSync(failuresDir, { recursive: true })
    for (const file of buildFailureFiles(results, meta)) {
      writeFileSync(join(failuresDir, file.relativePath), `${file.content}\n`)
    }
    console.log(`[agent-eval] 已写入：${resultFile}`)
    console.log(`[agent-eval] 已写入：${reportFile}`)
    console.log(`[agent-eval] 失败摘要目录：${failuresDir}`)
  }

  const executed = results.filter((item) => item.assertionStatus !== 'not-run')
  const failed = executed.filter((item) => item.assertionStatus === 'fail')
  const environmentErrors = executed.filter((item) => item.failureCategory === 'ENVIRONMENT_ERROR')
  process.exitCode = failed.length > 0 || environmentErrors.length > 0 ? 1 : 0
}

main().catch((error) => {
  console.error('[agent-eval] 运行失败：', error)
  process.exitCode = 1
})
