/**
 * 事务写入观察器（第二十八轮）。
 *
 * 迁移事务的文件归属必须来自「实际写入操作」，而不是目录扫描：
 * - 底层存储组件在**成功提交写入**（原子 rename 完成 / 直接写入完成）后调用
 *   `notifyWriteCommitted(absPath)`；
 * - 观察器只负责把真实写入路径转交给当前活动的事务记录器（由迁移代码安装）；
 * - 没有任何活动事务/处于暂停（用户回调）时是空操作，不影响既有写入语义；
 * - 观察失败绝不破坏写入路径本身（异常被吞掉，归属缺失时清理阶段按未知文件保留）。
 */
import { resolve } from 'node:path'

export type WriteCommittedListener = (absPath: string) => void

let activeListener: WriteCommittedListener | null = null
let pauseDepth = 0

/** 存储层在写入成功提交后调用；路径为绝对或相对路径，统一 resolve 后转交。 */
export function notifyWriteCommitted(absPath: string): void {
  if (pauseDepth > 0 || !activeListener) return
  try {
    activeListener(resolve(absPath))
  } catch {
    /* 归属记录失败不能破坏写入本身；缺失归属按「未知文件」安全保留 */
  }
}

/** 安装事务写入观察器；返回恢复函数（支持嵌套）。 */
export function installWriteObserver(listener: WriteCommittedListener): () => void {
  const previous = activeListener
  activeListener = listener
  let restored = false
  return () => {
    if (restored) return
    restored = true
    activeListener = previous
  }
}

/**
 * 暂停观察：执行用户提供的外部回调（进度通知、取消令牌等）时，
 * 回调内部产生的无关写入绝不能被误记为本事务写入。
 */
export function pauseWriteObservation<T>(fn: () => T): T {
  pauseDepth += 1
  try {
    return fn()
  } finally {
    pauseDepth -= 1
  }
}
