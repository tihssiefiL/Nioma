/**
 * 交互答复的防重复提交闸门（模块级，不依赖 React 的 busy 状态）。
 *
 * 鼠标双击、键盘连续触发或异步 IPC 重复调用都可能在 React 重新渲染之前
 * 再次进入处理函数；这里按 `interactionId` 记住已发出的答复，命中的重复调用
 * 直接丢弃。主进程 broker 仍会做单次结算兜底（重复/迟到响应返回 false），
 * 两层互不替代。
 */

export interface InteractionReplyPayload {
  decision?: 'once' | 'session' | 'deny' | 'approve' | 'reject' | 'skip-session'
  feedback?: string
  answers?: string[][]
}

const inflight = new Set<string>()

/** 占用一条交互的提交资格：已有在途/已成功的提交时返回 false。 */
export function beginInteractionSubmit(interactionId: string): boolean {
  if (inflight.has(interactionId)) return false
  inflight.add(interactionId)
  return true
}

/**
 * 发出答复。传输失败或 broker 拒绝（返回 false）会释放闸门以便重试；
 * 成功时保留占用，直到请求从待处理列表移除时由 forget 释放。
 */
export async function sendInteractionReply(
  interactionId: string,
  payload: InteractionReplyPayload,
): Promise<boolean> {
  try {
    const ok = await window.nioma.agent.respond(interactionId, payload)
    if (!ok) inflight.delete(interactionId)
    return ok
  } catch (error) {
    inflight.delete(interactionId)
    throw error
  }
}

/** 请求已从待处理列表移除（本地成功、远程处理或取消）时释放。 */
export function forgetInteractionSubmit(interactionId: string): void {
  inflight.delete(interactionId)
}

export function isInteractionSubmitting(interactionId: string): boolean {
  return inflight.has(interactionId)
}

export function clearInteractionSubmits(): void {
  inflight.clear()
}
