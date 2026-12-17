/**
 * 终端宿主（utilityProcess）入口：管理多个 PTY 的独立进程。
 *
 * 只接受主进程通过 MessageChannelMain 发来的请求；渲染层永远接触不到这里。
 * 握手时核对 protocolVersion 与 bootId；每次回包和事件都带 bootId，主进程据此
 * 丢弃旧宿主、旧页面和已释放实例的迟到消息。
 *
 * node-pty 是原生模块，延迟到第一次真正需要时才加载：它加载失败只让终端不可用，
 * 不会拖垮主进程或 Agent。加载期间按 ID 记录进行中的创建：收到关闭立即标记取消，
 * 加载完成后再查标记，避免 manager 尚未建立就提前返回关闭成功。
 */
import {
  createTerminalRuntimeEvent,
  createTerminalRuntimeResponse,
  isTerminalRuntimeRequest,
  isValidCols,
  isValidRows,
  TERMINAL_LIMITS,
  TERMINAL_RUNTIME_PROTOCOL_VERSION,
  type TerminalCloseResult,
  type TerminalEvent,
  type TerminalRuntimeRequest,
  type TerminalSpawnInput,
} from '@nioma/protocol'
import { PtyManager, type PtyHandle } from './terminal/pty-manager'

interface BootstrapMessage {
  type: 'bootstrap'
  bootId: string
}

interface PendingSpawn {
  canceled: boolean
  /** 本次 spawn 处理结束（响应已发或决定跳过）时 resolve。 */
  done: Promise<void>
  settle: () => void
}

type NodePtyModule = typeof import('node-pty')

let port: Electron.MessagePortMain | null = null
let bootId = ''
let manager: PtyManager | null = null
let nodePty: NodePtyModule | null = null
const pendingSpawns = new Map<string, PendingSpawn>()

function post(value: unknown): void {
  port?.postMessage(value)
}

function emitEvent(event: TerminalEvent): void {
  if (!bootId) return
  post(createTerminalRuntimeEvent(bootId, event))
}

async function loadNodePty(): Promise<NodePtyModule> {
  if (nodePty) return nodePty
  nodePty = await import('node-pty')
  return nodePty
}

function spawnWithNodePty(module: NodePtyModule, input: TerminalSpawnInput): PtyHandle {
  const proc = module.spawn(input.file, input.args, {
    name: 'xterm-256color',
    cols: input.cols,
    rows: input.rows,
    cwd: input.cwd,
    env: input.env,
  })
  // node-pty 的 IPty 与 PtyHandle 形状一致；这里只收窄到宿主用到的成员。
  return proc as unknown as PtyHandle
}

async function ensureManager(): Promise<PtyManager> {
  const module = await loadNodePty()
  if (!manager) {
    manager = new PtyManager({
      emit: emitEvent,
      spawn: (input) => spawnWithNodePty(module, input),
    })
  }
  return manager
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function handleRequest(request: TerminalRuntimeRequest): Promise<void> {
  const respond = (
    ok: boolean,
    result?: unknown,
    error?: { code: string; message: string },
  ): void => {
    post(createTerminalRuntimeResponse(bootId, request.id, ok, result, error))
  }

  switch (request.method) {
    case 'handshake': {
      const payload = request.payload
      if (payload.protocolVersion !== TERMINAL_RUNTIME_PROTOCOL_VERSION) {
        respond(false, undefined, {
          code: 'TERMINAL_START_FAILED',
          message: `协议版本不匹配：宿主 ${TERMINAL_RUNTIME_PROTOCOL_VERSION}，主进程 ${payload.protocolVersion}`,
        })
        return
      }
      if (payload.bootId !== bootId) {
        respond(false, undefined, {
          code: 'TERMINAL_START_FAILED',
          message: '宿主代次不匹配',
        })
        return
      }
      respond(true, {
        protocolVersion: TERMINAL_RUNTIME_PROTOCOL_VERSION,
        bootId,
        pid: process.pid,
      })
      return
    }

    case 'spawn': {
      const input = request.payload
      if (!input || typeof input.id !== 'string' || typeof input.file !== 'string') {
        respond(false, undefined, { code: 'TERMINAL_START_FAILED', message: '无效的启动参数' })
        return
      }
      if (!Array.isArray(input.args) || typeof input.cwd !== 'string') {
        respond(false, undefined, { code: 'TERMINAL_START_FAILED', message: '无效的启动参数' })
        return
      }
      if (pendingSpawns.has(input.id) || manager?.has(input.id)) {
        respond(false, undefined, { code: 'TERMINAL_START_FAILED', message: '该终端已存在' })
        return
      }

      let settle!: () => void
      const done = new Promise<void>((resolve) => {
        settle = resolve
      })
      const pending: PendingSpawn = { canceled: false, done, settle }
      pendingSpawns.set(input.id, pending)
      try {
        let mgr: PtyManager
        try {
          mgr = await ensureManager()
        } catch (error) {
          // 原生模块加载失败：明确区分「环境不可用」与「启动失败」。
          respond(false, undefined, {
            code: 'TERMINAL_UNAVAILABLE',
            message: `无法加载终端原生组件：${errorDetail(error)}`,
          })
          return
        }
        // 加载期间收到关闭：不创建 PTY，明确告知未创建。
        if (pending.canceled) {
          respond(true, { accepted: false, canceled: true })
          return
        }
        try {
          const created = mgr.spawn(input)
          if (!created) {
            respond(false, undefined, { code: 'TERMINAL_START_FAILED', message: '该终端已存在' })
            return
          }
          respond(true, { accepted: true, pid: created.pid })
        } catch (error) {
          respond(false, undefined, {
            code: 'TERMINAL_START_FAILED',
            message: errorDetail(error),
          })
        }
      } finally {
        pendingSpawns.delete(input.id)
        pending.settle()
      }
      return
    }

    case 'write': {
      const { id, data } = request.payload
      if (!manager || typeof data !== 'string') {
        respond(false, undefined, { code: 'TERMINAL_CLOSED', message: '终端不可用' })
        return
      }
      const result = manager.write(id, data)
      if (result.accepted) respond(true, { accepted: true })
      else {
        respond(false, undefined, {
          code: result.reason ?? 'TERMINAL_CLOSED',
          message: result.reason === 'TERMINAL_INPUT_LIMIT' ? '输入超过上限' : '终端已结束',
        })
      }
      return
    }

    case 'resize': {
      const { id, cols, rows } = request.payload
      if (!manager || !isValidCols(cols) || !isValidRows(rows)) {
        respond(true, { accepted: false })
        return
      }
      respond(true, { accepted: manager.resize(id, cols, rows) })
      return
    }

    case 'ack': {
      const { id, seq } = request.payload
      const ok = manager ? manager.ack(id, seq) : false
      respond(true, { accepted: ok })
      return
    }

    case 'close': {
      const { id } = request.payload
      const pending = pendingSpawns.get(id)
      if (pending) {
        // 创建尚未落定：先标记取消，等本次 spawn 处理完成再决定是否需要清理。
        pending.canceled = true
        await pending.done
      }
      if (!manager) {
        respond(true, { released: true })
        return
      }
      const result: TerminalCloseResult = await manager.close(id)
      respond(true, result)
      return
    }

    case 'shutdown': {
      for (const pending of pendingSpawns.values()) pending.canceled = true
      if (pendingSpawns.size > 0) {
        await Promise.race([
          Promise.all([...pendingSpawns.values()].map((pending) => pending.done)),
          new Promise((resolve) => setTimeout(resolve, TERMINAL_LIMITS.hostCloseBudgetMs)),
        ])
      }
      if (manager) {
        await Promise.race([
          manager.closeAll(),
          new Promise((resolve) => setTimeout(resolve, TERMINAL_LIMITS.hostCloseBudgetMs)),
        ])
      }
      respond(true, { ok: true })
      setTimeout(() => process.exit(0), 10)
      return
    }
  }
}

process.parentPort.on('message', (event: Electron.MessageEvent) => {
  const data = event.data as BootstrapMessage | undefined
  if (data?.type !== 'bootstrap') return

  const nextPort = event.ports[0]
  if (!nextPort) return

  bootId = data.bootId
  port = nextPort
  nextPort.on('message', (messageEvent: Electron.MessageEvent) => {
    const value: unknown = messageEvent.data
    if (!isTerminalRuntimeRequest(value)) return
    void handleRequest(value).catch((error: unknown) => {
      post(
        createTerminalRuntimeResponse(bootId, value.id, false, undefined, {
          code: 'TERMINAL_START_FAILED',
          message: errorDetail(error),
        }),
      )
    })
  })
  nextPort.start()
})
