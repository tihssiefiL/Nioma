import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import type { PlanAnswer } from '@nioma/protocol'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/** One details shape for every branch, so Pi's tool generics infer a single type. */
type ToolDetails = Record<string, string | number | boolean | undefined>

function result(text: string, details: ToolDetails, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true as const } : {}),
  }
}

/** The plan as the model submits it; the host decides whether to ask the user. */
export interface ProposedPlan {
  goal: string
  steps: string[]
  scope: string[]
  verification: string[]
  risks?: string[]
}

export interface PlanToolOptions {
  /**
   * Ask the host to show the plan and wait for a verdict. The host owns the
   * dialog, timeout, audit record and the "this session, stop asking" memory.
   */
  request: (plan: ProposedPlan) => Promise<PlanAnswer>
  /**
   * Whether this run requires a plan at all. False after the user said
   * "本会话不用再问" or in chat mode, where the tool is a no-op explanation
   * instead of a dialog the user never asked for.
   */
  required: () => boolean
  /** Approved plan id; the write-tool gate reads it to let the turn proceed. */
  onApproved: (planId: string) => void
}

/**
 * `propose_plan` — the only way into the write gate.
 *
 * It exists as a tool rather than a UI mode switch because the model is the
 * one who knows what it is about to do. The gate (see `withPlanGate`) forces
 * the call before the first file write, so a plan cannot be skipped by
 * accident, and a rejected plan returns the user's feedback as the tool
 * result, which the model can act on in the same turn.
 */
export function createPlanTool(
  pi: PiModule,
  Type: TypeBoxModule,
  options: PlanToolOptions,
): ToolDefinition {
  return pi.defineTool({
    name: 'propose_plan',
    label: '提交执行方案',
    description:
      '在改动文件前，把你的执行方案交给用户批准：一句话目标、按顺序的步骤、预计涉及的范围、怎么验证。' +
      '改动文件（write/edit）之前必须先调用本工具；只读调查不需要。' +
      '被拒绝时按用户的反馈调整，再次调用本工具提交新版本。',
    promptSnippet:
      'propose_plan(goal, steps, scope, verification) — 改文件前提交方案等用户批准（批准前 write/edit 不可用）',
    parameters: Type.Object({
      goal: Type.String({ description: '一句话目标：这次要把什么事做成' }),
      steps: Type.Array(Type.String(), {
        description: '按执行顺序排列的步骤，每条一句，不要写成实现细节的长篇',
      }),
      scope: Type.Array(Type.String(), {
        description: '预计涉及的文件、目录或模块；不确定时写最保守的范围',
      }),
      verification: Type.Array(Type.String(), {
        description: '怎么验证做完且没改坏：命令（如 bun run test）或检查项',
      }),
      risks: Type.Optional(
        Type.Array(Type.String(), { description: '主要风险与回滚方式；没有就省略' }),
      ),
    }),
    async execute(_toolCallId, params) {
      const plan = normalizePlan(params)
      if (!plan) return result('方案不完整：goal 与 steps 不能为空。', { approved: false }, true)

      if (!options.required()) {
        return result(
          '本会话不要求方案审批，直接执行即可（危险命令仍会单独询问）。',
          { approved: true, skipped: true },
        )
      }

      let answer: PlanAnswer
      try {
        answer = await options.request(plan)
      } catch (error) {
        return result(
          `方案审批没能完成：${error instanceof Error ? error.message : String(error)}。` +
            '这不代表已批准；请如实告诉用户，不要继续改文件。',
          { approved: false },
          true,
        )
      }

      if (answer.decision === 'approve' || answer.decision === 'skip-session') {
        if (answer.planId) options.onApproved(answer.planId)
        return result(
          answer.decision === 'skip-session'
            ? '用户选择本会话不再要求方案，已放行。按你的计划继续。'
            : '方案已批准，按计划执行。执行中若发现计划要明显变化，先说明原因再改动。',
          { approved: true, ...(answer.planId ? { planId: answer.planId } : {}) },
        )
      }

      // A rejection is a normal steer, not an error: return the feedback so the
      // model revises and proposes again instead of retrying the same write.
      const reason =
        answer.source === 'timeout'
          ? '用户没有在时限内回应，视为未批准。'
          : answer.source === 'cancelled'
            ? '这一轮被中断，方案没有获批。'
            : '用户没有批准这份方案。'
      const feedback = answer.feedback?.trim()
      return result(
        `${reason}${feedback ? `用户的意见：${feedback}` : ''}\n\n` +
          '不要在这一步改文件。按意见调整方案后再次调用 propose_plan，或先用 ask_user 问清缺失信息。',
        { approved: false },
      )
    },
  })
}

/**
 * Normalize model-supplied plan fields.
 *
 * The model can emit empty strings or wildly long arrays; the dialog is not the
 * place to discover that. Bounds match what the broker records in the log.
 */
function normalizePlan(params: unknown): ProposedPlan | null {
  const record = (params ?? {}) as {
    goal?: unknown
    steps?: unknown
    scope?: unknown
    verification?: unknown
    risks?: unknown
  }
  const goal = typeof record.goal === 'string' ? record.goal.trim().slice(0, 500) : ''
  const list = (value: unknown, limit: number, maxChars: number): string[] =>
    Array.isArray(value)
      ? value
          .filter((item): item is string => typeof item === 'string')
          .map((item) => item.trim().slice(0, maxChars))
          .filter((item) => item.length > 0)
          .slice(0, limit)
      : []

  const steps = list(record.steps, 20, 300)
  if (!goal || steps.length === 0) return null

  return {
    goal,
    steps,
    scope: list(record.scope, 20, 200),
    verification: list(record.verification, 10, 300),
    ...(list(record.risks, 10, 300).length > 0 ? { risks: list(record.risks, 10, 300) } : {}),
  }
}
