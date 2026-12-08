import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { AskUserAnswer, AskUserQuestion } from '@nioma/protocol'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/**
 * 未形成任何答案时的 details。
 *
 * 四个返回分支必须给同一组字段：Pi 的工具类型按**第一处** return 推断 details，
 * 后面的分支少一个字段就会编译不过，多一个字段又会把前一处挤成 undefined。
 */
function noAnswerDetails(questionCount: number, unanswered: string[]) {
  return { answered: false, answeredCount: 0, questionCount, unanswered }
}

export interface AskUserToolOptions {
  /**
   * Ask the renderer and resolve with the answer **and its source**.
   *
   * The source is not decoration: "the user declined to answer" and "the user
   * was away when the deadline passed" need opposite instructions to the model.
   * Collapsing both into an empty answer teaches it to treat silence as consent.
   */
  ask: (questions: AskUserQuestion[]) => Promise<AskUserAnswer>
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
          details: noAnswerDetails(0, []),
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

      let answer: AskUserAnswer
      try {
        answer = await options.ask(questions)
      } catch (error) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `用户未能回答（${error instanceof Error ? error.message : String(error)}）。请基于已有信息继续，或说明需要用户补充什么。`,
            },
          ],
          details: noAnswerDetails(
            questions.length,
            questions.map((question) => question.header),
          ),
          isError: true,
        }
      }

      const answers = Array.isArray(answer?.answers) ? answer.answers : []
      const rows = questions.map((_question, index) => answers[index] ?? [])
      const answered = rows.some((row) => row.length > 0)
      const answeredCount = rows.filter((row) => row.length > 0).length
      const unanswered = questions.filter((_question, index) => (rows[index] ?? []).length === 0)

      // Timeout is not an answer. The user is probably away, and the model must
      // not read "no reply" as "no preference" — that is how an agent ships an
      // assumption the user never agreed to. Give it the questions back so it can
      // restate them and stop, and the user's reply re-enters as a normal turn.
      if (!answered && answer?.source === 'timeout') {
        const restated = questions
          .map((question) =>
            question.options?.length
              ? `【${question.header}】${question.question}（可选：${question.options.map((option) => option.label).join(' / ')}）`
              : `【${question.header}】${question.question}`,
          )
          .join('\n')
        return {
          content: [
            {
              type: 'text' as const,
              text:
                '用户在时限内没有回应（用户可能暂时不在，不代表"没意见"）。\n' +
                '不要把沉默当成同意，也不要假设任何默认值。\n' +
                `需要用户决定的问题：\n${restated}\n` +
                '如果这些问题会影响结果或会改动文件，请停下来，把上面这段原样复述给用户并说明你在等什么，这一轮就结束。' +
                '只有在完全不依赖答案的部分仍然可做时，才先做那部分，并明确标注哪部分还缺依据。',
            },
          ],
          details: noAnswerDetails(
            questions.length,
            questions.map((question) => question.header),
          ),
          isError: true,
        }
      }

      if (!answered) {
        return {
          content: [
            {
              type: 'text' as const,
              text: '用户没有回答问题（已跳过或被停止）。请基于已有信息继续；不要重复追问同一问题。',
            },
          ],
          details: noAnswerDetails(
            questions.length,
            questions.map((question) => question.header),
          ),
          isError: true,
        }
      }

      // 部分回答是常态：用户可能只答了想答的几题。模型必须拿到每题的确切
      // 状态，否则会把“没答”读成“同意”或者反过来把已答的再问一遍。
      const summary =
        unanswered.length === 0
          ? `共 ${questions.length} 题，全部已回答`
          : `共 ${questions.length} 题，${answeredCount} 题已回答，${unanswered.length} 题未回答`
      const rendered = questions
        .map((question, index) => {
          const row = rows[index] ?? []
          const body =
            row.length > 0 ? row.map((answer) => `- ${answer}`).join('\n') : '- （未回答）'
          return `【${question.header}】${question.question}\n${body}`
        })
        .join('\n\n')
      const gap =
        unanswered.length === 0
          ? ''
          : `\n\n未回答的问题：${unanswered.map((question) => question.header).join('、')}\n` +
            '未回答不等于“没意见”：这些部分不要替用户假设，也不要重复追问同一问题。'

      return {
        content: [{ type: 'text' as const, text: `用户回答（${summary}）：\n${rendered}${gap}` }],
        details: {
          answered: true,
          answeredCount,
          questionCount: questions.length,
          unanswered: unanswered.map((question) => question.header),
        },
      }
    },
  })
}