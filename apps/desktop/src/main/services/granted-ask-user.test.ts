import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as typebox from 'typebox'
import type { AskUserQuestion } from '@nioma/protocol'
import { createAskUserTool } from './granted-ask-user'

type Result = {
  content: Array<{ type: string; text?: string }>
  details?: { answered?: boolean }
  isError?: boolean
}

function execute(
  tool: ReturnType<typeof createAskUserTool>,
  params: unknown,
): Promise<Result> {
  const g = tool as unknown as {
    execute: (id: string, params: unknown, ...rest: unknown[]) => Promise<Result>
  }
  return g.execute('t1', params, undefined, undefined, undefined)
}

function setup(ask: (questions: AskUserQuestion[]) => Promise<string[][]>) {
  const seen: AskUserQuestion[][] = []
  const tool = createAskUserTool(pi, typebox, {
    ask: async (questions) => {
      seen.push(questions)
      return ask(questions)
    },
  })
  return { tool, seen }
}

describe('ask_user tool', () => {
  it('is named ask_user and forbids using it for authorization', () => {
    const { tool } = setup(async () => [['ok']])
    expect(tool.name).toBe('ask_user')
    expect(tool.description).toContain('不要用它请求危险操作授权')
  })

  it('rejects an empty question list without asking', async () => {
    const { tool, seen } = setup(async () => [['ok']])
    const result = await execute(tool, { questions: [] })
    expect(result.isError).toBe(true)
    expect(seen).toHaveLength(0)
  })

  it('sanitizes questions and renders the answers back to the model', async () => {
    const { tool, seen } = setup(async () => [['本地优先'], ['方案 A', '方案 B']])
    const result = await execute(tool, {
      questions: [
        { header: ' 部署方式 ', question: ' 选哪种部署？ ', options: [{ label: ' 本地 ' }, { label: '' }, { label: '云端', description: ' 远程 ' }] },
        { question: '多选偏好', multiple: true, allowCustom: false },
      ],
    })

    expect(result.isError).toBeUndefined()
    expect(result.details?.answered).toBe(true)
    const asked = seen[0] as AskUserQuestion[]
    expect(asked[0]).toMatchObject({
      id: 'q1',
      header: '部署方式',
      question: '选哪种部署？',
      options: [{ label: '本地' }, { label: '云端', description: '远程' }],
    })
    expect(asked[1]?.header).toBe('问题 2')
    expect(asked[1]?.multiple).toBe(true)
    expect(asked[1]?.allowCustom).toBe(false)

    const text = result.content[0]?.text ?? ''
    expect(text).toContain('用户回答：')
    expect(text).toContain('- 本地优先')
    expect(text).toContain('- 方案 A')
    expect(text).toContain('- 方案 B')
  })

  it('caps the question list at six', async () => {
    const { tool, seen } = setup(async () => [['a'], ['b'], ['c'], ['d'], ['e'], ['f']])
    await execute(tool, {
      questions: Array.from({ length: 9 }, (_, i) => ({ header: `h${i}`, question: `q${i}` })),
    })
    expect(seen[0]).toHaveLength(6)
  })

  it('reports skipped/timeout answers as an error with guidance', async () => {
    const { tool } = setup(async () => [[], []])
    const result = await execute(tool, {
      questions: [{ header: 'a', question: 'a?' }, { header: 'b', question: 'b?' }],
    })
    expect(result.isError).toBe(true)
    expect(result.details?.answered).toBe(false)
    expect(result.content[0]?.text).toContain('不要重复追问')
  })

  it('surfaces ask failures without crashing the run', async () => {
    const { tool } = setup(async () => {
      throw new Error('USER_NO_ANSWER')
    })
    const result = await execute(tool, { questions: [{ header: 'a', question: 'a?' }] })
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('USER_NO_ANSWER')
  })
})