import { parentPort } from 'node:worker_threads'
import { SearchIndexEngine } from './engine'
import type { MainToWorker, WorkerToMain } from './messages'
import { createWorkerRuntime } from './runtime'
import { createSearchSourceFromInit } from './encrypted-source'

/**
 * 搜索索引导出 worker 入口（electron-vite 主进程独立入口 `search-index-worker`）。
 *
 * 独占加密索引库连接：唯一持有密钥与数据库句柄的线程。主进程只通过消息
 * 发请求；密钥经 init/rebuild 消息传入（structured clone），不落盘、不写日志。
 */

if (!parentPort) {
  throw new Error('search-index-worker 必须在 worker 线程中运行')
}

const port = parentPort

const runtime = createWorkerRuntime({
  createEngine: (init) => {
    const sessionSource = createSearchSourceFromInit(init)
    return new SearchIndexEngine({
      dbPath: init.dbPath,
      sessionsDir: init.sessionsDir,
      ledgerPath: init.ledgerPath,
      key: init.key,
      keyId: init.keyId,
      ...(init.batchLimits ? { batchLimits: init.batchLimits } : {}),
      ...(sessionSource ? { sessionSource } : {}),
    })
  },
  post: (message: WorkerToMain) => {
    port.postMessage(message)
  },
  onShutdown: () => {
    port.close()
  },
})

port.on('message', (message: MainToWorker) => {
  runtime.handle(message)
})
