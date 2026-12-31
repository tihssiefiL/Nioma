/**
 * Round 22.2 第三阶段永久回归（L1–L18）：评测运行时统一、Electron 启动可靠性与
 * 隔离环境安全清理。全部故障注入只使用合成数据与本机服务，不访问真实付费渠道，
 * 不读取/打印真实凭据内容。
 */
import { beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { prepareHarness } from '../../e2e-harness'
import { ResourceScope, runWithScope, type CleanupReport } from '../resource-lifecycle'
import { classifyExecutionError } from './diagnostics'
import {
  collectEvalRuntimeDiagnostics,
  collectRuntimeCandidates,
  describeProxyEnv,
  ensureLocalhostNoProxy,
  evaluateRuntimeCompatibility,
  findCompatibleBunCandidate,
} from './runtime-env'
import { EvalRunRegistry, recoverStaleResiduals } from './residual-registry'
import { BudgetController } from './budget'
import { DEFAULT_PRICING } from './preflight'
import { getTask } from './catalog'
import { executeTask, type TaskExecutionResult } from './runner'
import { createRecordingProxy } from '../recording-proxy'
import { buildEvaluationReport } from './report'
import type { MockStep } from '../types'
import {
  createSyntheticCredentialSource,
  runOfflineLaunchCheckOnce,
  runOfflineLaunchCheckSeries,
} from './offline-launch-check'

const repoRoot = resolve('.')
const outMain = join(repoRoot, 'apps', 'desktop', 'out', 'main', 'index.js')

beforeAll(() => {
  process.env.NIOMA_E2E_NO_SANDBOX = '1'
  if (!existsSync(outMain)) {
    const bun = process.env.NIOMA_EVAL_BUN_BINARY ?? process.env.NIOMA_BUN_BINARY ?? 'bun'
    execFileSync(bun, ['run', 'build'], { cwd: repoRoot, stdio: 'ignore', timeout: 180_000 })
  }
})

function uniquePrefix(label: string): string {
  return `${label}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function tempOutDir(label: string): string {
  return mkdtempSync(join(tmpdir(), `nioma-${label}-out-`))
}

function makeBudget(limits: { maxRequests?: number; maxTasks?: number } = {}): BudgetController {
  return new BudgetController(
    {
      maxTasks: limits.maxTasks ?? 1,
      maxConcurrency: 1,
      maxRetries: 0,
      strictCostCap: false,
      pricing: DEFAULT_PRICING,
      ...(limits.maxRequests ? { maxRequests: limits.maxRequests } : {}),
    },
    Date.now,
  )
}

async function runA1(
  options: Omit<Parameters<typeof executeTask>[1], 'mode' | 'pricing' | 'budget'> & {
    mode?: Parameters<typeof executeTask>[1]['mode']
    maxRequests?: number
  },
): Promise<TaskExecutionResult> {
  const task = getTask('A1')
  const budget = makeBudget({ maxRequests: options.maxRequests ?? 6 })
  const slot = budget.acquireTaskSlot('A1')
  if (!slot.allowed) throw new Error(slot.reason ?? '无法获取预算槽位')
  try {
    const { maxRequests: _maxRequests, ...rest } = options
    return await executeTask(task, {
      mode: options.mode ?? 'offline',
      pricing: DEFAULT_PRICING,
      budget,
      ...rest,
    })
  } finally {
    budget.releaseTaskSlot('A1')
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolveFn!: (value: T) => void
  const promise = new Promise<T>((resolvePromise) => {
    resolveFn = resolvePromise
  })
  return { promise, resolve: resolveFn }
}

function withUsage(step: MockStep, index: number): MockStep {
  if (step.type === 'error' || step.type === 'stream_abort') return step
  return {
    ...step,
    usage: {
      prompt_tokens: 300 + index * 50,
      completion_tokens: 30 + index * 10,
      total_tokens: 330 + index * 60,
    },
  }
}

function cleanupOk(result: TaskExecutionResult): asserts result is TaskExecutionResult {
  expect(result.metadata.lifecycle?.cleanup.ok).toBe(true)
  expect(result.metadata.lifecycle?.residualResources).toEqual([])
}

describe('L1 运行时版本及路径诊断', () => {
  it('拒绝 Bun 1.2.9 / Node 14 / Node 26 作为 CLI 运行时，接受 Bun 1.4.5', () => {
    const badBun = evaluateRuntimeCompatibility('bun', '1.2.9')
    expect(badBun.compatible).toBe(false)
    expect(badBun.reason).toContain('1.4.5')
    expect(evaluateRuntimeCompatibility('bun', '1.4.5').compatible).toBe(true)
    expect(evaluateRuntimeCompatibility('bun', '1.4.4').compatible).toBe(false)
    expect(evaluateRuntimeCompatibility('node', '14.21.2').compatible).toBe(false)
    expect(evaluateRuntimeCompatibility('node', '26.15.1').compatible).toBe(false)
    expect(describeProxyEnv({ HTTP_PROXY: 'http://127.0.0.1:8888' })).toMatchObject({
      httpProxySet: true,
      localhostBypassConfigured: false,
    })
    const env: Record<string, string | undefined> = { HTTP_PROXY: 'http://proxy.invalid:8080' }
    const first = ensureLocalhostNoProxy(env)
    expect(first.changed).toBe(true)
    expect(env.NO_PROXY).toContain('127.0.0.1')
    expect(env.NO_PROXY).toContain('localhost')
    expect(describeProxyEnv(env).localhostBypassConfigured).toBe(true)
    const second = ensureLocalhostNoProxy(env)
    expect(second.changed).toBe(false)
  })

  it('按 PATH 顺序发现候选运行时并跳过不兼容版本，诊断包含可执行路径/版本', () => {
    const versionByPath: Record<string, string> = {
      '/fake/bin1/bun': '1.2.9',
      '/fake/bin2/bun': '1.4.5',
      '/fake/bin3/bun': '1.3.14',
    }
    const deps = {
      env: { PATH: '/fake/bin1:/fake/bin2:/fake/bin3' },
      platform: 'linux' as const,
      home: '/fake/home',
      current: { name: 'bun' as const, version: '1.2.9', execPath: '/fake/bin1/bun' },
      exists: (path: string) => path in versionByPath,
      isExecutable: (path: string) => path in versionByPath,
      probeVersion: (path: string) => versionByPath[path] ?? null,
    }
    const candidates = collectRuntimeCandidates(deps)
    expect(candidates.map((item) => item.path)).toEqual([
      '/fake/bin1/bun',
      '/fake/bin2/bun',
      '/fake/bin3/bun',
    ])
    expect(candidates.map((item) => item.compatible)).toEqual([false, true, false])
    expect(findCompatibleBunCandidate(deps)?.path).toBe('/fake/bin2/bun')

    const diagnostics = collectEvalRuntimeDiagnostics({
      env: { PATH: '/fake/bin1:/fake/bin2', HTTP_PROXY: 'http://127.0.0.1:9' },
      versions: { bun: '1.4.5', node: '26.15.1' },
      execPath: '/fake/bin2/bun',
      candidates,
      home: '/fake/home',
      platform: 'linux',
    })
    expect(diagnostics.runtime.name).toBe('bun')
    expect(diagnostics.runtime.version).toBe('1.4.5')
    expect(diagnostics.runtime.execPath).toBe('/fake/bin2/bun')
    expect(diagnostics.runtime.compatible).toBe(true)
    expect(diagnostics.path.entries).toEqual(['/fake/bin1', '/fake/bin2'])
    expect(diagnostics.electron.version).not.toBeNull()
    expect(diagnostics.playwright.version).not.toBeNull()
    expect(diagnostics.runtime.requirement.minVersion).toBe('1.4.5')
    expect(diagnostics.electron.launchEntry).toBe('apps/desktop/out/main/index.js')
  })

  it('残留恢复仅清理专属 manifest 登记且进程已退出的路径，不动其他目录', () => {
    const root = uniquePrefix('l1-registry')
    const tmpRoot = mkdtempSync(join(tmpdir(), 'nioma-l1-tmp-'))
    const registry = new EvalRunRegistry({ runId: 'l1', rootDir: join(tmpRoot, 'ownership'), tmpRoot })
    const owned = join(tmpRoot, 'nioma-l1-owned')
    const other = join(tmpRoot, 'other-task-data')
    mkdirSync(owned)
    mkdirSync(other)
    registry.track(owned, { kind: 'test', containsCredentials: true })
    const recovered = recoverStaleResiduals({
      rootDir: join(tmpRoot, 'ownership'),
      tmpRoot,
      isProcessAlive: () => false,
    })
    expect(recovered.ok).toBe(true)
    expect(recovered.recovered).toEqual([owned])
    expect(existsSync(owned)).toBe(false)
    expect(existsSync(other)).toBe(true)
    expect(root).toBeTruthy()
    rmSync(tmpRoot, { recursive: true, force: true })
  })
})

describe('L2–L6 Electron 启动与凭据注入清理', () => {
  it('L2 Electron 正常启动并清理隔离目录', async () => {
    const harness = prepareHarness({ prefix: uniquePrefix('l2'), noCredentials: true })
    try {
      const launched = await harness.launch()
      expect(launched.app.process()?.pid).toBeGreaterThan(0)
      await launched.app.close()
    } finally {
      const report = harness.cleanup()
      expect(report.ok).toBe(true)
      expect(report.steps.some((step) => step.kind === 'isolated-home' && step.ok)).toBe(true)
    }
    expect(existsSync(harness.home)).toBe(false)
    expect(existsSync(harness.project)).toBe(false)
  }, 120_000)

  it('L3 inspector 握手失败：归类正确、清理完整且不计入模型完成率', async () => {
    const inspectorMessage =
      '<ws unexpected response> ws://127.0.0.1:56187/aa527adb-4450-46eb-974d-de3e4a7de157 400 Bad Request\n' +
      'WebSockets request was expected\n' +
      'Process failed to launch!'
    const result = await runA1({
      skipCommands: true,
      electronLauncher: async () => {
        throw new Error(inspectorMessage)
      },
    })
    expect(result.metadata.failure?.stage).toBe('inspector-handshake')
    expect(result.metadata.failure?.category).toBe('inspector-handshake')
    expect(result.metadata.failure?.modelRequestStarted).toBe(false)
    expect(result.metadata.failure?.upstreamRequests).toBe(0)
    cleanupOk(result)
    expect(existsSync(result.metadata.home)).toBe(false)
    expect(existsSync(result.metadata.projectDir)).toBe(false)
    expect(result.evidence.modelRequestStarted).toBe(false)
    expect(result.evaluation?.startupFailure).toBe(true)
    const report = buildEvaluationReport({
      mode: 'real-provider',
      dataSource: 'real-model',
      evaluations: result.evaluation ? [result.evaluation] : [],
      extras: { plannedTasks: 1 },
    })
    expect(report.summary.startupFailureTasks).toBe(1)
    expect(report.summary.executed).toBe(0)
    expect(report.realModelMetrics.status).toBe('NOT RUN')
    expect(report.summary.fullSuccessRate).toBeNull()
  }, 120_000)

  it('L4 Electron 启动中途失败：分类为 electron-launch 且隔离目录被清理', async () => {
    const harness = prepareHarness({
      prefix: uniquePrefix('l4'),
      noCredentials: true,
      // 直接模拟启动失败：Playwright 实际启动缺失的 Electron 二进制时会在内部
      // 遗留未处理的 waitForLine 拒绝，Windows 上会被 Vitest 记为 Unhandled error。
      electronLauncher: async () => {
        throw new Error('Process failed to launch!')
      },
    })
    let launchError: unknown
    try {
      await harness.launch()
    } catch (error) {
      launchError = error
    }
    expect(launchError).toBeDefined()
    const classification = classifyExecutionError(launchError, 'electron-launch')
    expect(classification.stage).toBe('electron-launch')
    expect(classification.category).toBe('electron-launch')
    const report = harness.cleanup()
    expect(report.ok).toBe(true)
    expect(existsSync(harness.home)).toBe(false)
    expect(existsSync(harness.project)).toBe(false)
  }, 120_000)

  it('L5 隔离 home 初始化部分失败：已创建目录全部回滚清理', () => {
    let failure: unknown
    try {
      prepareHarness({
        prefix: uniquePrefix('l5'),
        noCredentials: true,
        projectFiles: { a: 'file-content', 'a/b': 'nested' },
      })
    } catch (error) {
      failure = error
    }
    expect(failure).toBeDefined()
    const record = failure as { message?: string; ownedPaths?: string[]; cleanupReport?: CleanupReport }
    expect(record.ownedPaths?.length ?? 0).toBeGreaterThanOrEqual(2)
    for (const path of record.ownedPaths ?? []) expect(existsSync(path)).toBe(false)
    expect(record.cleanupReport?.ok).toBe(true)
  })

  it('L6 复制合成凭据后启动失败：凭据无残留、无明文泄漏、失败报告完整', async () => {
    const marker = `SYNTHETIC_L6_SECRET_${Math.random().toString(36).slice(2)}`
    const source = createSyntheticCredentialSource({ prefix: uniquePrefix('l6-src'), secretValue: marker })
    expect(statSync(source.home).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o700)
    expect(statSync(source.paths.masterKey).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    const harness = prepareHarness({
      prefix: uniquePrefix('l6'),
      noCredentials: false,
      deferCredentials: true,
      credentialsSourceHome: source.home,
      syntheticCredentials: true,
      projectFiles: { 'README.md': 'synthetic project\n' },
      electronLauncher: async () => {
        throw new Error('Process failed to launch!')
      },
    })
    try {
      expect(harness.credentialsInstalled()).toBe(false)
      expect(existsSync(join(harness.home, 'channels.json'))).toBe(false)
      let launchError: unknown
      try {
        await harness.launch()
      } catch (error) {
        launchError = error
      }
      expect(launchError).toBeInstanceOf(Error)
      expect((launchError as Error).message).toContain('Process failed to launch!')
      expect(harness.credentialsInstalled()).toBe(true)
      expect(existsSync(join(harness.home, 'channels.json'))).toBe(true)
      expect(statSync(join(harness.home, 'channels.json')).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
      expect(statSync(join(harness.home, 'secrets.json')).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    } finally {
      const report = harness.cleanup()
      expect(report.ok).toBe(true)
    }
    expect(existsSync(harness.home)).toBe(false)
    source.cleanup()
    expect(existsSync(source.home)).toBe(false)

    const outDir = tempOutDir('l6')
    const result = await runOfflineLaunchCheckOnce({
      outDir,
      secretValue: marker,
      electronLauncher: async () => {
        throw new Error('Process failed to launch!')
      },
    })
    try {
      expect(result.ok).toBe(false)
      expect(result.failureDiagnosis?.failureStage).toBe('electron-launch')
      expect(result.failureDiagnosis?.modelRequestStarted).toBe(false)
      expect(result.failureDiagnosis?.attribution.countsAsModelTaskFailure).toBe(false)
      expect(result.failureDiagnosis?.attribution.countsAsModelCompletionRate).toBe(false)
      expect(result.failureDiagnosis?.runtime.runtime.requirement.minVersion).toBe('1.4.5')
      expect(result.failureDiagnosis?.runtime.electron.version).not.toBeNull()
      expect(result.failureDiagnosis?.cleanup.ok).toBe(true)
      expect(result.cleanup?.ok).toBe(true)
      expect(result.residualResources).toEqual([])
      expect(result.syntheticCredentialSourceCleaned).toBe(true)
      const diagnosis = readFileSync(join(outDir, 'failure-diagnosis.json'), 'utf8')
      const reportMd = existsSync(join(outDir, 'failure-diagnosis.md'))
        ? readFileSync(join(outDir, 'failure-diagnosis.md'), 'utf8')
        : ''
      expect(diagnosis).not.toContain(marker)
      expect(reportMd).not.toContain(marker)
      const parsed = JSON.parse(diagnosis) as { cleanup: { residualResources: string[] }; attribution: { countsAsModelCompletionRate: boolean } }
      expect(parsed.cleanup.residualResources).toEqual([])
      expect(parsed.attribution.countsAsModelCompletionRate).toBe(false)
      expect(readdirSync(tmpdir()).filter((name) => name.startsWith('nioma-offline-launch-check-cred-source-'))).toEqual([])
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
    expect(marker.length).toBeGreaterThan(10)
  }, 120_000)
})

describe('L7–L11 流中断、取消、超时、验收器异常与报告写入失败', () => {
  it('L7 模型流式响应中断：任务不误判完成且资源全部清理', async () => {
    const result = await runA1({
      skipEvaluation: true,
      terminalTimeoutMs: 15_000,
      maxRequests: 3,
      responderFactory: () => () => ({
        type: 'stream_abort',
        partialText: '半截输出',
        message: 'mock stream interrupted',
      }),
    })
    expect(result.evidence.runtimeStatus).not.toBe('completed')
    expect(result.metadata.requestCount).toBeLessThanOrEqual(1)
    cleanupOk(result)
    expect(existsSync(result.metadata.home)).toBe(false)
    expect(existsSync(result.metadata.projectDir)).toBe(false)
  }, 120_000)

  it('L8 用户取消任务：终态 cancelled、清理完整', async () => {
    const gate = deferred<MockStep>()
    const result = await runA1({
      skipEvaluation: true,
      skipPrompts: true,
      terminalTimeoutMs: 30_000,
      maxRequests: 6,
      responderFactory: () => async (ctx) => {
        if (ctx.index === 0) {
          return withUsage(
            {
              type: 'tool_calls',
              calls: [{ name: 'read', arguments: { path: 'src/discount.ts' } }],
            },
            0,
          )
        }
        return gate.promise
      },
      onReady: async ({ page, mock, harness }) => {
        const input = page.locator('.composer-input textarea')
        await input.fill(getTask('A1').prompt)
        await input.press('Enter')
        await mock!.waitForRequests(2, 20_000)
        await page.evaluate(() =>
          (
            window as unknown as {
              nioma: { agent: { stop(sessionId?: string): Promise<void> } }
            }
          ).nioma.agent.stop('default'),
        )
        const eventsFile = join(harness.home, 'sessions', 'default', 'events.jsonl')
        const deadline = Date.now() + 20_000
        while (Date.now() < deadline) {
          if (existsSync(eventsFile) && readFileSync(eventsFile, 'utf8').includes('"type":"turn/end"')) break
          await new Promise((resolvePromise) => setTimeout(resolvePromise, 100))
        }
        gate.resolve(withUsage({ type: 'text', text: '被中止后的占位回复' }, 2))
        if (!existsSync(eventsFile) || !readFileSync(eventsFile, 'utf8').includes('"type":"turn/end"')) {
          throw new Error('用户中止后未观察到持久化 turn/end')
        }
      },
    })
    expect(result.metadata.finalState).toBe('stopped')
    expect(result.evidence.runtimeStatus).toBe('cancelled')
    cleanupOk(result)
    expect(existsSync(result.metadata.home)).toBe(false)
    expect(existsSync(result.metadata.projectDir)).toBe(false)
  }, 120_000)

  it('L9 任务超时：超时终态、挂起请求被释放、目录清理完整', async () => {
    const result = await runA1({
      skipEvaluation: true,
      // Windows CI 启动 Electron + utilityProcess 较慢，超时前需留出运行时策略诊断写入时间。
      terminalTimeoutMs: process.platform === 'win32' ? 8_000 : 1_200,
      maxRequests: 2,
      responderFactory: () => async () => new Promise<MockStep>(() => undefined),
    })
    expect(result.evidence.runtimeStatus).toBe('timeout')
    expect(result.metadata.failure?.stage).toBe('task-timeout')
    cleanupOk(result)
    expect(existsSync(result.metadata.home)).toBe(false)
    expect(existsSync(result.metadata.projectDir)).toBe(false)
  }, 120_000)

  it('L10 验收器抛出异常：记录为 evaluator 失败并清理全部资源', async () => {
    const result = await runA1({
      evaluateImpl: async () => {
        throw new Error('验收器内部异常（合成故障注入）')
      },
    })
    expect(result.metadata.failure?.stage).toBe('evaluation')
    expect(result.metadata.failure?.category).toBe('evaluator')
    expect(result.evaluation?.status).toBe('not-run')
    cleanupOk(result)
    expect(result.metadata.notes.some((note) => note.includes('验收器内部异常'))).toBe(true)
    expect(existsSync(result.metadata.home)).toBe(false)
    expect(existsSync(result.metadata.projectDir)).toBe(false)
  }, 120_000)

  it('L11 报告写入失败：任务清理已完成，结构化失败报告记录 report-write', async () => {
    const outDir = tempOutDir('l11')
    try {
      const result = await runOfflineLaunchCheckOnce({
        outDir,
        reportWriters: {
          writeFile: (path, content) => {
            if (path.endsWith('evaluation-report.json')) {
              throw new Error('模拟磁盘写入失败')
            }
            writeFileSync(path, content, 'utf8')
          },
        },
      })
      expect(result.ok).toBe(false)
      expect(result.failureDiagnosis?.failureStage).toBe('report-write')
      expect(result.failureDiagnosis?.errorCategory).toBe('report-write')
      expect(result.cleanup?.ok).toBe(true)
      expect(result.residualResources).toEqual([])
      expect(existsSync(join(outDir, 'evaluation-report.json'))).toBe(false)
      expect(existsSync(join(outDir, 'failure-diagnosis.json'))).toBe(true)
      expect(result.syntheticCredentialSourceCleaned).toBe(true)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 120_000)
})

describe('L12–L16 端口释放、残留、幂等与错误保留', () => {
  it('L12 录制代理端口释放：stop 后可重新绑定且重复 stop 安全', async () => {
    const proxy = createRecordingProxy('http://127.0.0.1:9/v1')
    const port = Number(new URL(proxy.baseUrl).port)
    expect(port).toBeGreaterThan(0)
    proxy.stop()
    proxy.stop()
    let lastError: unknown
    for (let attempt = 0; attempt < 10; attempt += 1) {
      try {
        await new Promise<void>((resolvePromise, rejectPromise) => {
          const server = createServer()
          server.once('error', rejectPromise)
          server.listen(port, '127.0.0.1', () => {
            server.close(() => resolvePromise())
          })
        })
        lastError = undefined
        break
      } catch (error) {
        lastError = error
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 50))
      }
    }
    expect(lastError).toBeUndefined()
  })

  it('L13 临时目录无残留（真实 Electron 任务）', async () => {
    const result = await runA1({ skipCommands: true })
    expect(result.evidence.runtimeStatus).toBe('completed')
    cleanupOk(result)
    expect(result.metadata.lifecycle?.cleanup.steps.some((step) => step.id === 'electron.close' && step.ok)).toBe(true)
    expect(result.metadata.home.length).toBeGreaterThan(0)
    expect(existsSync(result.metadata.home)).toBe(false)
    expect(existsSync(result.metadata.projectDir)).toBe(false)
  }, 120_000)

  it('L14 合成凭据无残留：源目录权限、删除与报告脱敏', async () => {
    const marker = `SYNTHETIC_L14_SECRET_${Math.random().toString(36).slice(2)}`
    const prefix = uniquePrefix('l14-src')
    const source = createSyntheticCredentialSource({ prefix, secretValue: marker })
    expect(statSync(source.home).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o700)
    expect(statSync(source.paths.channels).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    expect(statSync(source.paths.secrets).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    expect(statSync(source.paths.masterKey).mode & 0o777).toBe(process.platform === 'win32' ? 0o666 : 0o600)
    source.cleanup()
    expect(existsSync(source.home)).toBe(false)
    const leftovers = readdirSync(tmpdir()).filter((name) => name.startsWith(`nioma-${prefix}`))
    expect(leftovers).toEqual([])

    const outDir = tempOutDir('l14')
    try {
      const result = await runOfflineLaunchCheckOnce({ outDir, secretValue: marker })
      expect(result.ok).toBe(true)
      expect(result.syntheticCredentialSourceCleaned).toBe(true)
      expect(result.residualResources).toEqual([])
      for (const name of readdirSync(outDir)) {
        const file = join(outDir, name)
        if (statSync(file).isFile()) {
          expect(readFileSync(file, 'utf8')).not.toContain(marker)
        }
      }
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 120_000)

  it('L15 重复清理幂等：scope 与 harness 多次 cleanup 安全且回调只执行一次', async () => {
    let calls = 0
    const scope = new ResourceScope('l15', { autoRegister: false })
    scope.register('one', 'test', () => {
      calls += 1
    })
    const first = await scope.dispose()
    const second = await scope.dispose()
    expect(first.ok).toBe(true)
    expect(second).toEqual(first)
    expect(calls).toBe(1)

    const harness = prepareHarness({ prefix: uniquePrefix('l15'), noCredentials: true })
    const report1 = harness.cleanup()
    const report2 = harness.cleanup()
    expect(report1.ok).toBe(true)
    expect(report2).toEqual(report1)
    expect(existsSync(harness.home)).toBe(false)
    expect(existsSync(harness.project)).toBe(false)
  }, 120_000)

  it('L16 清理失败不掩盖原始异常且不阻断其他清理步骤', async () => {
    const original = new Error('ORIGINAL_FAILURE_MUST_SURVIVE')
    let secondCleanupRan = false
    const scope = new ResourceScope('l16', { autoRegister: false })
    scope.register('failing', 'test', () => {
      throw new Error('CLEANUP_STEP_FAILED')
    })
    scope.register('other', 'test', () => {
      secondCleanupRan = true
    })
    const outcome = await runWithScope(scope, async () => {
      throw original
    })
    expect(outcome.error).toBe(original)
    expect(outcome.cleanup.ok).toBe(false)
    expect(outcome.cleanup.failures.join('；')).toContain('CLEANUP_STEP_FAILED')
    expect(secondCleanupRan).toBe(true)
    expect(outcome.cleanup.steps).toHaveLength(2)
  })
})

describe('L17–L18 连续离线闭环与用户配置隔离', () => {
  it('L17 连续 3 次完整 A1 离线启动验证全部成功', async () => {
    const outDir = tempOutDir('l17')
    try {
      const series = await runOfflineLaunchCheckSeries({
        outDir,
        runs: 3,
        logger: () => undefined,
      })
      expect(series.runs).toHaveLength(3)
      expect(series.ok).toBe(true)
      for (const [index, run] of series.runs.entries()) {
        expect(run.ok, `第 ${index + 1} 次离线闭环失败：${run.checks.filter((item) => !item.passed).map((item) => `${item.id}:${item.detail}`).join('；')}`).toBe(true)
        expect(run.evaluation?.status).toBe('completed')
        expect(run.cleanup?.ok).toBe(true)
        expect(run.residualResources).toEqual([])
        expect(run.syntheticCredentialSourceCleaned).toBe(true)
        expect(existsSync(join(run.outDir, 'evaluation-report.json'))).toBe(true)
        expect(existsSync(join(run.outDir, 'offline-launch-check.json'))).toBe(true)
      }
      expect(existsSync(join(outDir, 'offline-launch-check-summary.json'))).toBe(true)
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
  }, 240_000)

  it('L18 原始用户配置完全不变（仅比对元数据，不读取真实凭据内容）', async () => {
    const files = [
      'channels.json',
      'projects.json',
      'pi/settings.json',
      'secret-keys.json',
      'secrets.state.json',
      'secrets.v2.json',
      'secrets.json',
      'master.key',
    ]
    const snapshot = (): Record<string, string> => {
      const out: Record<string, string> = {}
      for (const home of [join(homedir(), '.nioma'), join(homedir(), '.nioma-dev')]) {
        for (const relative of files) {
          const path = join(home, relative)
          try {
            const stat = statSync(path)
            out[`${home}/${relative}`] = `${stat.size}:${Math.trunc(stat.mtimeMs)}:${stat.ino}`
          } catch {
            out[`${home}/${relative}`] = 'absent'
          }
        }
      }
      return out
    }
    const before = snapshot()
    const authBefore = process.env.NIOMA_EVAL_REAL_AUTHORIZED
    const outDir = tempOutDir('l18')
    try {
      const result = await runOfflineLaunchCheckOnce({ outDir, skipReportWrite: true })
      expect(result.ok).toBe(true)
      expect(result.residualResources).toEqual([])
    } finally {
      rmSync(outDir, { recursive: true, force: true })
    }
    expect(snapshot()).toEqual(before)
    expect(process.env.NIOMA_EVAL_REAL_AUTHORIZED).toBe(authBefore)
  }, 120_000)
})
