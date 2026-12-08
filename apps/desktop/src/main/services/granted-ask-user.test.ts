import { describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import * as typebox from 'typebox'
import type { AskUserAnswer, AskUserQuestion } from '@nioma/protocol'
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

function setup(ask: (questions: AskUserQuestion[]) => Promise<AskUserAnswer>) {
  const seen: AskUserQuestion[][] = []
  const tool = createAskUserTool(pi, typebox, {
    ask: async (questions) => {
      seen.push(questions)
      return ask(questions)
    },
  })
  return { tool, seen }
}

/** Answers typed by the user. */
function answered(answers: string[][]): Promise<AskUserAnswer> {
  return Promise.resolve({ answers, source: 'user' })
}

describe('ask_user tool', () => {
  it('is named ask_user and forbids using it for authorization', () => {
    const { tool } = setup(() => answered([['ok']]))
    expect(tool.name).toBe('ask_user')
    expect(tool.description).toContain('不要用它请求危险操作授权')
  })

  it('rejects an empty question list without asking', async () => {
    const { tool, seen } = setup(() => answered([['ok']]))
    const result = await execute(tool, { questions: [] })
    expect(result.isError).toBe(true)
    expect(seen).toHaveLength(0)
  })

  it('sanitizes questions and renders the answers back to the model', async () => {
    const { tool, seen } = setup(() => answered([['本地优先'], ['方案 A', '方案 B']]))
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
    expect(text).toContain('用户回答（共 2 题，全部已回答）：')
    expect(text).toContain('- 本地优先')
    expect(text).toContain('- 方案 A')
    expect(text).toContain('- 方案 B')
    // 全部答完就不该出现“未回答”的提示。
    expect(text).not.toContain('未回答的问题：')
  })

  it('tells the model which questions were answered and which were not', async () => {
    const { tool } = setup(() => answered([['本地'], []]))
    const result = await execute(tool, {
      questions: [
        { header: '部署方式', question: '选哪种部署？' },
        { header: '是否迁移', question: '要迁移旧数据吗？' },
      ],
    })

    expect(result.isError).toBeUndefined()
    const text = result.content[0]?.text ?? ''
    expect(text).toContain('用户回答（共 2 题，1 题已回答，1 题未回答）：')
    expect(text).toContain('【是否迁移】要迁移旧数据吗？\n- （未回答）')
    expect(text).toContain('未回答的问题：是否迁移')
    expect(text).toContain('不要替用户假设')
  })

  it('caps the question list at six', async () => {
    const { tool, seen } = setup(() => answered([['a'], ['b'], ['c'], ['d'], ['e'], ['f']]))
    await execute(tool, {
      questions: Array.from({ length: 9 }, (_, i) => ({ header: `h${i}`, question: `q${i}` })),
    })
    expect(seen[0]).toHaveLength(6)
  })

  it('reports a skipped answer as an error with guidance', async () => {
    const { tool } = setup(() => Promise.resolve({ answers: [[], []], source: 'user' }))
    const result = await execute(tool, {
      questions: [{ header: 'a', question: 'a?' }, { header: 'b', question: 'b?' }],
    })
    expect(result.isError).toBe(true)
    expect(result.details?.answered).toBe(false)
    expect(result.content[0]?.text).toContain('不要重复追问')
  })

  it('treats a timeout as silence to wait out, not as consent', async () => {
    const { tool } = setup(() => Promise.resolve({ answers: [], source: 'timeout' }))
    const result = await execute(tool, {
      questions: [
        { header: '部署', question: '选哪种部署？', options: [{ label: '本地' }, { label: '云端' }] },
      ],
    })

    expect(result.isError).toBe(true)
    const text = result.content[0]?.text ?? ''
    // The model must not be told to carry on with a default.
    expect(text).not.toContain('基于已有信息继续')
    expect(text).toContain('不要把沉默当成同意')
    expect(text).toContain('停下来')
    // The questions come back so it can restate them and end the turn.
    expect(text).toContain('【部署】选哪种部署？')
    expect(text).toContain('本地 / 云端')
  })

  it('reports a cancelled ask differently from a timeout', async () => {
    const { tool } = setup(() => Promise.resolve({ answers: [], source: 'cancelled' }))
    const result = await execute(tool, { questions: [{ header: 'a', question: 'a?' }] })

    const text = result.content[0]?.text ?? ''
    expect(text).toContain('被停止')
    expect(text).not.toContain('不要把沉默当成同意')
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