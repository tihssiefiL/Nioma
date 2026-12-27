/**
 * 备份/恢复后台任务 worker 入口（Electron utilityProcess 或独立子进程）。
 *
 * - Electron utilityProcess：主进程通过 MessageChannelMain bootstrap 传入消息端口，
 *   口令/测试根密钥只在私有端口接收，不回传、不写日志；
 * - 独立子进程（测试/基准）：stdin/stdout 逐行 JSON 协议，用于验证主事件循环
 *   不被大容量导出/恢复阻塞。
 */
import { createInterface } from 'node:readline'
import type { MessagePortMain } from 'electron'
import {
  runBackupTaskRequest,
  type BackupTaskWorkerInbound,
  type BackupTaskWorkerOutbound,
} from '../main/storage/backup-task-worker'

type PostFn = (message: BackupTaskWorkerOutbound) => void

function handleMessage(message: unknown, post: PostFn): boolean {
  if (!message || typeof message !== 'object') return false
  const value = message as Partial<BackupTaskWorkerInbound>
  if (value.type !== 'run' || !value.taskId || !value.spec || !value.cancelFile) return false
  try {
    runBackupTaskRequest(
      {
        type: 'run',
        taskId: value.taskId,
        spec: value.spec,
        cancelFile: value.cancelFile,
      },
      post,
    )
  } catch (error) {
    post({
      type: 'done',
      taskId: value.taskId,
      ok: false,
      error: {
        code: 'BACKUP_TASK_WORKER_FAILED',
        message: error instanceof Error ? error.message.slice(0, 500) : '后台任务执行失败',
      },
    })
  }
  return true
}

const parentPort = (process as unknown as { parentPort?: { on: Function; postMessage: Function } })
  .parentPort

if (parentPort) {
  // Electron utilityProcess：等待 bootstrap 传入 MessagePortMain
  parentPort.on('message', (event: { data?: { type?: string }; ports?: MessagePortMain[] }) => {
    if (event.data?.type !== 'bootstrap') return
    const port = event.ports?.[0]
    if (!port) return
    const post: PostFn = (message) => {
      port.postMessage(message)
    }
    port.on('message', (messageEvent: { data?: unknown }) => {
      const handled = handleMessage(messageEvent.data, post)
      if (handled) {
        // 单个 worker 进程只执行一个任务；发送完成后退出释放资源。
        setTimeout(() => process.exit(0), 20)
      }
    })
    port.start()
  })
} else if (typeof process.send === 'function') {
  const post: PostFn = (message) => {
    process.send?.(message)
  }
  process.on('message', (message: unknown) => {
    if (handleMessage(message, post)) setTimeout(() => process.exit(0), 20)
  })
} else {
  // 独立子进程 / 测试：stdin/stdout 逐行 JSON
  const post: PostFn = (message) => {
    process.stdout.write(`${JSON.stringify(message)}\n`)
  }
  const rl = createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    let parsed: unknown
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return
    }
    if (handleMessage(parsed, post)) {
      setTimeout(() => process.exit(0), 10)
    }
  })
}
