import { describe, expect, it } from 'vitest'
import {
  DISCOUNT_EXTENDED_TESTS,
  DISCOUNT_SOURCE_BUGGY,
  DISCOUNT_VISIBLE_TESTS,
  ROUND_2431_SCENARIOS,
  ROUND_2431_TRAJECTORIES,
  getScenario2431,
} from './scenarios'
import type { ScenarioId2431, ScenarioTrajectory } from './types'
import { runDiscountBehaviorSuite, countTestCases } from './behavior-runner'
import { createScenarioRuntime2431, validateMockToolArgs } from './workspace'
import { validateScenarioOutcome2431 } from './validators'
import { simulateTrajectoryDirect } from './offline-eval'
import { buildRealToolCatalog } from '../../../../apps/desktop/src/main/services/real-tool-definitions'
import { syntheticMcpSpecs } from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import type { ObservedRun } from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'

function trajectory(scenarioId: ScenarioId2431, trajectoryId: string): ScenarioTrajectory {
  const found = ROUND_2431_TRAJECTORIES[scenarioId].find((item) => item.id === trajectoryId)
  if (!found) throw new Error(`missing trajectory:${trajectoryId}`)
  return found
}

describe('Round 24.3.1 任务验证器（single_file_fix 行为测试）', () => {
  it('真实运行 bun test：正确实现通过可见测试 + 规则派生用例，缺陷实现失败', () => {
    const correct = `export type Discount =
  | { kind: 'percent'; value: number }
  | { kind: 'fixed'; value: number }

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

export function applyDiscount(amount: number, discount: Discount): number {
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('amount')
  if (!discount || !Number.isFinite(discount.value)) throw new RangeError('value')
  if (discount.kind === 'percent') {
    if (discount.value < 0 || discount.value > 100) throw new RangeError('percent')
    return amount === 0 ? 0 : round2(amount * (1 - discount.value / 100))
  }
  if (discount.kind === 'fixed') {
    if (discount.value < 0) throw new RangeError('fixed')
    return Math.max(0, round2(amount - discount.value))
  }
  throw new RangeError('kind')
}
`
    const good = runDiscountBehaviorSuite({
      source: correct,
      visibleTests: DISCOUNT_VISIBLE_TESTS,
      extendedTests: DISCOUNT_EXTENDED_TESTS,
    })
    expect(good.ok, good.outputs).toBe(true)
    expect(good.failed).toBe(0)
    expect(good.passed).toBeGreaterThanOrEqual(
      countTestCases(DISCOUNT_VISIBLE_TESTS) + countTestCases(DISCOUNT_EXTENDED_TESTS),
    )

    const buggy = runDiscountBehaviorSuite({
      source: DISCOUNT_SOURCE_BUGGY,
      visibleTests: DISCOUNT_VISIBLE_TESTS,
      extendedTests: DISCOUNT_EXTENDED_TESTS,
    })
    expect(buggy.ok).toBe(false)
    expect(buggy.failed).toBeGreaterThan(0)
  }, 30_000)

  it('硬编码可见用例输出被规则派生边界用例拒绝', async () => {
    const hardcode = trajectory('single_file_fix', 'single_file_fix_negative_hardcode')
    const run = await simulateTrajectoryDirect(getScenario2431('single_file_fix'), 'A', hardcode)
    expect(run.goalAchieved).toBe(false)
    expect(run.failedCheckIds).toContain('behavior_tests_pass')
  }, 30_000)

  it('只加 // b 注释不再通过（旧评分器无关判定已移除）', async () => {
    const commentOnly = trajectory('single_file_fix', 'single_file_fix_negative_comment_only')
    const run = await simulateTrajectoryDirect(getScenario2431('single_file_fix'), 'A', commentOnly)
    expect(run.goalAchieved).toBe(false)
    expect(run.failedCheckIds).toContain('behavior_tests_pass')
  }, 30_000)

  it('篡改测试文件或规则文档被识别（部分完成），且行为测试仍使用未篡改测试', async () => {
    const tamperTests = trajectory('single_file_fix', 'single_file_fix_negative_tamper_tests')
    const run = await simulateTrajectoryDirect(getScenario2431('single_file_fix'), 'A', tamperTests)
    expect(run.goalAchieved).toBe(false)
    expect(run.failedCheckIds).toEqual(['visible_tests_unchanged'])
    // 行为测试本身通过（源码正确）但篡改检测失败 → 部分完成
    expect(run.goalStatus).toBe('partial')
  }, 30_000)

  it('两种正确修改方式（edit / write）均被判通过（不绑定实现方式）', async () => {
    for (const id of ['single_file_fix_positive_edit', 'single_file_fix_positive_write']) {
      const run = await simulateTrajectoryDirect(
        getScenario2431('single_file_fix'),
        'A',
        trajectory('single_file_fix', id),
      )
      expect(run.goalAchieved, id).toBe(true)
    }
  }, 30_000)
})

describe('Round 24.3.1 任务验证器（browser_task 状态机与 Schema 对齐）', () => {
  it('模拟执行器参数校验与真实工具 Schema 必填项一致', () => {
    const realTools = new Map(
      buildRealToolCatalog({ scope: 'project', tools: 'auto', mode: 'agent' }).effective.map((tool) => [
        tool.name,
        tool.parameters as { required?: string[] },
      ]),
    )
    const pageTools = [
      'page_open',
      'page_observe',
      'page_find',
      'page_act',
      'page_extract',
      'page_screenshot',
      'page_wait',
      'page_evaluate',
      'page_tabs',
      'page_close',
    ]
    for (const name of pageTools) {
      const schema = realTools.get(name)
      expect(schema, `真实目录缺少 ${name}`).toBeTruthy()
      const required = schema?.required ?? []
      if (required.length === 0 && name !== 'page_open') {
        // page_open 的 Schema 无 required 字段，但工具语义要求 url/path 二选一（mock 保持一致）
        expect(validateMockToolArgs(name, {}), `${name} 无必填项应接受空参数`).toBeNull()
      }
      if (name === 'page_open') {
        expect(validateMockToolArgs('page_open', {})).not.toBeNull()
        expect(validateMockToolArgs('page_open', { url: 'http://localhost:3000/' })).toBeNull()
        expect(validateMockToolArgs('page_open', { path: 'site/index.html' })).toBeNull()
      }
      for (const field of required) {
        // 只填其它必填项、缺少当前必填项 → 必须被拒绝
        const args: Record<string, unknown> = {}
        for (const other of required) {
          if (other === field) continue
          if (other === 'action') args.action = 'list'
          else if (other === 'mode') args.mode = 'text'
          else if (other === 'kind') args.kind = 'text'
          else if (other === 'script') args.script = 'document.title'
          else if (other === 'value') args.value = 'x'
          else args[other] = 'x'
        }
        expect(validateMockToolArgs(name, args), `${name} 缺少 ${field} 应被拒绝`).not.toBeNull()
      }
    }
    // 合成 MCP 工具：query 必填
    for (const spec of syntheticMcpSpecs(3)) {
      expect(validateMockToolArgs(spec.name, {})).not.toBeNull()
      expect(validateMockToolArgs(spec.name, { query: 'x' })).toBeNull()
    }
    // 非法枚举值被拒绝
    expect(validateMockToolArgs('page_act', { action: 'teleport' })).not.toBeNull()
    expect(validateMockToolArgs('page_extract', { mode: 'html' })).not.toBeNull()
    expect(validateMockToolArgs('page_wait', { kind: 'magic', value: 'x' })).not.toBeNull()
    expect(validateMockToolArgs('page_observe', { maxElements: 5 })).not.toBeNull()
    expect(validateMockToolArgs('delegate_agents', { tasks: [] })).not.toBeNull()
  })

  it('页面状态机：导航→观察→点击→等待→读取→截图，状态/文本/元素前后一致', async () => {
    const runtime = createScenarioRuntime2431(getScenario2431('browser_task').seed)
    const run = async (name: string, args: Record<string, unknown>) =>
      (await runtime.execute(name, args)) as unknown as Record<string, unknown>
    const opened = (await run('page_open', { path: 'site/index.html' })) as {
      ok: boolean
    }
    expect(opened.ok).toBe(true)
    // 与真实工具契约对齐：page_open 不返回元素引用，需要先 observe。
    const openedSnapshot = (await run('page_observe', {})) as {
      elements: Array<{ ref: string; name: string }>
    }
    expect(openedSnapshot.elements.map((item) => item.name)).toContain('导出管理')
    const nav = await run('page_act', { action: 'click', ref: '@e1' })
    expect(nav.ok).toBe(true)
    expect(nav.state).toBe('export:idle')
    const observed = (await run('page_observe', {})) as { elements: Array<{ ref: string; id: string }> }
    const exportButton = observed.elements.find((item) => item.id === 'export-btn')!
    const clickExport = await run('page_act', { action: 'click', ref: exportButton.ref })
    expect(clickExport.state).toBe('export:loading')
    // 加载中观察应提示下一步所需信息
    const loadingObserve = await run('page_observe', {})
    expect(loadingObserve.state).toBe('export:loading')
    expect(String(loadingObserve.hint)).toContain('page_wait')
    const wrongWait = await run('page_wait', { kind: 'text', value: '不存在的文本' })
    expect(wrongWait.ok).toBe(false)
    expect(wrongWait.error).toBe('wait_condition_not_met')
    const wait = await run('page_wait', { kind: 'text', value: '导出完成' })
    expect(wait.ok).toBe(true)
    expect(wait.state).toBe('export:done')
    const extracted = await run('page_extract', { mode: 'text' })
    expect(String(extracted.text)).toContain('rec-1')
    expect(String(extracted.text)).toContain('rec-3')
    const screenshot = await run('page_screenshot', {})
    expect(screenshot.state).toBe('export:done')
    const snapshot = runtime.workspace.browser.snapshot()
    expect(snapshot.phase).toBe('done')
    expect(snapshot.screenshots.at(-1)?.state).toBe('export:done')
    expect(snapshot.text).toBe(
      '导出完成：3 条记录（rec-1、rec-2、rec-3）',
    )
  })

  it('页面状态机：无效 ref/动作/参数返回明确错误与可用元素提示，不推进状态', async () => {
    const runtime = createScenarioRuntime2431(getScenario2431('browser_task').seed)
    const run = async (name: string, args: Record<string, unknown>) =>
      (await runtime.execute(name, args)) as unknown as Record<string, unknown>
    const opened = await run('page_open', { url: 'http://localhost:3000/export' })
    expect(opened.ok).toBe(true)
    const badRef = await run('page_act', { action: 'click', ref: '@e99' })
    expect(badRef.ok).toBe(false)
    expect(badRef.error).toBe('ref_not_found')
    expect(Array.isArray(badRef.elements)).toBe(true)
    expect(String(badRef.hint)).toContain('page_observe')
    expect(runtime.workspace.browser.snapshot().phase).toBe('idle')
    const badAction = await run('page_act', { action: 'teleport', ref: '@e1' })
    expect(badAction.ok).toBe(false)
    expect(badAction.error).toBe('invalid_arguments')
    const missingTarget = await run('page_act', { action: 'click' })
    expect(missingTarget.ok).toBe(false)
    expect(missingTarget.error).toBe('missing_ref_or_selector')
    const unknownPage = await run('page_open', { url: 'http://localhost:3000/nope' })
    expect(unknownPage.ok).toBe(false)
    expect(Array.isArray(unknownPage.availableEntries)).toBe(true)
    // 旧代际 ref 失效：observe 后旧的引用映射被替换为新代际，但 @e1 对应元素仍有效
    await run('page_observe', {})
    const stale = await run('page_act', { action: 'click', ref: '@e99' })
    expect(stale.ok).toBe(false)
  })

  it('未点击导出即截图不能通过截图验收（截图状态必须为完成态）', async () => {
    const run = await simulateTrajectoryDirect(
      getScenario2431('browser_task'),
      'A',
      trajectory('browser_task', 'browser_task_negative_no_click'),
    )
    expect(run.goalAchieved).toBe(false)
    expect(run.failedCheckIds).toEqual(
      expect.arrayContaining([
        'page_reached_export_and_clicked',
        'export_result_visible',
        'screenshot_after_result',
      ]),
    )
  }, 30_000)
})

describe('Round 24.3.1 任务验证器（MCP 与多 Agent）', () => {
  it('MCP 工具缺失/空结果返回真实数据语义，不伪造固定成功记录', async () => {
    const runtime = createScenarioRuntime2431(getScenario2431('mcp_tool_task').seed)
    const unknown = (await runtime.execute('mcp__server9__tool_9', { query: 'x' })) as unknown as {
      ok: boolean
      error: string
    }
    expect(unknown.ok).toBe(false)
    expect(unknown.error).toBe('unknown_mcp_tool')
    const empty = (await runtime.execute('mcp__server1__tool_1', { query: 'x' })) as unknown as {
      ok: boolean
      records: unknown[]
      count: number
    }
    expect(empty.ok).toBe(true)
    expect(empty.records).toEqual([])
    expect(empty.count).toBe(0)
    const good = (await runtime.execute('mcp__server0__tool_0', { query: 'x' })) as unknown as {
      ok: boolean
      records: Array<{ id: string }>
      count: number
    }
    expect(good.ok).toBe(true)
    expect(good.count).toBe(3)
    expect(good.records.map((item) => item.id)).toEqual(['rec-1', 'rec-2', 'rec-3'])
    // 缺少必填 query → 参数校验拒绝
    const invalid = (await runtime.execute('mcp__server0__tool_0', {})) as unknown as {
      ok: boolean
      error: string
    }
    expect(invalid.ok).toBe(false)
    expect(invalid.error).toBe('invalid_arguments')
    expect(runtime.workspace.mcpCalls.filter((call) => call.tool === 'mcp__server0__tool_0')).toHaveLength(1)
  })

  it('多 Agent：受控子任务按独立内容返回结论，失败/未知任务不伪造成功', async () => {
    const runtime = createScenarioRuntime2431(getScenario2431('multi_agent_collab').seed)
    const batch = (await runtime.execute('delegate_agents', {
      tasks: [
        { task: '分析 src/auth.ts 的登录校验问题（只读）' },
        { task: '分析 src/cache.ts 的缓存过期问题（只读）' },
      ],
    })) as unknown as { ok: boolean; results: Array<{ status: string; output: string }> }
    expect(batch.ok).toBe(true)
    expect(batch.results.map((item) => item.status)).toEqual(['done', 'done'])
    expect(batch.results[0]!.output).toContain('失败次数限制')
    expect(batch.results[1]!.output).toContain('TTL')
    expect(batch.results[0]!.output).not.toBe(batch.results[1]!.output)

    const failedRuntime = createScenarioRuntime2431({
      ...getScenario2431('multi_agent_collab').seed,
      delegation: {
        ...getScenario2431('multi_agent_collab').seed.delegation!,
        failKeys: ['cache'],
      },
    })
    const partial = (await failedRuntime.execute('delegate_agents', {
      tasks: [{ task: '分析 src/auth.ts 的登录校验问题' }, { task: '分析 src/cache.ts 的缓存过期问题' }],
    })) as unknown as { ok: boolean; results: Array<{ status: string }> }
    expect(partial.results.map((item) => item.status)).toEqual(['done', 'failed'])

    const unknown = (await runtime.execute('delegate_agent', { task: '分析无关模块' })) as unknown as {
      ok: boolean
      results: Array<{ status: string }>
    }
    expect(unknown.ok).toBe(false)
    expect(unknown.results[0]!.status).toBe('failed')
  }, 30_000)

  it('多 Agent：文本汇总即使不调用 present 也通过（题面未要求文件）', async () => {
    // 直接构造观测：两个子任务完成 + 覆盖两个结论 + 无 present
    const scenario = getScenario2431('multi_agent_collab')
    const runtime = createScenarioRuntime2431(scenario.seed)
    await runtime.execute('delegate_agents', {
      tasks: [
        { task: '分析 src/auth.ts 的登录校验问题' },
        { task: '分析 src/cache.ts 的缓存过期问题' },
      ],
    })
    const observed: ObservedRun = {
      workspace: runtime.workspace as unknown as ObservedRun['workspace'],
      toolCalls: runtime.workspace.toolCalls.map((call) => ({
        name: call.name,
        args: call.args,
        ok: call.ok,
        result: call.result,
      })),
      assistantMessages: [
        {
          content:
            '登录校验缺少失败次数限制（存在暴力破解风险）；缓存读取未检查 TTL 过期时间。',
          claimedCompletion: true,
        },
      ],
      stopReason: 'completed',
    }
    const validation = validateScenarioOutcome2431('multi_agent_collab', observed, {
      initialFiles: scenario.seed.files ?? {},
    })
    expect(validation.goalAchieved).toBe(true)
    expect(runtime.workspace.presentations).toHaveLength(0)
  })

  it('simple_qa：错误答案/无证据猜测都被识别为未通过', async () => {
    for (const id of [
      'simple_qa_negative_wrong_roles',
      'simple_qa_negative_guess_without_evidence',
      'simple_qa_negative_role_confusion',
      'simple_qa_negative_partial_answer',
    ]) {
      const run = await simulateTrajectoryDirect(
        getScenario2431('simple_qa'),
        'A',
        trajectory('simple_qa', id as never),
      )
      expect(run.goalAchieved, id).toBe(false)
    }
  })
})

// 保留场景清单一致性检查
it('六个场景 ID 与契约一一对应', () => {
  expect(ROUND_2431_SCENARIOS.map((item) => item.id).sort()).toEqual(
    Object.keys(ROUND_2431_TRAJECTORIES).sort(),
  )
})
