import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AskUserQuestion } from '@nioma/protocol'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

export interface AskUserToolOptions {
  /** Ask the renderer and resolve with one answer array per question. */
  ask: (questions: AskUserQuestion[]) => Promise<string[][]>
}

/**
 * Structured clarification tool. This is intentionally separate from the
 * approval gate: `ask_user` gathers missing information, while approvals
 * authorize risky actions. Mixing them makes both UIs and semantics muddy.
 */
export function createAskUserTool(
  pi: PiModule,
  Type: TypeBoxModule,
  options: AskUserToolOptions,
): ToolDefinition {
  return pi.defineTool({
    name: 'ask_user',
    label: '询问用户',
    description:
      '向用户提出 1-6 个结构化问题，用于补充缺失的信息或在多个方案间确认偏好。' +
      '每个问题可以提供选项（用户也可自定义输入）。不要用它请求危险操作授权——系统会自动弹出授权确认。',
    promptSnippet: 'ask_user(questions) — 向用户提出结构化问题以补充信息',
    parameters: Type.Object({
      questions: Type.Array(
        Type.Object({
          header: Type.String({ description: '简短标题（不超过 20 字）' }),
          question: Type.String({ description: '完整的问题描述' }),
          options: Type.Optional(
            Type.Array(
              Type.Object({
                label: Type.String({ description: '选项文案' }),
                description: Type.Optional(Type.String({ description: '选项补充说明' })),
              }),
            ),
          ),
          multiple: Type.Optional(Type.Boolean({ description: '是否允许多选' })),
          allowCustom: Type.Optional(
            Type.Boolean({ description: '是否允许用户输入自定义答案（默认允许）' }),
          ),
        }),
        { minItems: 1, maxItems: 6 },
      ),
    }),
    async execute(_toolCallId, params) {
      const raw = Array.isArray(params.questions) ? params.questions : []
      if (raw.length === 0) {
        return {
          content: [{ type: 'text' as const, text: 'ask_user 至少需要一个问题。' }],
          details: { answered: false },
          isError: true,
        }
      }

      const questions: AskUserQuestion[] = raw.slice(0, 6).map((item, index) => {
        const options = Array.isArray(item.options)
          ? item.options
              .filter((option) => typeof option?.label === 'string' && option.label.trim())
              .slice(0, 8)
              .map((option) => ({
                label: option.label.trim().slice(0, 100),
                ...(typeof option.description === 'string' && option.description.trim()
                  ? { description: option.description.trim().slice(0, 200) }
                  : {}),
              }))
          : undefined

        return {
          id: `q${index + 1}`,
          header: String(item.header ?? '').trim().slice(0, 40) || `问题 ${index + 1}`,
          question: String(item.question ?? '').trim().slice(0, 1000),
          ...(options && options.length > 0 ? { options } : {}),
          ...(item.multiple === true ? { multiple: true } : {}),
          ...(item.allowCustom === false ? { allowCustom: false } : {}),
        }
      })

      let answers: string[][]
      try {
        answers = await options.ask(questions)
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `用户未能回答（${error instanceof Error ? error.message : String(error)}）。请基于已有信息继续，或说明需要用户补充什么。`,
            },
          ],
          details: { answered: false },
          isError: true,
        }
      }

      const answered = answers.some((row) => row.length > 0)
      if (!answered) {
        return {
          content: [
            {
              type: 'text' as const,
              text: '用户没有回答问题（已跳过或超时）。请基于已有信息继续；不要重复追问同一问题。',
            },
          ],
          details: { answered: false },
          isError: true,
        }
      }

      const rendered = questions
        .map((question, index) => {
          const row = answers[index] ?? []
          const body =
            row.length > 0 ? row.map((answer) => `- ${answer}`).join('\n') : '- （未回答）'
          return `【${question.header}】${question.question}\n${body}`
        })
        .join('\n\n')

      return {
        content: [{ type: 'text' as const, text: `用户回答：\n${rendered}` }],
        details: { answered: true },
      }
    },
  })
}