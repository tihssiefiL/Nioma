/**
 * Round 22.2 永久回归（C1–C15）：任务预算预检、统一渠道/模型解析、代理一致性与计费依据。
 *
 * 全部测试使用隔离测试夹具（临时 home / 本机 Mock Provider / 本机录制代理），
 * 不访问任何真实付费渠道、不读取或打印真实凭据。
 */
import { afterAll, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildFirstBatchPlan,
  buildPreflight,
  buildRealBudgetLimits,
  buildReportTargetExtras,
  parseRound22Options,
} from './preflight'
import { resolveEvalEndpointBaseUrl } from './target'
import { OFFICIAL_PRICING_PROFILES } from './pricing'
import { getTask, FIRST_BATCH_TASK_IDS } from './catalog'
import { evaluateTask } from './evaluator'
import { buildEvaluationReport, renderMarkdownReport } from './report'
import { BudgetController } from './budget'
import { createBudgetGate } from './budget-gate'
import { createRecordingProxy } from '../recording-proxy'
import { serveLocalHttp } from '../local-http-server'
import { applyProxyChannel, bindEvalSessions, readChannels } from '../fixtures'

const okEnv: Record<string, string | undefined> = {}
const tempDirs: string[] = []

afterAll(() => {
  for (const dir of tempDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
})

function track(dir: string): string {
  tempDirs.push(dir)
  return dir
}

const OPENCODE_CHANNEL = {
  id: 'ch-opencode',
  provider: 'opencode-go',
  label: 'OpenCode Go',
  baseUrl: 'https://opencode.ai/inference/go',
  models: ['deepseek-v4.1-flash'],
  createdAt: 1,
  updatedAt: 1,
}

const DEEPSEEK_CHANNEL = {
  id: 'ch-deepseek',
  provider: 'deepseek',
  label: 'DeepSeek',
  baseUrl: 'https://api.deepseek.com/v1',
  models: ['deepseek-flash'],
  createdAt: 1,
  updatedAt: 1,
}

const MULTI_MODEL_CHANNEL = {
  ...OPENCODE_CHANNEL,
  id: 'ch-multi',
  label: 'OpenCode Go（多模型）',
  models: ['glm-5.3-flash', 'deepseek-v4.1-flash'],
}

function makeFixtureHome(
  channels: Array<Record<string, unknown>>,
  options: { session?: boolean; extraFiles?: Record<string, string> } = {},
): string {
  const home = track(mkdtempSync(join(tmpdir(), 'nioma-r22c-home-')))
  writeFileSync(join(home, 'channels.json'), JSON.stringify(channels, null, 2))
  if (options.session) {
    writeFileSync(
      join(home, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [{ id: 'p1', name: 'fixture', root: home, createdAt: 1, updatedAt: 1 }],
        sessions: [
          {
            id: 'default',
            projectId: 'p1',
            mode: 'agent',
            title: '默认会话',
            channelId: '',
            modelId: '',
            status: 'idle',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
      }),
    )
    writeFileSync(
      join(home, 'ui.json'),
      JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: 'p1', sessionId: 'default' } }),
    )
  }
  for (const [name, content] of Object.entries(options.extraFiles ?? {})) {
    writeFileSync(join(home, name), content)
  }
  return home
}

function runPreflight(argv: string[], home: string, env: Record<string, string | undefined> = okEnv) {
  const options = parseRound22Options(argv, env)
  const preflight = buildPreflight(options, { homes: [home] })
  return { options, preflight }
}

function checkOf(preflight: ReturnType<typeof buildPreflight>, id: string) {
  const check = preflight.checks.find((item) => item.id === id)
  expect(check, `缺少预检项 ${id}`).toBeTruthy()
  return check!
}

const CHEAP_PRICING = { inputPerMillionCny: 4, outputPerMillionCny: 16 }

function countingUpstream(handler?: (req: Request) => Response | Promise<Response>) {
  let hits = 0
  const paths: string[] = []
  const server = serveLocalHttp({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      hits += 1
      paths.push(new URL(req.url).pathname)
      if (handler) return await handler(req)
      return new Response(
        'data: {"id":"c","choices":[{"delta":{"content":"ok"}}],"usage":{"prompt_tokens":20,"completion_tokens":4,"total_tokens":24}}\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } },
      )
    },
  })
  return {
    origin: server.url.origin,
    hits: () => hits,
    paths: () => paths,
    stop: () => server.stop(true),
  }
}

async function postJson(url: string, body: unknown): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text().catch((error) => `READ_ERROR:${error instanceof Error ? error.message : String(error)}`)
  return { status: res.status, text }
}

function chatBody(model: string, maxTokens = 64): Record<string, unknown> {
  return {
    model,
    messages: [{ role: 'user', content: 'hello' }],
    max_tokens: maxTokens,
  }
}

describe('Round 22.2 C1–C6：任务选择与预算预检', () => {
  it('C1 单任务 A1 预算独立计算（1 元预检通过，不再按首批 10 项计算）', () => {
    const home = makeFixtureHome([OPENCODE_CHANNEL])
    const { options, preflight } = runPreflight(
      [
        '--mode',
        'dry-run',
        '--tasks',
        'A1',
        '--confirm-budget',
        '1',
        '--max-concurrency',
        '1',
        '--repeats',
        '1',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
    )
    expect(options.errors).toEqual([])
    expect(preflight.plan.taskIds).toEqual(['A1'])
    expect(preflight.plan.taskSource).toBe('explicit-tasks')
    expect(preflight.plan.tasks).toHaveLength(1)
    // 第十二阶段：A1 离线候选预算 64000 输入 / 8000 输出 / 72000 总量，统一费用上界最坏 ¥0.64
    expect(preflight.plan.totalWorstCaseCostCny).toBeCloseTo(0.64, 6)
    expect(preflight.plan.totalEstimatedRequests).toBe(4)
    expect(preflight.plan.totalEstimatedInputTokens).toBe(18000)
    expect(preflight.plan.totalEstimatedOutputTokens).toBe(3000)
    expect(preflight.plan.totalMaxInputTokens).toBe(64000)
    expect(preflight.plan.totalMaxOutputTokens).toBe(8000)
    expect(preflight.plan.tasks[0]?.maxInputTokens).toBe(64000)
    expect(preflight.plan.tasks[0]?.maxOutputTokens).toBe(8000)
    expect(preflight.plan.tasks[0]?.strictCostCapCny).toBeCloseTo(0.64, 6)
    expect(preflight.plan.strictTotalCostCapCny).toBe(1)
    expect(preflight.plan.maxTotalRequests).toBe(5)
    expect(preflight.plan.strictTotalCostCapCny).toBeGreaterThanOrEqual(preflight.plan.totalWorstCaseCostCny)
    expect(checkOf(preflight, 'plan-structure').passed).toBe(true)
    expect(checkOf(preflight, 'budget-cap').passed).toBe(true)
    expect(checkOf(preflight, 'budget-cap').detail).toContain('A1')
    expect(preflight.ok).toBe(true)
  })

  it('C2 任意任务子集预算计算（仅计算指定任务）', () => {
    const home = makeFixtureHome([OPENCODE_CHANNEL])
    const { preflight } = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'A1,B1', '--confirm-budget', '2', '--price-input', '4', '--price-output', '16'],
      home,
    )
    expect(preflight.plan.taskIds).toEqual(['A1', 'B1'])
    expect(preflight.plan.tasks.map((item) => item.taskId)).toEqual(['A1', 'B1'])
    expect(preflight.plan.totalEstimatedRequests).toBe(9)
    expect(preflight.plan.totalEstimatedInputTokens).toBe(48000)
    expect(preflight.plan.totalEstimatedOutputTokens).toBe(8000)
    expect(preflight.plan.totalWorstCaseCostCny).toBeCloseTo(1.376, 6)
    expect(preflight.ok).toBe(true)

    const subset = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'C2,D1,E1', '--confirm-budget', '1', '--price-input', '4', '--price-output', '16'],
      home,
    )
    expect(subset.preflight.plan.taskIds).toEqual(['C2', 'D1', 'E1'])
    const expectedWorst = subset.preflight.plan.tasks.reduce((sum, item) => sum + item.worstCaseCostCny, 0)
    expect(subset.preflight.plan.totalWorstCaseCostCny).toBeCloseTo(expectedWorst, 6)
    expect(subset.preflight.plan.tasks.some((item) => item.taskId === 'A1')).toBe(false)
  })

  it('C3 完整首批 10 项计划保持正确（8.016 最坏 / 68 最大请求 / 5 元不足、9 元通过）', () => {
    const home = makeFixtureHome([OPENCODE_CHANNEL])
    const { preflight } = runPreflight(
      ['--mode', 'dry-run', '--first-batch', '--confirm-budget', '5', '--price-input', '4', '--price-output', '16'],
      home,
    )
    expect(preflight.plan.taskIds).toEqual([...FIRST_BATCH_TASK_IDS])
    expect(preflight.plan.tasks).toHaveLength(10)
    expect(preflight.plan.taskSource).toBe('first-batch')
    expect(preflight.plan.totalEstimatedRequests).toBe(56)
    expect(preflight.plan.maxTotalRequests).toBe(68)
    expect(preflight.plan.totalEstimatedInputTokens).toBe(329000)
    expect(preflight.plan.totalEstimatedOutputTokens).toBe(51000)
    expect(preflight.plan.totalEstimatedCostCny).toBeCloseTo(2.132, 6)
    expect(preflight.plan.totalWorstCaseCostCny).toBeCloseTo(8.016, 6)
    expect(preflight.plan.strictTotalCostCapCny).toBe(5)
    expect(preflight.plan.maxTotalDurationMs).toBe(2_640_000)
    // 统一费用上界（含全缓存写入 1h 保守倍率）下 5 元不足，预检必须拒绝
    expect(checkOf(preflight, 'budget-cap').passed).toBe(false)
    expect(preflight.ok).toBe(false)

    const funded = runPreflight(
      ['--mode', 'dry-run', '--first-batch', '--confirm-budget', '9', '--price-input', '4', '--price-output', '16'],
      home,
    )
    expect(funded.preflight.plan.totalWorstCaseCostCny).toBeCloseTo(8.016, 6)
    expect(funded.preflight.plan.strictTotalCostCapCny).toBe(9)
    expect(funded.preflight.ok).toBe(true)

    // 默认（未指定任务范围）与 --first-batch 一致
    const defaults = runPreflight(
      ['--mode', 'dry-run', '--confirm-budget', '5', '--price-input', '4', '--price-output', '16'],
      home,
    )
    expect(defaults.preflight.plan.taskIds).toEqual([...FIRST_BATCH_TASK_IDS])
    expect(defaults.preflight.plan.totalWorstCaseCostCny).toBeCloseTo(8.016, 6)
  })

  it('C4 repeats 计入请求/Token/费用/耗时上限且不重复乘算', () => {
    const home = makeFixtureHome([OPENCODE_CHANNEL])
    const { options, preflight } = runPreflight(
      [
        '--mode',
        'dry-run',
        '--tasks',
        'A1',
        '--repeats',
        '2',
        '--confirm-budget',
        '2',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
    )
    const plan = preflight.plan
    expect(plan.repeats).toBe(2)
    expect(plan.plannedRuns).toBe(2)
    expect(plan.taskIds).toEqual(['A1'])
    expect(plan.tasks).toHaveLength(1)
    expect(plan.totalEstimatedRequests).toBe(8)
    expect(plan.totalEstimatedInputTokens).toBe(36000)
    expect(plan.totalEstimatedOutputTokens).toBe(6000)
    expect(plan.totalWorstCaseCostCny).toBeCloseTo(1.28, 6)
    expect(plan.maxTotalRequests).toBe(10)
    expect(plan.totalMaxInputTokens).toBe(128000)
    expect(plan.totalMaxOutputTokens).toBe(16000)
    expect(plan.maxTotalDurationMs).toBe(480000)
    expect(preflight.ok).toBe(true)

    const limits = buildRealBudgetLimits(plan, options)
    // 总量只乘一次 repeats：128000 而不是 256000；耗时 480000 而不是 960000。
    expect(limits.maxTotalInputTokens).toBe(128000)
    expect(limits.maxTotalOutputTokens).toBe(16000)
    expect(limits.maxDurationMs).toBe(480000)
    expect(limits.maxRequests).toBe(plan.maxTotalRequests)
    expect(limits.maxTasks).toBe(2)
    expect(limits.maxTotalCostCny).toBe(2)
    expect(limits.maxCostPerTaskCnyByTask?.A1).toBeCloseTo(0.64, 6)
    expect(limits.maxTokensPerTaskByTask?.A1?.total).toBe(72000)
    expect(limits.maxTaskDurationMsByTask?.A1).toBe(240000)
    expect(limits.maxRetries).toBe(0)
    expect(limits.maxConcurrency).toBe(1)

    const planSingle = buildFirstBatchPlan({ tasks: [getTask('A1')], repeats: 1, pricing: { ...CHEAP_PRICING, cacheReadPerMillionCny: 1, cacheWritePerMillionCny: 4, reasoningPerMillionCny: 16 } })
    expect(plan.totalWorstCaseCostCny).toBeCloseTo(planSingle.totalWorstCaseCostCny * 2, 6)
  })

  it('C5 非法、重复、空任务与冲突参数处理', () => {
    const home = makeFixtureHome([OPENCODE_CHANNEL])
    const base = ['--mode', 'dry-run', '--price-input', '4', '--price-output', '16']

    const unknown = runPreflight([...base, '--tasks', 'Z9'], home)
    expect(unknown.preflight.plan.tasks).toHaveLength(0)
    expect(unknown.preflight.plan.taskIds).toEqual([])
    expect(unknown.options.errors.some((item) => item.includes('未知任务') || item.includes('非法任务 ID'))).toBe(true)
    expect(unknown.preflight.ok).toBe(false)
    expect(checkOf(unknown.preflight, 'plan-structure').passed).toBe(false)

    const duplicate = runPreflight([...base, '--tasks', 'A1,A1'], home)
    expect(duplicate.options.errors.some((item) => item.includes('重复任务'))).toBe(true)
    expect(duplicate.preflight.plan.tasks).toHaveLength(0)
    expect(duplicate.preflight.ok).toBe(false)

    const emptyValue = runPreflight([...base, '--tasks', ',,'], home)
    expect(emptyValue.options.errors.some((item) => item.includes('空任务') || item.includes('--tasks 不能为空'))).toBe(true)
    expect(emptyValue.preflight.plan.tasks).toHaveLength(0)

    const missingValue = runPreflight([...base, '--tasks'], home)
    expect(missingValue.options.errors.some((item) => item.includes('--tasks 不能为空'))).toBe(true)
    expect(missingValue.preflight.plan.tasks).toHaveLength(0)

    const conflict = runPreflight([...base, '--tasks', 'A1', '--first-batch'], home)
    expect(conflict.options.errors.some((item) => item.includes('冲突'))).toBe(true)
    expect(conflict.preflight.plan.tasks).toHaveLength(0)
    expect(conflict.preflight.ok).toBe(false)

    const literalEmpty = runPreflight([...base, '--tasks', ''], home)
    expect(literalEmpty.options.errors.some((item) => item.includes('--tasks 不能为空'))).toBe(true)
    expect(literalEmpty.preflight.plan.tasks).toHaveLength(0)
  })

  it('C6 单任务预算不足时拒绝执行并显示具体原因', () => {
    const home = makeFixtureHome([OPENCODE_CHANNEL])
    const { preflight } = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'A1', '--confirm-budget', '0.1', '--price-input', '4', '--price-output', '16'],
      home,
    )
    const check = checkOf(preflight, 'budget-cap')
    expect(check.passed).toBe(false)
    expect(check.detail).toContain('预算不足')
    expect(check.detail).toContain('0.64')
    expect(check.detail).toContain('0.1')
    expect(check.detail).toContain('差额')
    expect(preflight.ok).toBe(false)
    expect(preflight.plan.taskIds).toEqual(['A1'])
  })
})

describe('Round 22.2 C7–C10：统一渠道与模型解析', () => {
  it('C7 多渠道下目标渠道位于第二位（显式 --channel-id 生效，默认仍取首个渠道）', () => {
    const home = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL])
    const { preflight } = runPreflight(
      [
        '--mode',
        'dry-run',
        '--tasks',
        'A1',
        '--channel-id',
        'ch-opencode',
        '--confirm-budget',
        '1',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
    )
    expect(preflight.target?.channelId).toBe('ch-opencode')
    expect(preflight.target?.provider).toBe('opencode-go')
    expect(preflight.target?.modelId).toBe('deepseek-v4.1-flash')
    expect(preflight.target?.selectionReason).toBe('explicit-channel')
    expect(preflight.channel.selected?.id).toBe('ch-opencode')
    expect(preflight.channel.selectedModel).toBe('deepseek-v4.1-flash')
    expect(checkOf(preflight, 'channel-metadata').passed).toBe(true)
    expect(checkOf(preflight, 'pricing-provenance').passed).toBe(true)
    expect(preflight.ok).toBe(true)

    // 未指定 --channel-id：默认取首个渠道（与应用未绑定会话的默认渠道一致）
    const defaults = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'A1', '--confirm-budget', '1', '--price-input', '4', '--price-output', '16'],
      home,
    )
    expect(defaults.preflight.target?.channelId).toBe('ch-deepseek')
    expect(defaults.preflight.target?.selectionReason).toBe('default-first-channel')
  })

  it('C8 多模型下明确选择非首个模型', () => {
    const home = makeFixtureHome([MULTI_MODEL_CHANNEL])
    const { preflight } = runPreflight(
      [
        '--mode',
        'dry-run',
        '--tasks',
        'A1',
        '--model',
        'deepseek-v4.1-flash',
        '--confirm-budget',
        '1',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
    )
    expect(preflight.target?.channelId).toBe('ch-multi')
    expect(preflight.target?.modelId).toBe('deepseek-v4.1-flash')
    expect(preflight.target?.explicitModel).toBe(true)
    expect(checkOf(preflight, 'channel-metadata').passed).toBe(true)
    expect(preflight.ok).toBe(true)

    // 隔离 home 只保留目标渠道与目标模型（非首个模型也放到首位并唯一保留）
    const isolated = makeFixtureHome([MULTI_MODEL_CHANNEL], { session: true })
    const proxyUrl = 'http://127.0.0.1:43111/inference/go/openai/v1'
    applyProxyChannel(isolated, proxyUrl, { channelId: 'ch-multi', modelId: 'deepseek-v4.1-flash' })
    const channels = readChannels(isolated)
    expect(channels).toHaveLength(1)
    expect(channels[0]?.id).toBe('ch-multi')
    expect(channels[0]?.models).toEqual(['deepseek-v4.1-flash'])
    expect(channels[0]?.baseUrl).toBe(proxyUrl)
  })

  it('C9 不存在的渠道或模型拒绝执行且不回退', () => {
    const home = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL])
    const authEnv = { NIOMA_EVAL_REAL_AUTHORIZED: '1' }
    const badChannel = runPreflight(
      [
        '--mode',
        'real-provider',
        '--tasks',
        'A1',
        '--authorized',
        '--confirm-budget',
        '1',
        '--channel-id',
        'missing-channel',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
      authEnv,
    )
    expect(badChannel.preflight.target).toBeNull()
    expect(badChannel.preflight.channel.selected).toBeNull()
    expect(badChannel.preflight.realCallEnabled).toBe(false)
    expect(badChannel.preflight.ok).toBe(false)
    const channelCheck = checkOf(badChannel.preflight, 'channel-metadata')
    expect(channelCheck.passed).toBe(false)
    expect(channelCheck.detail).toContain('指定渠道不存在')
    expect(channelCheck.detail).toContain('禁止回退')

    const badModel = runPreflight(
      [
        '--mode',
        'real-provider',
        '--tasks',
        'A1',
        '--authorized',
        '--confirm-budget',
        '1',
        '--channel-id',
        'ch-opencode',
        '--model',
        'not-a-model',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
      authEnv,
    )
    expect(badModel.preflight.target).toBeNull()
    expect(badModel.preflight.realCallEnabled).toBe(false)
    const modelCheck = checkOf(badModel.preflight, 'channel-metadata')
    expect(modelCheck.detail).toContain('指定模型不存在')
    expect(modelCheck.detail).toContain('禁止静默回退')

    const emptyChannelId = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'A1', '--channel-id', ''],
      home,
    )
    expect(emptyChannelId.options.errors.some((item) => item.includes('--channel-id'))).toBe(true)
    expect(emptyChannelId.preflight.ok).toBe(false)
  })

  it('C10 预检渠道/模型与代理上游及隔离 home 配置一致', async () => {
    const home = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL])
    const { preflight } = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'A1', '--channel-id', 'ch-opencode', '--confirm-budget', '1'],
      home,
    )
    const target = preflight.target!
    expect(target.channelId).toBe('ch-opencode')
    const endpoint = resolveEvalEndpointBaseUrl(target)
    expect(endpoint.source).toBe('gateway-catalog')
    expect(endpoint.endpointBaseUrl).toBe('https://opencode.ai/inference/go/openai/v1')
    expect(checkOf(preflight, 'proxy-route').passed).toBe(true)

    // 用本机替身验证同一条端点路径经代理转发（不访问真实上游）
    const upstream = countingUpstream()
    try {
      const localEndpoint = `http://127.0.0.1:${new URL(upstream.origin).port}/inference/go/openai/v1`
      const budget = new BudgetController({ maxTotalInputTokens: 100000, pricing: { ...CHEAP_PRICING, cacheReadPerMillionCny: 1, cacheWritePerMillionCny: 4, reasoningPerMillionCny: 16 } }, () => 1000)
      const gate = createBudgetGate(budget, { taskId: 'A1', expectedModelId: target.modelId, maxOutputTokensPerRequest: 64 })
      const proxy = createRecordingProxy(localEndpoint, {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
        outputTokenCap: gate.outputTokenCap,
      })
      const isolated = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL], { session: true })
      applyProxyChannel(isolated, proxy.baseUrl, { channelId: target.channelId, modelId: target.modelId })
      const channels = readChannels(isolated)
      expect(channels).toHaveLength(1)
      expect(channels[0]?.id).toBe(target.channelId)
      expect(channels[0]?.baseUrl).toBe(proxy.baseUrl)
      expect(channels[0]?.models).toEqual([target.modelId])
      // 代理地址保留上游端点路径前缀；请求经代理转发后命中同一条端点路径
      expect(new URL(proxy.baseUrl).pathname).toBe('/inference/go/openai/v1')
      const res = await postJson(`${proxy.baseUrl}/chat/completions`, chatBody(target.modelId))
      expect(res.status).toBe(200)
      expect(upstream.hits()).toBe(1)
      expect(upstream.paths()).toEqual(['/inference/go/openai/v1/chat/completions'])
      expect(await proxy.waitForIdle(2000)).toBe(true)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })
})

describe('Round 22.2 C11–C13：代理模型校验与预算拒绝', () => {
  it('C11 请求模型与预检模型不一致时拦截，上游请求数为零', async () => {
    const upstream = countingUpstream()
    try {
      const budget = new BudgetController(
        { maxTotalInputTokens: 100000, pricing: { ...CHEAP_PRICING, cacheReadPerMillionCny: 1, cacheWritePerMillionCny: 4, reasoningPerMillionCny: 16 } },
        () => 1000,
      )
      const gate = createBudgetGate(budget, { taskId: 'A1', expectedModelId: 'deepseek-v4.1-flash', maxOutputTokensPerRequest: 64 })
      const proxy = createRecordingProxy(`${upstream.origin}/v1`, {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
        outputTokenCap: gate.outputTokenCap,
      })
      const mismatched = await postJson(`${proxy.baseUrl}/chat/completions`, chatBody('other-model'))
      expect(mismatched.status).toBe(429)
      expect(mismatched.text).toContain('模型与预检不一致')
      expect(upstream.hits()).toBe(0)
      expect(proxy.requests).toHaveLength(0)
      expect(gate.stats().requestCount).toBe(0)
      expect(gate.stats().blockedCount).toBe(1)
      expect(gate.stats().modelMismatchCount).toBe(1)
      expect(gate.stats().lastBlockReason).toContain('other-model')
      expect(gate.stats().lastBlockReason).toContain('deepseek-v4.1-flash')
      expect(budget.snapshot().requestsStarted).toBe(0)
      expect(budget.snapshot().usage.inputTokens).toBe(0)

      // 模型一致时正常放行
      const okRes = await postJson(`${proxy.baseUrl}/chat/completions`, chatBody('deepseek-v4.1-flash'))
      expect(okRes.status).toBe(200)
      expect(upstream.hits()).toBe(1)
      expect(proxy.requests).toHaveLength(1)
      expect(gate.stats().requestCount).toBe(1)
      expect(await proxy.waitForIdle(2000)).toBe(true)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('C12 预算拒绝后上游请求数为零', async () => {
    const upstream = countingUpstream()
    try {
      const budget = new BudgetController(
        {
          maxTotalCostCny: 0.000001,
          pricing: { ...CHEAP_PRICING, cacheReadPerMillionCny: 1, cacheWritePerMillionCny: 4, reasoningPerMillionCny: 16 },
        },
        () => 1000,
      )
      const gate = createBudgetGate(budget, { taskId: 'A1', expectedModelId: 'deepseek-v4.1-flash', maxOutputTokensPerRequest: 64 })
      const proxy = createRecordingProxy(`${upstream.origin}/v1`, {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
        outputTokenCap: gate.outputTokenCap,
      })
      const res = await postJson(`${proxy.baseUrl}/chat/completions`, chatBody('deepseek-v4.1-flash', 32))
      expect(res.status).toBe(429)
      expect(res.text).toContain('BUDGET_STOP')
      expect(res.text).toMatch(/总费用|预算/)
      expect(upstream.hits()).toBe(0)
      expect(proxy.requests).toHaveLength(0)
      expect(gate.stats().requestCount).toBe(0)
      expect(gate.stats().blockedCount).toBe(1)
      expect(budget.snapshot().requestsStarted).toBe(0)
      expect(budget.snapshot().usage.effectiveCostCny).toBe(0)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })

  it('C13 主 Agent 与子 Agent 均经过同一代理与目标模型', async () => {
    const upstream = countingUpstream()
    try {
      const sourceHome = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL], { session: true })
      const { preflight } = runPreflight(
        ['--mode', 'dry-run', '--tasks', 'A1', '--channel-id', 'ch-opencode', '--confirm-budget', '1'],
        sourceHome,
      )
      const target = preflight.target!
      const isolated = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL], { session: true })
      const budget = new BudgetController(
        { maxTotalInputTokens: 100000, pricing: { ...CHEAP_PRICING, cacheReadPerMillionCny: 1, cacheWritePerMillionCny: 4, reasoningPerMillionCny: 16 } },
        () => 1000,
      )
      const gate = createBudgetGate(budget, { taskId: 'A1', expectedModelId: target.modelId, maxOutputTokensPerRequest: 64 })
      const proxy = createRecordingProxy(`${upstream.origin}/inference/go/openai/v1`, {
        beforeRequest: (info) => gate.beforeRequest(info),
        onRequestComplete: (info) => gate.onRequestComplete(info),
        outputTokenCap: gate.outputTokenCap,
      })
      applyProxyChannel(isolated, proxy.baseUrl, { channelId: target.channelId, modelId: target.modelId })
      const bound = bindEvalSessions(isolated, { channelId: target.channelId, modelId: target.modelId })
      expect(bound).toBe(1)

      // 会话显式绑定目标渠道与模型（子 Agent 继承父会话的 channelId/modelId）
      const projects = JSON.parse(readFileSync(join(isolated, 'projects.json'), 'utf8')) as {
        sessions: Array<{ id: string; channelId: string; modelId: string }>
      }
      const parent = projects.sessions.find((item) => item.id === 'default')!
      expect(parent.channelId).toBe(target.channelId)
      expect(parent.modelId).toBe(target.modelId)
      // 父会话绑定的渠道在隔离 home 中唯一存在且指向代理
      const channels = readChannels(isolated)
      expect(channels).toHaveLength(1)
      const childChannel = channels.find((item) => item.id === parent.channelId)!
      expect(childChannel.baseUrl).toBe(proxy.baseUrl)
      expect(childChannel.models).toEqual([target.modelId])

      // 主 Agent 与子 Agent 的请求都只能走这个代理地址与这个模型
      const mainRes = await postJson(`${proxy.baseUrl}/chat/completions`, chatBody(target.modelId))
      const childRes = await postJson(`${proxy.baseUrl}/chat/completions`, chatBody(target.modelId))
      expect(mainRes.status).toBe(200)
      expect(childRes.status).toBe(200)
      expect(await proxy.waitForIdle(2000)).toBe(true)
      expect(upstream.hits()).toBe(2)
      expect(upstream.paths()).toEqual([
        '/inference/go/openai/v1/chat/completions',
        '/inference/go/openai/v1/chat/completions',
      ])
      expect(proxy.requests).toHaveLength(2)
      expect(proxy.requests.map((item) => item.body?.model)).toEqual([target.modelId, target.modelId])
      expect(gate.stats().requestCount).toBe(2)
      expect(budget.snapshot().requestsStarted).toBe(2)
      proxy.stop()
    } finally {
      upstream.stop()
    }
  })
})

describe('Round 22.2 C14–C15：报告一致性与用户配置隔离', () => {
  it('C14 报告中的任务、渠道、模型与预检/执行一致', async () => {
    const home = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL])
    const { preflight } = runPreflight(
      [
        '--mode',
        'dry-run',
        '--tasks',
        'A1,B1',
        '--channel-id',
        'ch-opencode',
        '--confirm-budget',
        '1',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
    )
    const target = preflight.target!
    const evaluations = await Promise.all(
      ['A1', 'B1'].map((id) => {
        const task = getTask(id)
        return evaluateTask(task, {
          workspaceDir: '',
          initialFiles: task.initialFiles,
          mode: 'dry-run',
          skipCommands: true,
          evidence: {
            taskId: id,
            mode: 'dry-run',
            runtimeStatus: 'not-run',
            finalText: '',
            toolCalls: [],
            requestBodies: [],
            usage: [],
            childDeliveries: [],
          },
        })
      }),
    )
    const report = buildEvaluationReport({
      mode: 'dry-run',
      dataSource: 'none',
      evaluations,
      extras: {
        plannedTasks: preflight.plan.plannedRuns,
        ...buildReportTargetExtras(preflight),
        notes: ['dry-run'],
      },
    })
    expect(report.taskSelection?.taskIds).toEqual(['A1', 'B1'])
    expect(report.taskSelection?.source).toBe('explicit-tasks')
    expect(report.taskSelection?.plannedTasks).toBe(2)
    expect(report.taskResults.map((item) => item.taskId)).toEqual(['A1', 'B1'])
    expect(report.target?.channelId).toBe(target.channelId)
    expect(report.target?.provider).toBe(target.provider)
    expect(report.target?.modelId).toBe(target.modelId)
    expect(report.pricingProvenance?.status).toBe('verified-official')
    expect(report.pricingProvenance?.appliesTo).toEqual({
      channelId: target.channelId,
      provider: target.provider,
      modelId: target.modelId,
    })
    const md = renderMarkdownReport(report)
    expect(md).toContain('A1,B1')
    expect(md).toContain(`channelId=${target.channelId}`)
    expect(md).toContain(`modelId=${target.modelId}`)
    expect(md).toContain('verified-official')
  })

  it('C15 原始用户配置（channels.json / 凭据文件）保持不变且不导出凭据', () => {
    const secretValue = 'sk-fixture-secret-do-not-leak-9f8e7d'
    const sourceHome = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL], {
      session: true,
      extraFiles: {
        'secrets.v2.json': JSON.stringify({ entries: { 'ch-opencode': `v2.${secretValue}` } }),
        'master.key': 'fixture-master-key-do-not-leak',
      },
    })
    const filesBefore = new Map(
      ['channels.json', 'projects.json', 'secrets.v2.json', 'master.key'].map((name) => [
        name,
        readFileSync(join(sourceHome, name), 'utf8'),
      ]),
    )

    const { options, preflight } = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'A1', '--channel-id', 'ch-opencode', '--confirm-budget', '1'],
      sourceHome,
    )
    const serialized = JSON.stringify({ options, preflight, plan: preflight.plan })
    expect(serialized).not.toContain(secretValue)
    expect(serialized).not.toContain('fixture-master-key-do-not-leak')

    // 只在另一个隔离 home 上改写渠道与会话，源 home 原文件逐字节不变
    const isolated = makeFixtureHome([DEEPSEEK_CHANNEL, OPENCODE_CHANNEL], { session: true })
    applyProxyChannel(isolated, 'http://127.0.0.1:49999/inference/go/openai/v1', {
      channelId: preflight.target!.channelId,
      modelId: preflight.target!.modelId,
    })
    bindEvalSessions(isolated, {
      channelId: preflight.target!.channelId,
      modelId: preflight.target!.modelId,
    })
    for (const [name, before] of filesBefore) {
      expect(readFileSync(join(sourceHome, name), 'utf8')).toBe(before)
    }
    const sourceChannels = readChannels(sourceHome)
    expect(sourceChannels).toHaveLength(2)
    expect(sourceChannels[0]?.id).toBe('ch-deepseek')
    expect(sourceChannels[1]?.baseUrl).toBe('https://opencode.ai/inference/go')
  })
})

describe('Round 22.2 计费依据与费用上界', () => {
  it('opencode-go/deepseek-v4.1-flash 官方价格已核实并记录来源与日期', () => {
    const profile = OFFICIAL_PRICING_PROFILES['opencode-go/deepseek-v4.1-flash']
    expect(profile).toBeTruthy()
    expect(profile!.inputPerMillionUsd).toBe(0.15)
    expect(profile!.outputPerMillionUsd).toBe(0.6)
    expect(profile!.cacheReadPerMillionUsd).toBe(0.003)
    expect(profile!.peakMultiplier).toBe(2)
    expect(profile!.sources.map((item) => item.url)).toEqual(
      expect.arrayContaining(['https://opencode.ai/docs/console/go/', 'https://opencode.ai/inference/go/v1/models']),
    )
    expect(profile!.sources.every((item) => item.fetchedAt === '2026-12-29')).toBe(true)

    const home = makeFixtureHome([OPENCODE_CHANNEL])
    const { preflight } = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'A1', '--confirm-budget', '1', '--price-input', '4', '--price-output', '16'],
      home,
    )
    const provenance = preflight.pricingProvenance
    expect(provenance.status).toBe('verified-official')
    expect(provenance.officialStatus).toBe('VERIFIED')
    expect(provenance.appliesTo).toEqual({
      channelId: 'ch-opencode',
      provider: 'opencode-go',
      modelId: 'deepseek-v4.1-flash',
    })
    expect(provenance.official?.derivedCnyCeiling.input).toBeCloseTo(2.19, 4)
    expect(provenance.official?.derivedCnyCeiling.output).toBeCloseTo(8.76, 4)
    expect(checkOf(preflight, 'pricing-provenance').passed).toBe(true)
    expect(provenance.notes.join('\n')).toContain('官方价格已核实')
    expect(provenance.notes.join('\n')).toContain('订阅')
  })

  it('未核实渠道模型标记 UNKNOWN 并拒绝真实执行；--confirm-pricing 才允许用户显式确认', () => {
    const home = makeFixtureHome([DEEPSEEK_CHANNEL])
    const authEnv = { NIOMA_EVAL_REAL_AUTHORIZED: '1' }
    const unverified = runPreflight(
      [
        '--mode',
        'real-provider',
        '--tasks',
        'A1',
        '--authorized',
        '--confirm-budget',
        '1',
        '--channel-id',
        'ch-deepseek',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
      authEnv,
    )
    expect(unverified.options.authorized).toBe(true)
    expect(unverified.options.errors).toEqual([])
    expect(unverified.preflight.pricingProvenance.status).toBe('unverified')
    expect(unverified.preflight.pricingProvenance.officialStatus).toBe('UNKNOWN')
    const pricingCheck = checkOf(unverified.preflight, 'pricing-provenance')
    expect(pricingCheck.passed).toBe(false)
    expect(pricingCheck.detail).toContain('UNKNOWN')
    expect(pricingCheck.detail).toContain('无法建立可靠费用上界')
    expect(unverified.preflight.realCallEnabled).toBe(false)
    expect(unverified.preflight.ok).toBe(false)

    const confirmed = runPreflight(
      [
        '--mode',
        'real-provider',
        '--tasks',
        'A1',
        '--authorized',
        '--confirm-budget',
        '1',
        '--channel-id',
        'ch-deepseek',
        '--price-input',
        '4',
        '--price-output',
        '16',
        '--confirm-pricing',
      ],
      home,
      authEnv,
    )
    expect(confirmed.preflight.pricingProvenance.status).toBe('user-confirmed')
    expect(confirmed.preflight.pricingProvenance.officialStatus).toBe('UNKNOWN')
    expect(checkOf(confirmed.preflight, 'pricing-provenance').passed).toBe(true)
    expect(confirmed.preflight.pricingProvenance.notes.join('\n')).toContain('非官方')
  })

  it('人民币单价低于官方价格上界时拒绝（不允许靠更低假设价格通过预检）', () => {
    const home = makeFixtureHome([OPENCODE_CHANNEL])
    const { preflight } = runPreflight(
      ['--mode', 'dry-run', '--tasks', 'A1', '--confirm-budget', '1', '--price-input', '1', '--price-output', '16'],
      home,
    )
    const check = checkOf(preflight, 'pricing-provenance')
    expect(check.passed).toBe(false)
    expect(check.detail).toContain('低于官方价格上界')
    expect(preflight.pricingProvenance.status).toBe('unverified')
    expect(preflight.ok).toBe(false)
  })

  it('价格配置随选中渠道与模型匹配（切换目标后适用范围同步变化）', () => {
    const home = makeFixtureHome([DEEPSEEK_CHANNEL, MULTI_MODEL_CHANNEL])
    const chosen = runPreflight(
      [
        '--mode',
        'dry-run',
        '--tasks',
        'A1',
        '--channel-id',
        'ch-multi',
        '--model',
        'deepseek-v4.1-flash',
        '--confirm-budget',
        '1',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
    )
    expect(chosen.preflight.pricingProvenance.status).toBe('verified-official')
    expect(chosen.preflight.pricingProvenance.appliesTo?.channelId).toBe('ch-multi')
    expect(chosen.preflight.pricingProvenance.official?.modelId).toBe('deepseek-v4.1-flash')

    const other = runPreflight(
      [
        '--mode',
        'dry-run',
        '--tasks',
        'A1',
        '--channel-id',
        'ch-deepseek',
        '--confirm-budget',
        '1',
        '--price-input',
        '4',
        '--price-output',
        '16',
      ],
      home,
    )
    expect(other.preflight.pricingProvenance.status).toBe('unverified')
    expect(other.preflight.pricingProvenance.official).toBeNull()
    expect(other.preflight.pricingProvenance.appliesTo?.channelId).toBe('ch-deepseek')
  })
})
