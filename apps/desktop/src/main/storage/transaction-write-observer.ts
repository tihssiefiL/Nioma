/**
 * 事务写入观察器（第二十九轮：显式事务能力上下文）。
 *
 * 迁移事务的文件归属必须来自「本事务实际发起并授权的写入」，而不是进程级全局监听器：
 * - 每个迁移事务创建唯一的事务写入上下文（`TransactionWriteContext`），并**显式**
 *   传入本事务专属存储实例与直接写入原语；
 * - 底层写入在**成功提交**后调用 `notifyWriteCommitted(absPath, writeContext)`，只向
 *   传入的事务上下文报告；没有上下文（正式默认存储、其他业务实例、外部独立任务）时
 *   为空操作，绝不猜测归属；
 * - 不再存在进程级 `activeListener` / `pauseDepth` / 监听器安装栈：不同事务并发、
 *   嵌套安装顺序、取消与异常退出互不影响；
 * - 事务结束后上下文关闭，之后任何延迟异步写入即使仍持有上下文也不会被认领；
 * - 归属回调异常被吞掉，绝不破坏写入路径本身（缺失归属按未知文件安全保留）。
 */
import { resolve } from 'node:path'

export interface TransactionWriteContext {
  /** 创建该上下文的事务标识（仅用于诊断，不参与归属判定）。 */
  readonly transactionId: string
  /** 报告一次本事务已提交的写入；上下文关闭后为空操作。 */
  reportCommittedWrite(absPath: string): void
  /** 事务结束（成功/取消/失败）后关闭上下文。 */
  close(): void
  /** 是否仍处于活动事务中（诊断/测试用）。 */
  isActive(): boolean
}

/**
 * 创建事务级写入上下文能力对象。
 * 该对象是归属的唯一凭据：只有持有它并显式传入写入链路的调用才能登记归属。
 */
export function createTransactionWriteContext(options: {
  transactionId: string
  onCommittedWrite: (absPath: string) => void
}): TransactionWriteContext {
  let active = true
  const context: TransactionWriteContext = {
    transactionId: options.transactionId,
    reportCommittedWrite(absPath: string): void {
      if (!active) return
      try {
        options.onCommittedWrite(resolve(absPath))
      } catch {
        /* 归属记录失败不能破坏写入本身；缺失归属按「未知文件」安全保留 */
      }
    },
    close(): void {
      active = false
    },
    isActive(): boolean {
      return active
    },
  }
  return Object.freeze(context)
}

/** 存储层在写入成功提交后调用；只有显式传入的活动事务上下文会收到通知。 */
export function notifyWriteCommitted(
  absPath: string,
  writeContext?: TransactionWriteContext | null,
): void {
  if (!writeContext) return
  writeContext.reportCommittedWrite(absPath)
}
