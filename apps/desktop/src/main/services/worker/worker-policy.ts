import type {
  ApprovalAnswer,
  AskUserAnswer,
  HostRequest,
  PlanAnswer,
  WorkerApprovalPolicy,
  WorkerConfig,
  WorkerInteractionPolicy,
} from '@nioma/protocol'
import { assessCommand } from '../command-policy'

export interface WorkerPolicyDecision {
  answer: ApprovalAnswer | AskUserAnswer | PlanAnswer
}

/**
 * 外部任务的执行审批策略（三档）：
 *
 * - `manual`：不接管，所有交互照常弹层等用户；
 * - `restricted_auto`（默认）：授权范围内的低风险动作自动放行——
 *   执行方案直接批准、Agent 提问按「用户跳过」回答（无人可问）、
 *   命令风险评级为 allow 的命令自动批准；其余（高风险命令、授权目录外写入）仍弹层，
 *   任务状态转为 waiting_approval，由用户在 Nioma 里裁决；
 * - `full_auto`：由 WorkerService 对任务会话开启现有完全自动模式（不走这里）。
 *
 * 命令风险判定复用 `assessCommand`，不另造一套规则。
 *
 * 只接管外部任务会话（`isWorkerSession` 为真）：同一个策略不能套到用户自己的会话上，
 * 否则 `ask_user` 会被静默记成「用户跳过」，桌面与手机都不会弹询问。
 */
export function createWorkerInteractionPolicy(
  policy: WorkerApprovalPolicy,
  getWorkspaceRoots: (sessionId: string) => string[],
  isWorkerSession: (sessionId: string) => boolean,
  interactionPolicy?: WorkerInteractionPolicy,
): ((request: HostRequest) => WorkerPolicyDecision | null) | undefined {
  if (policy !== 'restricted_auto') return undefined

  return (request: HostRequest): WorkerPolicyDecision | null => {
    if (
      request.method !== 'approval' &&
      request.method !== 'askUser' &&
      request.method !== 'planApproval'
    ) {
      return null
    }
    if (!isWorkerSession(request.payload.sessionId)) return null
    if (request.method === 'planApproval') {
      // controller 策略下由已授权外部控制端审批方案。
      if (interactionPolicy === 'controller') return null
      return { answer: { decision: 'approve', source: 'auto' } satisfies PlanAnswer }
    }
    if (request.method === 'askUser') {
      // local / controller 交给对应端处理；auto_skip 或旧配置沿用兼容逻辑跳过。
      if (interactionPolicy === 'local' || interactionPolicy === 'controller') return null
      return { answer: { answers: [], source: 'auto' } satisfies AskUserAnswer }
    }
    if (request.method === 'approval') {
      const { payload } = request
      // 授权目录之外的写入属于扩大边界，必须由人确认。
      if (payload.rule.id === 'sandbox-write-scope') return null
      const assessment = assessCommand(payload.command, {
        cwd: payload.cwd,
        workspaceRoots: getWorkspaceRoots(payload.sessionId),
      })
      if (assessment.verdict === 'allow') {
        return { answer: { decision: 'once', source: 'auto' } satisfies ApprovalAnswer }
      }
      return null
    }
    return null
  }
}

/** 按权限配置收窄工具集合（只做 deny，不放宽默认集合）。 */
export function workerToolDenyList(config: WorkerConfig, mode: 'write' | 'readonly'): string[] {
  const deny: string[] = []
  const readonly = mode === 'readonly' || !config.allowFileWrite
  if (readonly) {
    deny.push('write', 'edit', 'bash', 'bash_background', 'shell_run', 'shell_reset')
  } else if (!config.allowCommands) {
    deny.push('bash', 'bash_background', 'shell_run', 'shell_reset')
  }
  return deny
}
