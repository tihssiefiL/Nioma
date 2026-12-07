import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import type { DelegationOutcome } from '@nioma/protocol'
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
})
