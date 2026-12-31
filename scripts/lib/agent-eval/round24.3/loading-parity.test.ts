import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildProgressiveCatalog,
  syntheticMcpSpecs,
  TOOL_SEARCH_META_NAME,
} from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { ROUND_2421_SCENARIOS } from '../round24.2.1/scenarios'
import { evaluateOfflineModes2421 } from '../round24.2.1/offline-eval'
import { serveLocalHttp, type LocalHttpServerHandle } from '../local-http-server'
import { ToolLoadingSession } from '../tool-loading-session'
import { runRealEval } from './runner'
import type { RealEvalConfig } from './config'
import { resolveRunStatePaths } from './checkpoint'

const servers: LocalHttpServerHandle[] = []
const tmpDirs: string[] = []
afterEach(() => {
  while (servers.length > 0) servers.pop()!.stop(true)
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-r243-parity-'))
  tmpDirs.push(dir)
  return dir
}

function realConfig(overrides: Partial<RealEvalConfig> = {}): RealEvalConfig {
  const dir = tempDir()
  const runId = overrides.runId ?? `parity-${Math.random().toString(36).slice(2, 10)}`
  const stateDir = overrides.stateDir ?? dir
  const paths = resolveRunStatePaths(stateDir, runId)
  return {
    dryRun: false,
    authorized: true,
    modes: ['A'],
    provider: 'openai-compatible',
    model: 'mock-model',
    scenarios: ['simple_qa'],
    maxRequests: 30,
    maxInputTokens: 5_000_000,
    maxOutputTokens: 500_000,
    maxTotalTokens: 5_500_000,
    maxCost: null,
    price: null,
    strictBudget: true,
    maxRetries: 0,
    retryBaseDelayMs: 0,
    timeoutMs: 2000,
    failStop: true,
    resume: false,
    stateDir,
    checkpointPath: paths.checkpointPath,
    reportPath: paths.reportPath,
    workspaceRoot: null,
    runId,
    repeat: 1,
    costGuarantee: 'none',
    ...overrides,
  }
}

function trajectoryResponse(turn: Record<string, unknown>, requestIndex: number): Response {
  const kind = turn.kind
  const usage = { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 }
  if (kind === 'text') {
    return new Response(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: String(turn.content ?? '') },
            finish_reason: 'stop',
          },
        ],
        usage,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  const calls = Array.isArray(turn.calls) ? (turn.calls as Array<Record<string, unknown>>) : []
  return new Response(
    JSON.stringify({
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: null,
            tool_calls: calls.map((call, index) => ({
              id: `real_${requestIndex}_${index}`,
              type: 'function',
              function: {
                name: String(call.name ?? ''),
                arguments: JSON.stringify(call.arguments ?? {}),
              },
            })),
          },
          finish_reason: 'tool_calls',
        },
      ],
      usage,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}

describe('Round 24.2.2 统一工具加载/回退状态机', () => {
  it('发现失败/无匹配/重复搜索/超限/无进展回退到已授权完整集合，且不绕过权限/禁用/离线/Chat 边界', async () => {
    const entries = [...buildProgressiveCatalog({ extraTools: syntheticMcpSpecs(2) })]
    const restricted = new ToolLoadingSession({
      entries,
      mode: 'D',
      category: 'browser',
      categoryConfidence: 0.9,
      disabledTools: ['page_screenshot'],
      mcpOnline: { server1: false },
      permissionCheck: (name) =>
        name === 'memory_delete' ? { allowed: false } : { allowed: true },
      discoveryFailure: true,
      maxDiscoveryCalls: 10,
    })
    const before = restricted.getActiveToolNames()
    expect(before).toContain('page_open')
    expect(restricted.isActive(TOOL_SEARCH_META_NAME)).toBe(true)
    expect(before).not.toContain('memory_add')
    const failed = await restricted.execute(TOOL_SEARCH_META_NAME, { query: '记住偏好' })
    expect(failed.ok).toBe(false)
    expect(restricted.isFullFallbackActive()).toBe(true)
    expect(restricted.isActive('memory_add')).toBe(true)
    expect(restricted.isActive('memory_delete')).toBe(false)
    expect(restricted.isActive('page_screenshot')).toBe(false)
    expect(restricted.isActive('mcp__server1__tool_0')).toBe(false)
    expect(restricted.isActive(TOOL_SEARCH_META_NAME)).toBe(false)
    expect(restricted.getStats().fallbackReasons).toContain('discovery_failed')

    const noMatch = new ToolLoadingSession({
      entries,
      mode: 'D',
      category: 'unknown',
      categoryConfidence: 0,
      maxDiscoveryCalls: 10,
    })
    const noResult = await noMatch.execute(TOOL_SEARCH_META_NAME, {
      query: '帮我订一张去上海的机票',
    })
    expect(noResult.ok).toBe(false)
    expect(noMatch.getStats().fallbackReasons).toContain('discovery_no_result')

    const duplicate = new ToolLoadingSession({
      entries,
      mode: 'D',
      category: 'unknown',
      categoryConfidence: 0,
      maxDiscoveryCalls: 10,
    })
    expect((await duplicate.execute(TOOL_SEARCH_META_NAME, { query: 'browser' })).ok).toBe(true)
    const dup = await duplicate.execute(TOOL_SEARCH_META_NAME, { query: 'browser' })
    expect(dup.ok).toBe(false)
    expect(duplicate.getStats().fallbackReasons).toContain('duplicate_search')
    expect(duplicate.getStats().loopGuardBlocks).toBeGreaterThanOrEqual(1)

    const maxSearch = new ToolLoadingSession({
      entries,
      mode: 'D',
      category: 'unknown',
      categoryConfidence: 0,
      maxDiscoveryCalls: 2,
    })
    expect((await maxSearch.execute(TOOL_SEARCH_META_NAME, { query: 'read' })).ok).toBe(true)
    expect((await maxSearch.execute(TOOL_SEARCH_META_NAME, { query: 'browser' })).ok).toBe(true)
    const exhausted = await maxSearch.execute(TOOL_SEARCH_META_NAME, { query: 'memory' })
    expect(exhausted.ok).toBe(false)
    if (!exhausted.ok) expect(exhausted.error).toBe('discovery_budget_exhausted')
    expect(maxSearch.getStats().searchAttempts).toBe(3)

    const chat = new ToolLoadingSession({
      entries: buildProgressiveCatalog({ mode: 'chat', scope: 'project' }),
      mode: 'D',
      category: 'browser',
      categoryConfidence: 0.99,
    })
    expect(chat.getActiveTools()).toHaveLength(0)
    chat.fallbackToFull('any_reason')
    expect(chat.getActiveTools()).toHaveLength(0)
    expect((await chat.execute('read', { path: 'a' })).ok).toBe(false)
  })

  it('最大请求次数、未声明工具回退、重复调用保护与动态工具声明', async () => {
    const entries = buildProgressiveCatalog({ extraTools: [] })
    const session = new ToolLoadingSession({
      entries,
      mode: 'C',
      category: 'coding',
      maxDiscoveryCalls: 10,
      maxRequestsPerTask: 8,
    })
    // C 模式下 todo_toggle 未预加载：未声明调用失败并触发 category_tool_missing 回退。
    expect(session.isActive('todo_toggle')).toBe(false)
    const undeclared = await session.execute('todo_toggle', { id: 't-1' })
    expect(undeclared.ok).toBe(false)
    if (!undeclared.ok) expect(undeclared.error).toBe('tool_not_declared')
    expect(session.getStats().fallbackReasons).toContain('category_tool_missing')
    expect(session.isActive('todo_toggle')).toBe(true)
    session.registerHandler('todo_toggle', () => ({ ok: true }))
    // 未声明失败 + 回退后重试成功 = 连续 2 次同名同参数调用；第 3 次被重复调用保护阻断。
    expect((await session.execute('todo_toggle', { id: 't-1' })).ok).toBe(true)
    const blocked = await session.execute('todo_toggle', { id: 't-1' })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.error).toBe('repeated_call_blocked')
    expect(session.getStats().repeatedCallBlocks).toBe(1)
    expect((await session.execute('todo_toggle', { id: 't-2' })).ok).toBe(true)

    // 每次 beginRequest 重新读取活跃工具声明；最大请求次数生效。
    const first = session.beginRequest()
    expect(first.allowed).toBe(true)
    expect(first.activeToolNames).toContain('todo_toggle')
    for (let i = 1; i < 8; i += 1) expect(session.beginRequest().allowed).toBe(true)
    const denied = session.beginRequest()
    expect(denied.allowed).toBe(false)
    expect(denied.reason).toBe('max_requests_per_task')
    expect(denied.activeTools).toEqual([])
  })
})

describe('Round 24.2.2 离线与真实 runner 同轨迹差分测试', () => {
  it('相同 Mock 响应轨迹下两条路径的加载/发现/回退/工具结果/目标判定一致', async () => {
    const offline = await evaluateOfflineModes2421()
    const cases: Array<{ scenarioId: string; mode: 'A' | 'B' | 'C' | 'D'; modeKey: string }> = [
      { scenarioId: 'simple_qa', mode: 'A', modeKey: 'A' },
      { scenarioId: 'single_file_fix', mode: 'A', modeKey: 'A' },
      { scenarioId: 'rare_tool_discovery', mode: 'B', modeKey: 'B_realistic' },
      { scenarioId: 'rare_tool_discovery', mode: 'D', modeKey: 'D_realistic' },
      { scenarioId: 'discovery_failure_fallback', mode: 'B', modeKey: 'B_realistic' },
      { scenarioId: 'discovery_failure_fallback', mode: 'D', modeKey: 'D_realistic' },
      { scenarioId: 'no_match_tool_fallback', mode: 'B', modeKey: 'B_realistic' },
      { scenarioId: 'no_match_tool_fallback', mode: 'D', modeKey: 'D_realistic' },
      { scenarioId: 'misclassification_browser_search', mode: 'C', modeKey: 'C_realistic' },
      { scenarioId: 'category_switch_browser_to_git', mode: 'D', modeKey: 'D_realistic' },
      { scenarioId: 'bilingual_discovery', mode: 'D', modeKey: 'D_realistic' },
      { scenarioId: 'ambiguous_low_confidence', mode: 'D', modeKey: 'D_realistic' },
      { scenarioId: 'empty_response_duplicate', mode: 'A', modeKey: 'A' },
      { scenarioId: 'pure_chat', mode: 'A', modeKey: 'A' },
    ]
    for (const item of cases) {
      const offlineRow = offline.scenarios.find(
        (row) => row.scenarioId === item.scenarioId && row.modeKey === item.modeKey,
      )
      expect(offlineRow, `${item.scenarioId}:${item.modeKey}`).toBeTruthy()
      if (!offlineRow) continue
      const trajectory = offlineRow.modelTrajectory
      expect(trajectory.length).toBe(offlineRow.modelRequests)
      let cursor = 0
      const server = serveLocalHttp({
        hostname: '127.0.0.1',
        port: 0,
        fetch: async () => {
          const turn = trajectory[cursor]
          cursor += 1
          if (!turn) {
            return new Response(JSON.stringify({ error: { message: 'trajectory exhausted' } }), {
              status: 500,
              headers: { 'content-type': 'application/json' },
            })
          }
          return trajectoryResponse(turn, cursor - 1)
        },
      })
      servers.push(server)
      const config = realConfig({
        scenarios: [item.scenarioId],
        modes: [item.mode],
        maxRequests: 30,
      })
      const report = await runRealEval(config, {
        env: {
          NIOMA_EVAL_API_KEY: 'sk-parity-test-1234567890',
          NIOMA_EVAL_BASE_URL: `${server.url.origin}/v1`,
          HOME: '/Users/parity-user',
        },
        sleep: async () => undefined,
      })
      const label = `${item.scenarioId}:${item.modeKey}`
      expect(cursor, `${label} request count`).toBe(trajectory.length)
      expect(cursor, `${label} offline modelRequests`).toBe(offlineRow.modelRequests)
      const task = report.tasks?.[0] as Record<string, unknown>
      expect(task, label).toBeTruthy()
      expect(task.modelTurns, `${label} modelTurns`).toBe(offlineRow.modelRequests)
      expect(task.discoveryAttempts, `${label} discoveryAttempts`).toBe(
        offlineRow.discoveryAttempts,
      )
      expect(task.fallbackCount, `${label} fallbackCount`).toBe(offlineRow.fallbackCount)
      expect(task.fallbackReasons, `${label} fallbackReasons`).toEqual(offlineRow.fallbackReasons)
      expect(task.activeToolCount, `${label} activeToolCount`).toBe(offlineRow.activeToolCount)
      expect(task.toolCallAttempts, `${label} toolCallAttempts`).toBe(offlineRow.toolCallAttempts)
      expect(task.toolCallSuccesses, `${label} toolCallSuccesses`).toBe(offlineRow.toolCallSuccesses)
      expect(task.goalAchieved, `${label} goalAchieved`).toBe(offlineRow.goalAchieved)
      expect(task.goalStatus, `${label} goalStatus`).toBe(offlineRow.taskGoalStatus)
      expect(task.stopReason, `${label} stopReason`).toBe(offlineRow.stopReason)
    }
  }, 60_000)

  it('真实执行不读取 plannedCalls 决定下一步（即使访问即抛错也能完成）', async () => {
    const original = ROUND_2421_SCENARIOS.find((scenario) => scenario.id === 'simple_qa')!
    const trapped = { ...original }
    Object.defineProperty(trapped, 'plannedCalls', {
      enumerable: true,
      get() {
        throw new Error('plannedCalls must not be read by real runner')
      },
    })
    const server = serveLocalHttp({
      hostname: '127.0.0.1',
      port: 0,
      fetch: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                index: 0,
                message: { role: 'assistant', content: '这个项目使用 Bun 运行时。' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 100, completion_tokens: 20 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    })
    servers.push(server)
    const config = realConfig({ scenarios: ['simple_qa'], modes: ['A'] })
    const report = await runRealEval(config, {
      env: {
        NIOMA_EVAL_API_KEY: 'sk-parity-test-1234567890',
        NIOMA_EVAL_BASE_URL: `${server.url.origin}/v1`,
        HOME: '/Users/parity-user',
      },
      scenarioSource: [trapped],
      sleep: async () => undefined,
    })
    expect(report.tasks?.[0]?.goalAchieved).toBe(true)
    expect(report.realModelCalls).toBe(1)
  })
})
