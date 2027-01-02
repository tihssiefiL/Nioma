import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import type { DelegationOutcome } from '@nioma/protocol'
import { evaluateChildDelivery } from './delegation-delivery'
import { createDelegationTools } from './granted-delegation'

function outcome(overrides: Partial<DelegationOutcome> = {}): DelegationOutcome {
  return {
    childSessionId: 'child-1',
    title: '文件统计',
    status: 'done',
    output: '共 42 个文件。',
    durationMs: 1500,
    ...overrides,
  }
}

async function runSingle(results: DelegationOutcome[]): Promise<string> {
  const tools = createDelegationTools(pi, Type, { delegate: async () => results })
  const tool = tools.find((item) => item.name === 'delegate_agent')
  if (!tool) throw new Error('delegate_agent not registered')

  const result = await tool.execute(
    'call-1',
    { task: '统计文件数' } as never,
    undefined,
    undefined,
    undefined as never,
  )
  return (result.content as Array<{ text: string }>).map((item) => item.text).join('\n')
}

describe('createDelegationTools', () => {
  it('renders the child conclusion under its own header', async () => {
    const text = await runSingle([outcome()])

    expect(text).toContain('【1】文件统计')
    expect(text).toContain('完成')
    expect(text).toContain('共 42 个文件。')
    expect(text).not.toContain('[宿主中止原因]')
  })

  it('labels a host-side reason separately from the conclusion', async () => {
    const text = await runSingle([
      outcome({
        status: 'timeout',
        output: '',
        diagnostic: 'DELEGATION_TIMEOUT: 子会话执行超时（600 秒内未完成）',
      }),
    ])

    expect(text).toContain('超时')
    expect(text).toContain('（没有产出文字结论）')
    expect(text).toContain('[宿主中止原因] DELEGATION_TIMEOUT')
  })

  it('keeps a failed child readable when it did produce text', async () => {
    const text = await runSingle([
      outcome({ status: 'failed', output: 'RUN_FAILED: 接口 500', diagnostic: 'RUN_LIMIT_REACHED' }),
    ])

    expect(text).toContain('失败')
    expect(text).toContain('RUN_FAILED: 接口 500')
    // The conclusion and the host reason are both present, each labelled.
    expect(text).toContain('[宿主中止原因] RUN_LIMIT_REACHED')
  })

  it('reports the batch as failed when every child failed', async () => {
    const tools = createDelegationTools(pi, Type, {
      delegate: async () => [outcome({ status: 'failed', output: '' })],
    })
    const tool = tools.find((item) => item.name === 'delegate_agent')
    if (!tool) throw new Error('delegate_agent not registered')

    const result = await tool.execute(
      'call-1',
      { task: 'x' } as never,
      undefined,
      undefined,
      undefined as never,
    )

    expect(result.isError).toBe(true)
  })

  it('keeps three out-of-order finishes in task order with every result', async () => {
    const outcomes = [
      outcome({ childSessionId: 'c-1', title: '加法', output: '75', durationMs: 2400 }),
      outcome({ childSessionId: 'c-2', title: '减法', output: '58', durationMs: 800 }),
      outcome({ childSessionId: 'c-3', title: '除法', output: '12', durationMs: 3100 }),
    ]
    const tools = createDelegationTools(pi, Type, { delegate: async () => outcomes })
    const tool = tools.find((item) => item.name === 'delegate_agents')
    if (!tool) throw new Error('delegate_agents not registered')

    const result = await tool.execute(
      'call-1',
      { tasks: [{ task: 'a' }, { task: 'b' }, { task: 'c' }] } as never,
      undefined,
      undefined,
      undefined as never,
    )
    const text = (result.content as Array<{ text: string }>).map((item) => item.text).join('\n')

    expect(text.indexOf('【1】加法')).toBeLessThan(text.indexOf('【2】减法'))
    expect(text.indexOf('【2】减法')).toBeLessThan(text.indexOf('【3】除法'))
    expect(text).toContain('75')
    expect(text).toContain('58')
    expect(text).toContain('12')
    expect(result.details).toMatchObject({ delegated: true, results: outcomes })
    expect(result.isError).toBeFalsy()
  })

  it('keeps each status and diagnostic on a partial failure', async () => {
    const outcomes = [
      outcome({ title: '成功项', status: 'done', output: 'ok' }),
      outcome({ title: '失败项', status: 'failed', output: '', diagnostic: 'RUN_FAILED' }),
      outcome({ title: '超时项', status: 'timeout', output: '', diagnostic: 'DELEGATION_TIMEOUT' }),
    ]
    const tools = createDelegationTools(pi, Type, { delegate: async () => outcomes })
    const tool = tools.find((item) => item.name === 'delegate_agents')
    if (!tool) throw new Error('delegate_agents not registered')

    const result = await tool.execute(
      'call-1',
      { tasks: [{ task: 'a' }, { task: 'b' }, { task: 'c' }] } as never,
      undefined,
      undefined,
      undefined as never,
    )
    const text = (result.content as Array<{ text: string }>).map((item) => item.text).join('\n')

    expect(text).toContain('成功项')
    expect(text).toContain('失败项')
    expect(text).toContain('超时项')
    expect(text).toContain('[宿主中止原因] RUN_FAILED')
    expect(text).toContain('[宿主中止原因] DELEGATION_TIMEOUT')
    expect((result.details as { results?: DelegationOutcome[] }).results?.map((item) => item.status)).toEqual([
      'done',
      'failed',
      'timeout',
    ])
    // 部分失败不算整批失败：父会话仍能拿到成功项的结论。
    expect(result.isError).toBeFalsy()
  })

  it.each([
    ['missing results', undefined, '缺少 results 数组'],
    ['non-array results', 'oops', '缺少 results 数组'],
    ['empty array', [], '预期 2 项，实际 0 项'],
    ['count mismatch', [outcome({ title: '只有一个' })], '预期 2 项，实际 1 项'],
    [
      'item missing required fields',
      [{ title: '缺字段' }, outcome({ title: '完整项' })],
      '第 1 项字段不完整',
    ],
  ])('reports %s as a delivery error instead of empty success', async (_name, raw, expected) => {
    const tools = createDelegationTools(pi, Type, {
      // 绕过类型检查模拟运行时收到畸形响应。
      delegate: async () => raw as never,
    })
    const tool = tools.find((item) => item.name === 'delegate_agents')
    if (!tool) throw new Error('delegate_agents not registered')

    const result = await tool.execute(
      'call-1',
      { tasks: [{ task: 'a' }, { task: 'b' }] } as never,
      undefined,
      undefined,
      undefined as never,
    )
    const text = (result.content as Array<{ text: string }>).map((item) => item.text).join('\n')

    expect(result.isError).toBe(true)
    expect(text).toContain('结果回传异常')
    expect(text).toContain(expected)
    expect(text).toContain('不要自动重复派发')
    expect(result.details).toMatchObject({ delegated: false })
  })

  it('tells the model how to recover when delegation itself throws', async () => {
    const tools = createDelegationTools(pi, Type, {
      delegate: async () => {
        throw new Error('DELEGATION_UNAVAILABLE: 当前会话不能派发子会话')
      },
    })
    const tool = tools.find((item) => item.name === 'delegate_agent')
    if (!tool) throw new Error('delegate_agent not registered')

    const result = await tool.execute(
      'call-1',
      { task: 'x' } as never,
      undefined,
      undefined,
      undefined as never,
    )

    expect(result.isError).toBe(true)
    expect((result.content as Array<{ text: string }>)[0]?.text).toContain('派发失败')
  })

  it('R20 运行 done 但交付验收失败：父提醒列出交付失败数量且不出现空列表', async () => {
    const text = await runSingle([
      outcome({
        delivery: {
          status: 'failed',
          role: 'implement',
          runStatus: 'done',
          changedFiles: [],
          acceptance: {
            configured: true,
            passed: false,
            checkedFiles: [],
            missingExpectedFiles: ['missing.txt'],
            unchangedExpectedFiles: [],
            readOnlyViolations: [],
            verification: 'not-run',
          },
          failures: ['缺少预期文件：missing.txt'],
          truncated: false,
          note: '结构化验收条件未通过。',
        },
      }),
    ])

    expect(text).toContain('1 个交付失败')
    expect(text).toContain('交付 失败')
    expect(text).not.toContain('中有 （')
    expect(text).toContain('请如实汇总，不要报告全部完成')
  })
})

it.each([
  { tools: ['read', 'bash'], output: '审计发现', error: false },
  { tools: ['write'], output: '修改失败', error: true },
  { tools: ['read'], output: '', error: true },
])('部分交付保留报告和风险提示，写入失败及空输出仍报错 $tools $output', async ({ tools, output, error }) => {
  const evidence = {
    verification: 'not-run' as const, toolFailureCount: tools.length, unresolvedFailures: tools.length,
    unresolvedTools: tools, unresolvedDetails: ['路径越界'],
  }
  const delivery = evaluateChildDelivery({
    role: 'general', runStatus: 'done', settledStatus: 'failed', outcome: evidence,
    output, changes: [], projectRoot: '/project', truncated: false,
  })
  const results = [
    outcome({ status: 'failed', output, outcome: evidence, delivery }),
    outcome({ childSessionId: 'child-2', status: 'timeout', output: '' }),
  ]
  const tool = createDelegationTools(pi, Type, { delegate: async () => results })
    .find((item) => item.name === 'delegate_agents')!
  const result = await tool.execute(
    'call', { tasks: [{ task: 'a' }, { task: 'b' }] } as never, undefined, undefined, undefined as never,
  )
  expect(Boolean(result.isError)).toBe(error)
  if (!error) {
    const text = (result.content as Array<{ text: string }>)[0]!.text
    expect(text).toContain('1 个超时')
    expect(text).toContain('交付 部分完成')
    expect(text).toContain('不要报告全部完成')
    expect(text).toContain('审计发现')
  }
})
