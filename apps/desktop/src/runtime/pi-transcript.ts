/**
 * 第二十轮：runtime 侧的 Pi 会话 transcript 抽象。
 *
 * 明文模式保持第十九轮之前的文件型行为完全不变；隔离实验加密模式改用
 * `SessionManager.inMemory` + Nioma 加密追加存储（pi-session-encryption.ts）。
 *
 * 关键不变量：
 * - 加密模式下令牌失败必须 fail-closed：启动门禁 blocked、密钥不可用、记录
 *   损坏/缺失/截断都显式抛错，绝不写明文 JSONL、不静默创建空会话；
 * - 每一批新 entry 都以增量追加（不重写历史）；回合结束前执行 commit
 *   （checkpoint + fsync + marker 锚点），成功后才允许上层报告本轮成功；
 * - 崩溃恢复：修复未提交的尾部不完整帧；已提交记录缺失/被截断则拒绝继续；
 * - 未完成的工具调用不会自动重放：恢复时只在会话上下文补齐一条 `isError`
 *   的合成 toolResult（“结果未知，未自动重试”），保持 assistant/toolCall 与
 *   toolResult 配对而不产生副作用。
 */
import type { AgentSession, SessionEntry, SessionHeader, SessionManager } from '@earendil-works/pi-coding-agent'
import { describeError, type ErrorCode } from '@nioma/protocol'
import { existsSync } from 'node:fs'
import { mkdirSync } from 'node:fs'
import { getConfigDir } from '../main/config-paths'
import {
  openPiSessionManager,
  piSessionDir,
  piSessionRoot,
  recordedPiSession,
  recordPiSession,
} from '../main/services/pi-session-store'
import {
  EncryptedPiTranscriptStore,
  PiTranscriptError,
  resolvePiSessionEncryption,
  type EncryptedPiTranscriptWriter,
  type LoadedPiTranscript,
  type PiSessionEncryptionConfig,
  type PiTranscriptEntry,
  type PiTranscriptHeader,
} from '../main/storage/pi-session-encryption'

/** 只依赖 Pi 包中这几个静态工厂，便于测试注入与类型约束。 */
export interface PiRuntimeModule {
  SessionManager: {
    inMemory(
      cwd?: string,
      options?: { id?: string; parentSession?: string },
      entries?: unknown[],
    ): SessionManager
    open(path: string, sessionDir?: string, cwdOverride?: string): SessionManager
    create(cwd: string, sessionDir?: string): SessionManager
  }
}

export interface PiTranscriptManagerLike extends SessionManager {}

interface SessionEventLike {
  type: string
  [key: string]: unknown
}

interface AgentSessionLike {
  subscribe(listener: (event: SessionEventLike) => void): () => void
  abort(...args: unknown[]): unknown
}

export interface ToolRecoveryResult {
  syntheticResults: number
  calls: Array<{ id: string; name: string }>
}

export interface PiTranscriptRunHandle {
  mode: 'plaintext' | 'encrypted'
  manager: SessionManager
  sessionFile: string | undefined
  readonly failure: PiTranscriptError | null
  attachSession(session: AgentSession): void
  /**
   * 恢复未完成的工具调用。必须在应用完续接分支（rewind / piStartLeafId）之后、
   * 创建 AgentSession 之前调用。返回补写的合成结果明细。
   */
  recoverUnfinishedTools(): ToolRecoveryResult
  syncNow(): void
  /** 同步并提交本轮确认点；失败抛 PiTranscriptError（上层不得报告成功）。 */
  flushTurn(): void
  /** 释放句柄（不抛错）；明文模式在此记录 Pi 文件指针。 */
  closeQuietly(): void
}

export function describeTranscriptError(error: unknown): string {
  if (error instanceof PiTranscriptError) {
    const detail = error.causeCode ? `${error.detail}；原因 ${error.causeCode}` : error.detail
    return describeError(error.code as ErrorCode, detail)
  }
  return error instanceof Error ? error.message : String(error)
}

function blockedError(config: PiSessionEncryptionConfig): PiTranscriptError {
  return new PiTranscriptError(
    'PI_TRANSCRIPT_MODE_BLOCKED',
    `${config.reason ?? '加密存储门禁阻塞'}（${config.code ?? config.decision ?? 'BLOCKED'}）`,
    { ...(config.code ? { causeCode: config.code } : {}) },
  )
}

let cachedConfig: { key: string; config: PiSessionEncryptionConfig } | undefined

/** 运行时解析当前进程的 Pi 会话加密模式（env/configDir 变化时重新解析）。 */
export function runtimePiTranscriptConfig(): PiSessionEncryptionConfig {
  const env = process.env
  const configDir = getConfigDir()
  const key = [
    configDir,
    env.NIOMA_HOME ?? '',
    env.NIOMA_ENCRYPTION_EXPERIMENT ?? '',
    env.NIOMA_ENCRYPTION_EXPERIMENT_MODE ?? '',
    env.NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY ?? '',
  ].join('|')
  if (!cachedConfig || cachedConfig.key !== key) {
    cachedConfig = {
      key,
      config: resolvePiSessionEncryption({ env, configDir }),
    }
  }
  return cachedConfig.config
}

function encryptedStore(config: PiSessionEncryptionConfig): EncryptedPiTranscriptStore {
  if (config.mode !== 'encrypted' || !config.provider) {
    throw blockedError(config)
  }
  return new EncryptedPiTranscriptStore({
    rootDir: config.rootDir,
    provider: config.provider,
  })
}

function entryOf(value: unknown): PiTranscriptEntry {
  return value as PiTranscriptEntry
}

function hasConversation(entries: readonly unknown[]): boolean {
  return entries.some((entry) => {
    const record = entry as { type?: string; message?: { role?: string } }
    return (
      record.type === 'message' &&
      (record.message?.role === 'user' || record.message?.role === 'assistant')
    )
  })
}

function collectNewEntries(manager: SessionManager, delta: number): PiTranscriptEntry[] {
  const out: PiTranscriptEntry[] = []
  let id = manager.getLeafId()
  while (id && out.length < delta) {
    const entry = manager.getEntry(id)
    if (!entry) break
    out.push(entryOf(entry))
    id = entry.parentId
  }
  if (out.length !== delta) {
    throw new PiTranscriptError(
      'PI_TRANSCRIPT_CORRUPT',
      `无法从当前分支收集到 ${delta} 条新记录（实际 ${out.length} 条）`,
    )
  }
  out.reverse()
  return out
}

/**
 * 补齐未完成的工具调用（不改写历史、不重放工具）。返回补写数量与明细。
 * 只检查当前活动上下文（尊重压缩边界）：被压缩掉的历史不参与判断。
 */
export function recoverPendingToolCalls(manager: SessionManager): ToolRecoveryResult {
  const entries =
    typeof manager.buildContextEntries === 'function'
      ? manager.buildContextEntries()
      : manager.getBranch()
  const calls = new Map<string, { id: string; name: string }>()
  const resolved = new Set<string>()
  for (const entry of entries) {
    if ((entry as { type?: string }).type !== 'message') continue
    const message = (entry as { message?: Record<string, unknown> }).message
    if (!message) continue
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content as Array<Record<string, unknown>>) {
        if (
          part &&
          part.type === 'toolCall' &&
          typeof part.id === 'string' &&
          typeof part.name === 'string'
        ) {
          calls.set(part.id, { id: part.id, name: part.name })
        }
      }
    } else if (message.role === 'toolResult' && typeof message.toolCallId === 'string') {
      resolved.add(message.toolCallId)
    }
  }
  const pending = [...calls.values()].filter((call) => !resolved.has(call.id))
  for (const call of pending) {
    manager.appendMessage({
      role: 'toolResult',
      toolCallId: call.id,
      toolName: call.name,
      content: [
        {
          type: 'text',
          text: '工具调用在应用异常退出或进程中断时未完成，结果未知。系统不会自动重新执行该工具；请先检查实际状态后再决定是否重试。',
        },
      ],
      isError: true,
      timestamp: Date.now(),
    } as never)
  }
  return { syntheticResults: pending.length, calls: pending }
}

/** 打开本轮运行使用的 Pi 会话（明文文件或加密内存会话）。 */
export function openPiTranscriptRun(options: {
  pi: PiRuntimeModule
  sessionId: string
  cwd: string
  config?: PiSessionEncryptionConfig
}): PiTranscriptRunHandle {
  const config = options.config ?? runtimePiTranscriptConfig()
  if (config.mode === 'blocked') throw blockedError(config)
  if (config.mode === 'plaintext') return openPlaintextRun(options)
  return openEncryptedRun(options, config)
}

function openPlaintextRun(options: {
  pi: PiRuntimeModule
  sessionId: string
  cwd: string
}): PiTranscriptRunHandle {
  const { pi, sessionId, cwd } = options
  const opened = openPiSessionManager(
    {
      open: (path, dir, cwdOverride) => pi.SessionManager.open(path, dir, cwdOverride) as never,
      create: (cwdLocal, dir) => pi.SessionManager.create(cwdLocal, dir) as never,
    },
    { root: piSessionRoot(), sessionId, cwd },
  )
  const manager = opened.manager as unknown as SessionManager
  const sessionFile = opened.file
  const handle: PiTranscriptRunHandle = {
    mode: 'plaintext',
    manager,
    sessionFile,
    failure: null,
    attachSession() {
      /* Pi 文件模式在每条消息 message_end 内同步落盘，无需额外同步 */
    },
    recoverUnfinishedTools() {
      return recoverPendingToolCalls(manager)
    },
    syncNow() {
      /* no-op */
    },
    flushTurn() {
      /* no-op */
    },
    closeQuietly() {
      // 只有 transcript 真的写入了磁盘才记录指针（与第十九轮之前一致）。
      if (sessionFile && existsSync(sessionFile)) {
        recordPiSession(piSessionRoot(), sessionId, sessionFile)
      }
    },
  }
  return handle
}

function openEncryptedRun(
  options: { pi: PiRuntimeModule; sessionId: string; cwd: string },
  config: PiSessionEncryptionConfig,
): PiTranscriptRunHandle {
  const { pi, sessionId, cwd } = options
  const store = encryptedStore(config)
  const inspection = store.inspect(sessionId)
  let writer: EncryptedPiTranscriptWriter | null = null
  let loaded: LoadedPiTranscript | null = null
  let manager: SessionManager
  if (inspection.presence === 'present') {
    writer = store.openExistingWriter(sessionId)
    loaded = writer.loaded
    if (!loaded) {
      try {
        writer.close()
      } catch {
        /* ignore */
      }
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '无法从加密会话记录恢复历史')
    }
    manager = pi.SessionManager.inMemory(cwd, undefined, [loaded.header, ...loaded.entries])
  } else if (inspection.presence === 'none' || inspection.presence === 'pending-empty') {
    manager = pi.SessionManager.inMemory(cwd)
  } else {
    // 让 store 给出与读取一致的明确错误码（缺失/损坏/不支持/不可用）
    store.readTranscript(sessionId)
    throw new PiTranscriptError(
      'PI_TRANSCRIPT_CORRUPT',
      inspection.reason ?? `无法打开加密会话记录（${inspection.presence}）`,
    )
  }
  let failure: PiTranscriptError | null = null
  let syncedCount = loaded ? loaded.entries.length : 0
  const headerId = manager.getHeader()?.id
  if (!headerId) {
    try {
      writer?.close()
    } catch {
      /* ignore */
    }
    throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', 'Pi 会话 header 缺少 id')
  }
  let activeSession: AgentSession | null = null
  let unsubscribe: (() => void) | null = null
  let closed = false
  let scheduled = false

  const toError = (error: unknown): PiTranscriptError => {
    if (error instanceof PiTranscriptError) return error
    return new PiTranscriptError(
      'PI_TRANSCRIPT_WRITE_FAILED',
      error instanceof Error ? error.message : String(error),
    )
  }

  const recordFailure = (error: unknown): void => {
    const mapped = toError(error)
    if (!failure) failure = mapped
    try {
      activeSession?.abort()
    } catch {
      /* ignore */
    }
  }

  const syncNow = (): void => {
    if (closed) return
    if (failure) throw failure
    const header = manager.getHeader()
    if (!header || header.id !== headerId) {
      throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', 'Pi 会话 header 在运行中被替换')
    }
    const count = manager.getEntryCount()
    if (count < syncedCount) {
      throw new PiTranscriptError(
        'PI_TRANSCRIPT_CORRUPT',
        `Pi 会话 entry 数量回退（已同步 ${syncedCount}，当前 ${count}）`,
      )
    }
    if (!writer) {
      if (count === 0) return
      const entries = manager.getEntries()
      if (!hasConversation(entries)) return
      const created = store.createWriter(sessionId)
      writer = created
      created.appendHeader(header as unknown as PiTranscriptHeader)
      created.appendEntries(entries.map(entryOf))
      // 首次落盘即激活 marker 并立即可恢复（避免 pending 状态被误当新会话）。
      created.commit(manager.getLeafId())
      syncedCount = entries.length
      return
    }
    if (count === syncedCount) return
    const delta = count - syncedCount
    const newEntries = collectNewEntries(manager, delta)
    writer.appendEntries(newEntries)
    syncedCount = count
  }

  const schedule = (): void => {
    if (scheduled || closed || failure) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (closed) return
      try {
        syncNow()
      } catch (error) {
        recordFailure(error)
      }
    })
  }

  return {
    mode: 'encrypted',
    manager,
    sessionFile: undefined,
    get failure() {
      return failure
    },
    attachSession(session: AgentSession) {
      activeSession = session
      // 任何会话事件后都安排一次微任务同步：message_end 的监听在 Pi 追加 entry
      // 之前触发，但微任务在当前同步调用栈（含 appendMessage）结束后才执行，
      // 因此总能收集到刚追加的记录；其他事件单独覆盖 setup/压缩等路径。
      unsubscribe = session.subscribe(() => schedule())
    },
    recoverUnfinishedTools() {
      const result = recoverPendingToolCalls(manager)
      if (result.syntheticResults > 0) {
        if (!writer) {
          // 还没有落盘记录（未开始对话）时不会有未完成调用；防御性同步/提交
        }
        syncNow()
        if (writer) (writer as EncryptedPiTranscriptWriter).commit(manager.getLeafId())
      }
      return result
    },
    syncNow,
    flushTurn() {
      if (failure) throw failure
      try {
        syncNow()
        if (writer) writer.commit(manager.getLeafId())
      } catch (error) {
        recordFailure(error)
        throw failure ?? toError(error)
      }
    },
    closeQuietly() {
      if (closed) return
      closed = true
      try {
        unsubscribe?.()
      } catch {
        /* ignore */
      }
      unsubscribe = null
      activeSession = null
      if (writer) {
        try {
          writer.close()
        } catch (error) {
          console.error(
            '[AgentRuntime] 关闭加密 Pi 会话记录失败：',
            error instanceof Error ? error.message : String(error),
          )
        }
      }
    },
  }
}

/** 读取上下文占用前的会话恢复（只读，不写回、不创建任何记录）。 */
export function openPiTranscriptForContext(options: {
  pi: PiRuntimeModule
  sessionId: string
  cwd: string
  config?: PiSessionEncryptionConfig
}): { manager: SessionManager; mode: 'plaintext' | 'encrypted'; close(): void } | null {
  const config = options.config ?? runtimePiTranscriptConfig()
  if (config.mode === 'blocked') throw blockedError(config)
  if (config.mode === 'plaintext') {
    const file = recordedPiSession(piSessionRoot(), options.sessionId)
    if (!file) return null
    const manager = options.pi.SessionManager.open(
      file,
      piSessionDir(piSessionRoot(), options.sessionId),
      options.cwd,
    )
    return { manager, mode: 'plaintext', close() {} }
  }
  const store = encryptedStore(config)
  const loaded = store.readTranscript(options.sessionId)
  if (!loaded) return null
  const manager = options.pi.SessionManager.inMemory(options.cwd, undefined, [
    loaded.header,
    ...loaded.entries,
  ])
  return { manager, mode: 'encrypted', close() {} }
}

export interface PiTranscriptCompactHandle {
  mode: 'plaintext' | 'encrypted'
  manager: SessionManager
  /** 压缩成功后持久化新增 entries 并提交；失败抛错（不得报告压缩成功）。 */
  commitAfterCompact(): void
  close(): void
}

/** 手动上下文压缩：明文沿用文件会话，加密使用内存会话并在成功后增量落盘。 */
export function openPiTranscriptForCompact(options: {
  pi: PiRuntimeModule
  sessionId: string
  cwd: string
  config?: PiSessionEncryptionConfig
}): PiTranscriptCompactHandle | null {
  const config = options.config ?? runtimePiTranscriptConfig()
  if (config.mode === 'blocked') throw blockedError(config)
  if (config.mode === 'plaintext') {
    const file = recordedPiSession(piSessionRoot(), options.sessionId)
    if (!file) return null
    const manager = options.pi.SessionManager.open(
      file,
      piSessionDir(piSessionRoot(), options.sessionId),
      options.cwd,
    )
    return { mode: 'plaintext', manager, commitAfterCompact() {}, close() {} }
  }
  const store = encryptedStore(config)
  const loaded = store.readTranscript(options.sessionId)
  if (!loaded) return null
  const manager = options.pi.SessionManager.inMemory(options.cwd, undefined, [
    loaded.header,
    ...loaded.entries,
  ])
  const baseCount = loaded.entries.length
  let writer: EncryptedPiTranscriptWriter | null = null
  return {
    mode: 'encrypted',
    manager,
    commitAfterCompact() {
      const entries = manager.getEntries().map(entryOf)
      if (entries.length < baseCount) {
        throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '压缩后 entry 数量异常减少')
      }
      const delta = entries.slice(baseCount)
      if (delta.length === 0) {
        throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '压缩未产生可持久化的新记录')
      }
      const opened = store.openExistingWriter(options.sessionId, loaded)
      writer = opened
      if (opened.loaded?.header.id !== loaded.header.id) {
        throw new PiTranscriptError('PI_TRANSCRIPT_CORRUPT', '会话 header 在压缩期间发生变化')
      }
      opened.appendEntries(delta)
      opened.commit(manager.getLeafId())
      opened.close()
      writer = null
    },
    close() {
      if (!writer) return
      try {
        writer.close()
      } catch {
        /* ignore */
      }
      writer = null
    },
  }
}

/**
 * 分叉会话记录。
 * - 明文：与原行为一致，由 Pi 文件模式 createBranchedSession 写新文件并记录指针；
 * - 加密：内存模式 createBranchedSession 返回 undefined，但会把管理器切换到分支
 *   路径并生成新 header；随后由 Nioma 写入目标会话的加密记录（不产生明文文件）。
 */
export function forkPiTranscript(options: {
  pi: PiRuntimeModule
  sessionId: string
  targetSessionId: string
  leafId?: string
  beforeIndex?: number
  cwd?: string
  config?: PiSessionEncryptionConfig
}): { file?: string; transcript?: 'encrypted' } {
  const config = options.config ?? runtimePiTranscriptConfig()
  if (config.mode === 'blocked') throw blockedError(config)
  if (config.mode === 'plaintext') {
    const root = piSessionRoot()
    const source = recordedPiSession(root, options.sessionId)
    if (!source) return {}
    const dir = piSessionDir(root, options.targetSessionId)
    mkdirSync(dir, { recursive: true })
    const manager = options.cwd
      ? options.pi.SessionManager.open(source, dir, options.cwd)
      : options.pi.SessionManager.open(source, dir)
    const leaf = resolveForkLeaf(manager, options)
    if (leaf === null) return {}
    if (!leaf) return {}
    const file = manager.createBranchedSession(leaf)
    if (!file) return {}
    recordPiSession(root, options.targetSessionId, file)
    return { file }
  }
  const store = encryptedStore(config)
  const loaded = store.readTranscript(options.sessionId)
  if (!loaded) return {}
  const manager = options.pi.SessionManager.inMemory(
    options.cwd ?? loaded.header.cwd,
    undefined,
    [loaded.header, ...loaded.entries],
  )
  const leaf = resolveForkLeaf(manager, options)
  if (leaf === null) return {}
  if (!leaf) return {}
  const branchedFile = manager.createBranchedSession(leaf)
  if (branchedFile) {
    // 防御：内存模式不应产生文件路径；若 SDK 行为变化则显式失败而不是写出明文。
    throw new PiTranscriptError(
      'PI_TRANSCRIPT_CORRUPT',
      `内存会话分叉意外返回了文件路径：${branchedFile}`,
    )
  }
  const header = manager.getHeader()
  const entries = manager.getEntries().map(entryOf)
  if (!header || entries.length === 0) return {}
  store.writeNewTranscript(options.targetSessionId, header as unknown as PiTranscriptHeader, entries)
  return { transcript: 'encrypted' }
}

function resolveForkLeaf(
  manager: SessionManager,
  target: { leafId?: string | null; beforeIndex?: number },
): string | null {
  if (target.beforeIndex !== undefined) {
    const users = manager
      .getEntries()
      .filter(
        (entry) =>
          entry.type === 'message' &&
          (entry as { message?: { role?: string } }).message?.role === 'user',
      )
    const owner = users[target.beforeIndex]
    return owner ? owner.parentId : manager.getLeafId()
  }
  if (target.leafId !== undefined) return target.leafId
  return manager.getLeafId()
}

export type { SessionEntry, SessionHeader }
