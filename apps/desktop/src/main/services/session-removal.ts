import { collectChildSessionIds, type SessionRemoveResult } from '@nioma/protocol'
import type { ProjectSessionStore } from './project-session-store'

/**
 * 删除会话（级联删除子会话）。
 *
 * 需求分析的主对话名下挂着一批真实子会话：每位专家的评估记录、每个实施任务的
 * 执行记录。只删主会话会留下一堆「父会话已经不在」的孤儿行——它们没有缩进、
 * 看不出属于谁，却还占着列表位置，点进去也只有半截上下文。所以删除必须连
 * 子会话一起删。
 *
 * 两条拒绝理由都是为了避免「删掉记录但工作还在跑」：
 *
 * - **级联时树里有会话在跑**：删索引不会停运行。跑完的子会话会继续往已删会话
 *   的日志里写，协调者还会按已删的计划再派新子会话，界面随即出现挂在不存在的
 *   主会话下的新行。所以先让用户停掉或等结束。
 * - **这次需求分析还在生成或派发中**：分析链路上的后台任务在等待模型返回，
 *   期间删掉主会话，结果回来仍会落库并推送变更。
 *
 * 单会话删除（没有子会话）沿用旧语义：只删索引、不拦运行，用户可以随时清掉
 * 一条不想再看的对话。
 */
export interface SessionRemovalDeps {
  store: ProjectSessionStore
  /** 会话是否有 run 在跑（含子会话运行的 run）。 */
  isRunning?: (sessionId: string) => boolean
  /** 这次需求分析是否有排队/进行中的后台任务（评估、生成计划、派发波次）。 */
  analysisBusy?: (sessionId: string) => boolean
  /** 每个被删会话的运行时清理：会话级授权、隐藏页面等。 */
  cleanup?: (sessionId: string) => void
}

export function removeSessionWithChildren(
  deps: SessionRemovalDeps,
  sessionId: string,
): SessionRemoveResult {
  if (!deps.store.getSession(sessionId)) return { removed: [] }
  if (deps.analysisBusy?.(sessionId) === true) {
    throw new Error('这次需求分析还在生成或派发中，先在分析页取消或等它结束后再移除')
  }

  const removed = [sessionId, ...collectChildSessionIds(deps.store.listAllSessions(), sessionId)]

  if (removed.length > 1 && deps.isRunning) {
    const isRunning = deps.isRunning
    const running = removed.filter((id) => isRunning(id))
    if (running.length > 0) {
      throw new Error(`还有 ${running.length} 个会话在运行，先停止或等它们结束后再移除`)
    }
  }

  deps.store.removeSessions(removed)
  for (const id of removed) deps.cleanup?.(id)
  return { removed }
}
