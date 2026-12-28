/**
 * 第十八轮 P0：统一的会话调度资格判断。
 *
 * 队列自动派发、桌面/Remote 追加、直接发送新任务、继续/清空等入口都必须先问同一个
 * 判断，避免某一个入口（例如 append 直接调用 pump）绕过终态结算约束而在历史尚未
 * 落盘时提前启动下一次运行。
 *
 * 这里的「资格」只回答「当前能否开始一轮运行」，不执行任何副作用：
 * - settlement 未完成（settling / pending-recovery）时禁止自动派发与新任务启动，
 *   但队列仍可接收输入、可暂停/编辑/移除/清空；
 * - 不相关会话互不影响（判断按 sessionId 维度进行）。
 */

export type SessionSettlementState = 'idle' | 'settling' | 'pending-recovery'

export type SessionDispatchState =
  | 'idle'
  | 'running'
  | 'settling'
  | 'pending-recovery'
  | 'paused'
  | 'stopped'
  | 'failed'
  | 'ready-for-next-turn'

export interface SessionDispatchInput {
  /** 该会话当前是否有运行中的轮次（主进程 active run 登记）。 */
  running: boolean
  /** 终态结算状态：历史未提交时为 settling / pending-recovery。 */
  settlement?: SessionSettlementState
  /** 队列是否被用户暂停。 */
  queuePaused?: boolean
  /** 上一轮终态（done / stopped / failed / interrupted）。 */
  lastStatus?: string
  /** 用户是否显式点了「继续」。 */
  resume?: boolean
}

export interface SessionDispatchDecision {
  state: SessionDispatchState
  /** 队列能否自动派发下一条。 */
  canAutoDispatch: boolean
  /** 用户显式发送新任务能否启动运行。 */
  canStartNewRun: boolean
  /** 阻塞时的可读原因（供界面展示与测试断言）；无阻塞时省略。 */
  reason?: string
  /** 稳定的原因码（不随文案调整）。 */
  code?: string
}

export const SETTLEMENT_BLOCK_MESSAGE =
  '上一轮对话历史尚未完成结算，正在等待补偿；期间不会启动下一次运行，可继续排队、编辑或取消排队项'

export function resolveSessionDispatch(input: SessionDispatchInput): SessionDispatchDecision {
  if (input.settlement === 'pending-recovery') {
    return {
      state: 'pending-recovery',
      canAutoDispatch: false,
      canStartNewRun: false,
      reason: SETTLEMENT_BLOCK_MESSAGE,
      code: 'settlement-pending-recovery',
    }
  }
  if (input.settlement === 'settling') {
    return {
      state: 'settling',
      canAutoDispatch: false,
      canStartNewRun: false,
      reason: '上一轮正在完成结算，稍候再继续',
      code: 'settlement-settling',
    }
  }
  if (input.running) {
    return { state: 'running', canAutoDispatch: false, canStartNewRun: true }
  }
  if (input.queuePaused) {
    return { state: 'paused', canAutoDispatch: false, canStartNewRun: true, reason: '队列已暂停', code: 'queue-paused' }
  }
  if (input.lastStatus !== 'done' && !input.resume) {
    if (input.lastStatus === 'stopped') {
      return { state: 'stopped', canAutoDispatch: false, canStartNewRun: true, reason: '上一轮已停止', code: 'last-stopped' }
    }
    if (input.lastStatus === 'failed' || input.lastStatus === 'interrupted') {
      return { state: 'failed', canAutoDispatch: false, canStartNewRun: true, reason: '上一轮失败，队列等待确认', code: 'last-failed' }
    }
    return { state: 'idle', canAutoDispatch: false, canStartNewRun: true, reason: '队列需用户显式继续', code: 'needs-resume' }
  }
  return {
    state: input.lastStatus === 'done' ? 'ready-for-next-turn' : 'idle',
    canAutoDispatch: input.lastStatus === 'done' || input.resume === true,
    canStartNewRun: true,
  }
}

/** 直接发送新任务（桌面 SEND / Remote send）的阻塞原因。 */
export function sessionSendBlockReason(settlement: SessionSettlementState): string | undefined {
  const decision = resolveSessionDispatch({ running: false, settlement })
  return decision.canStartNewRun ? undefined : decision.reason
}
