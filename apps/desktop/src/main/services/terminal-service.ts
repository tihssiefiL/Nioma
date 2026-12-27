import { terminalIssue } from './terminal-log'
/**
 * 项目内置终端的主进程服务：所有权、目录校验、配额、启动与回收。
 *
 * 渲染层只能提交 `projectId` 与可选的 `cwdRel`；绝对可执行路径、参数、环境
 * 和初始目录在这里解析，且只在内部 `spawn` 请求里出现。终端归项目所有，
 * 由当前主窗口（webContents）创建并持有。
 *
 * 状态机：reserved → starting → running → exited；启动/宿主失败 → failed；
 * 主动关闭 → closing → 释放。状态以宿主事件为准，请求响应只表示受理。
 *
 * 第二阶段约定：
 * - 同一 ID 只允许一次 spawn；重复 start 共享进行中的结果，取消后不返回启动成功；
 * - 关闭优先于迟到的启动：等待宿主期间收到关闭，后续不再发送 spawn；
 * - 同一 ID 同时只有一项关闭工作；`released: true` 才释放归属，超时保留重试；
 * - closing 不可转回 running；清理失败不伪装成自然退出；
 * - 旧宿主事件按 bootId 在客户端丢弃；页面失效后不再启动新标签。
 */
import { randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import {
  describeError,
  ERROR_CODES,
  isProfileId,
  isValidCols,
  isValidRows,
  TERMINAL_LIMITS,
  type ErrorCode,
  type ProfileId,
  type TerminalCloseReason,
  type TerminalCloseResult,
  type TerminalCreate,
  type TerminalEvent,
  type TerminalInfo,
  type TerminalTabLimits,
  type TerminalProfilesResult,
  type TerminalRuntimeMethod,
  type TerminalRuntimePayloadMap,
  type TerminalStartInput,
  type TerminalStartResult,
  type TerminalState,
  type TerminalWriteResult,
} from '@nioma/protocol'
import { resolveWorkspacePath, type WorkspaceProject } from './project-workspace'
import { toReal } from './workspace'
import {
  assertWorkspaceActive,
  isWorkspacePending,
  workspaceRootModeOf,
  workspaceRootOf,
} from './workspace-authorization'
import { buildTerminalEnv } from './terminal-environment'
import {
  defaultProfileEnvironment,
  listShellProfiles,
  resolveShellProfile,
  type TerminalProfileEnvironment,
} from './terminal-profiles'

/** 服务层错误：消息已经是 `CODE: 中文说明（细节）`，可直接透传给渲染层。 */
export class TerminalServiceError extends Error {
  constructor(
    readonly code: ErrorCode,
    detail?: string,
  ) {
    super(describeError(code, detail))
    this.name = 'TerminalServiceError'
  }
}

/** 终端宿主客户端中服务层用到的部分；生产实现是 `TerminalRuntimeClient`。 */
export interface TerminalRuntime {
  isRunning(): boolean
  start(): Promise<void>
  stop(): Promise<void>
  request<M extends TerminalRuntimeMethod>(
    method: M,
    payload: TerminalRuntimePayloadMap[M],
    timeoutMs?: number,
  ): Promise<unknown>
  onEvent(handler: (event: TerminalEvent) => void): void
  onExit(handler: (code: number) => void): void
}

export interface TerminalProjectLookup {
  getProject(id: string): { id: string; name: string; root: string } | undefined
}

export interface TerminalServiceOptions {
  getTabLimits?: () => TerminalTabLimits | undefined
  store: TerminalProjectLookup
  runtime: TerminalRuntime
  /** 事件定向投递给创建方页面（生产实现经 webContents.send）。 */
  deliver: (ownerId: number, event: TerminalEvent) => void
  /** 页面是否仍然有效（未销毁、未导航离开）。缺省视为有效。 */
  isOwnerValid?: (ownerId: number) => boolean
  profilesEnv?: TerminalProfileEnvironment
  now?: () => number
  snapshotEnv?: () => Record<string, string>
  idleHostMs?: number
  reserveTtlMs?: number
}

/** 关闭协调器使用的范围：不传 projectId 表示整个窗口。 */
export interface TerminalScope {
  projectId?: string
}

export interface TerminalTaskRef {
  id: string
  projectId: string
  state: TerminalState
  ownerId: number
}

export interface TerminalScopeCloseResult {
  released: number
  failed: TerminalTaskRef[]
  /** 已释放或无需确认的只读/预留记录数。 */
  cleaned: number
}

interface TerminalRecord {
  info: TerminalInfo
  ownerId: number
  requestId: string
  paramsKey: string
  cwdAbsolute: string
  /** 创建时核对过的项目根真实路径，启动时再核对是否变化。 */
  rootReal: string
  lastSeq: number
  reserveTimer: ReturnType<typeof setTimeout> | null
  /** 进行中的启动（重复 start 共享它）。 */
  startPromise: Promise<TerminalStartResult> | null
  /** 已发出但尚未落定的 spawn 请求；关闭方等待它以决定是否需要补偿关闭。 */
  spawnPromise: Promise<{ accepted?: boolean } | undefined> | null
  /** spawn 请求已发出（或结果未知）：关闭时必须向宿主核对，不能直接断言未创建。 */
  mayHaveSpawned: boolean
  /** 同一 ID 唯一进行中的关闭工作。 */
  closePromise: Promise<TerminalCloseResult> | null
}

const ACTIVE_STATES = new Set<TerminalState>(['starting', 'running', 'closing'])
const REVIEWABLE_STATES = new Set<TerminalState>(['reserved', 'failed', 'exited'])

function isErrorCode(value: string): value is ErrorCode {
  return Object.prototype.hasOwnProperty.call(ERROR_CODES, value)
}

/** 宿主返回的结构化错误（带稳定错误码）；超时与宿主停止不带错误码。 */
function structuredErrorCode(error: unknown): ErrorCode | null {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && isErrorCode(code)) return code
  }
  return null
}

export class TerminalService {
  private readonly getTabLimits: TerminalServiceOptions['getTabLimits']
  private readonly records = new Map<string, TerminalRecord>()
  private readonly store: TerminalProjectLookup
  private readonly runtime: TerminalRuntime
  private readonly deliver: (ownerId: number, event: TerminalEvent) => void
  private readonly isOwnerValid: (ownerId: number) => boolean
  private readonly profilesEnv: TerminalProfileEnvironment
  private readonly now: () => number
  private readonly snapshotEnv: () => Record<string, string>
  private readonly idleHostMs: number
  private readonly reserveTtlMs: number
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  /** 正在被协调流程冻结的范围键：'all' 或 `project:<id>`。 */
  private readonly frozen = new Set<string>()

  constructor(options: TerminalServiceOptions) {
    this.getTabLimits = options.getTabLimits
    this.store = options.store
    this.runtime = options.runtime
    this.deliver = options.deliver
    this.isOwnerValid = options.isOwnerValid ?? (() => true)
    this.profilesEnv = options.profilesEnv ?? defaultProfileEnvironment()
    this.now = options.now ?? (() => Date.now())
    this.snapshotEnv = options.snapshotEnv ?? (() => buildTerminalEnv())
    this.idleHostMs = options.idleHostMs ?? TERMINAL_LIMITS.idleHostMs
    this.reserveTtlMs = options.reserveTtlMs ?? TERMINAL_LIMITS.reserveTtlMs

    this.runtime.onEvent((event) => this.handleEvent(event))
    this.runtime.onExit((code) => this.handleRuntimeExit(code))
  }

  /* ───────────────────────── 查询 ───────────────────────── */

  profiles(): TerminalProfilesResult {
    return listShellProfiles(this.profilesEnv)
  }

  list(ownerId: number, projectId: unknown): TerminalInfo[] {
    if (typeof projectId !== 'string' || !projectId) throw new Error('参数错误')
    return [...this.records.values()]
      .filter((record) => record.ownerId === ownerId && record.info.projectId === projectId)
      .map((record) => ({ ...record.info }))
  }

  /** 所有仍在运行的终端（不按页面/项目过滤），供「服务」面板做端口归属。 */
  listAll(): TerminalInfo[] {
    return [...this.records.values()]
      .filter((record) => record.info.state === 'running')
      .map((record) => ({ ...record.info }))
  }

  /* ───────────────────────── 协调冻结 ───────────────────────── */

  /** 冻结范围内的新建与启动；键为 'all' 或 `project:<id>`。 */
  freeze(key: string): void {
    this.frozen.add(key)
  }

  unfreeze(key: string): void {
    this.frozen.delete(key)
  }

  private isFrozenProject(projectId: string): boolean {
    return this.frozen.has('all') || this.frozen.has(`project:${projectId}`)
  }

  /** 范围内需要确认的任务：starting、running 和未确认收尾的 closing。 */
  scopeTasks(scope: TerminalScope): TerminalTaskRef[] {
    const tasks: TerminalTaskRef[] = []
    for (const record of this.records.values()) {
      if (scope.projectId !== undefined && record.info.projectId !== scope.projectId) continue
      if (!ACTIVE_STATES.has(record.info.state)) continue
      tasks.push({
        id: record.info.id,
        projectId: record.info.projectId,
        state: record.info.state,
        ownerId: record.ownerId,
      })
    }
    return tasks
  }

  /** 并行关闭范围内所有任务，返回已结束数与仍在重试集合。 */
  async closeScope(scope: TerminalScope): Promise<TerminalScopeCloseResult> {
    const targets = [...this.records.values()].filter(
      (record) =>
        (scope.projectId === undefined || record.info.projectId === scope.projectId) &&
        ACTIVE_STATES.has(record.info.state),
    )
    const results = await Promise.all(
      targets.map(async (record) => {
        const result = await this.closeRecord(record).catch(
          (): TerminalCloseResult => ({ released: false, reason: 'TERMINAL_CLEANUP_TIMEOUT' }),
        )
        return { record, result }
      }),
    )
    const failed: TerminalTaskRef[] = []
    let released = 0
    for (const { record, result } of results) {
      if (result.released) released += 1
      else {
        failed.push({
          id: record.info.id,
          projectId: record.info.projectId,
          state: record.info.state,
          ownerId: record.ownerId,
        })
      }
    }
    const cleaned = this.releaseReviewable(scope)
    return { released, failed, cleaned }
  }

  /**
   * 索引恢复后重新校验项目 ID 与根目录：失效实例停止接受输入并清理。
   * 返回受影响的记录数。
   */
  invalidateStale(): number {
    let affected = 0
    for (const record of [...this.records.values()]) {
      const project = this.store.getProject(record.info.projectId)
      const valid =
        project !== undefined &&
        !isWorkspacePending(project) &&
        workspaceRootModeOf(project) === 'write' &&
        toReal(workspaceRootOf(project)) === record.rootReal
      if (valid) continue
      affected += 1
      if (record.info.state === 'running' || record.info.state === 'starting') {
        record.info.state = 'closing'
        record.info.reason = 'TERMINAL_CWD_INVALID'
      }
      void this.closeRecord(record).catch(() => undefined)
    }
    if (affected > 0) this.maybeStopHost()
    return affected
  }

  /** 释放范围内不需要确认的只读与预留记录（已结束的只读标签不阻止退出）。 */
  releaseReviewable(scope: TerminalScope): number {
    let cleaned = 0
    for (const record of [...this.records.values()]) {
      if (scope.projectId !== undefined && record.info.projectId !== scope.projectId) continue
      if (!REVIEWABLE_STATES.has(record.info.state)) continue
      if (record.closePromise) continue
      this.clearReserveTimer(record)
      this.records.delete(record.info.id)
      cleaned += 1
    }
    if (cleaned > 0) this.maybeStopHost()
    return cleaned
  }

  /* ───────────────────────── 创建与启动 ───────────────────────── */

  create(ownerId: number, input: unknown): TerminalInfo {
    const create = this.validateCreate(input)

    const project = this.store.getProject(create.projectId)
    if (!project) {
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '项目不存在或已移除')
    }
    if (this.isFrozenProject(create.projectId)) {
      throw new TerminalServiceError('TERMINAL_CLOSED', '项目正在清理终端，请稍后再试')
    }
    if (isWorkspacePending(project)) {
      throw new TerminalServiceError(
        'TERMINAL_CWD_INVALID',
        'WORKSPACE_REAUTH_REQUIRED: 工作区待重新绑定/授权，不能打开项目终端',
      )
    }

    const profile = resolveShellProfile(create.profileId, this.profilesEnv)
    if (!profile.ok) {
      throw new TerminalServiceError(profile.code, profile.message)
    }

    const cwd = this.resolveCwd(project, create.cwdRel)
    const paramsKey = `${create.projectId}|${create.profileId}|${cwd.rel}`

    // 同一用户动作的重试：有效期内返回原记录；同 ID 不同参数拒绝。
    for (const record of this.records.values()) {
      if (record.ownerId !== ownerId || record.requestId !== create.requestId) continue
      if (record.paramsKey !== paramsKey) {
        throw new Error('同一请求标识对应了不同的创建参数')
      }
      return { ...record.info }
    }

    const projectCount = [...this.records.values()].filter(
      (record) => record.info.projectId === create.projectId,
    ).length
    const windowCount = [...this.records.values()].filter((record) => record.ownerId === ownerId).length
    const { perProject, perWindow } = this.getTabLimits?.() ?? TERMINAL_LIMITS
    if (projectCount >= perProject) {
      throw new TerminalServiceError('TERMINAL_LIMIT_REACHED', `当前项目已有 ${projectCount} 个终端，项目上限为 ${perProject} 个`)
    }
    if (windowCount >= perWindow) {
      throw new TerminalServiceError('TERMINAL_LIMIT_REACHED', `当前窗口已有 ${windowCount} 个终端，窗口上限为 ${perWindow} 个`)
    }

    this.cancelIdleTimer()

    const id = randomUUID()
    const record: TerminalRecord = {
      info: {
        id,
        projectId: create.projectId,
        profileId: create.profileId,
        cwdRel: cwd.rel,
        state: 'reserved',
        createdAt: this.now(),
      },
      ownerId,
      requestId: create.requestId,
      paramsKey,
      cwdAbsolute: cwd.absolute,
      rootReal: toReal(workspaceRootOf(project)),
      lastSeq: 0,
      reserveTimer: null,
      startPromise: null,
      spawnPromise: null,
      mayHaveSpawned: false,
      closePromise: null,
    }
    record.reserveTimer = setTimeout(() => this.expireReserved(id), this.reserveTtlMs)
    record.reserveTimer.unref?.()
    this.records.set(id, record)
    return { ...record.info }
  }

  async start(ownerId: number, input: unknown): Promise<TerminalStartResult> {
    const validated = this.validateStart(input)
    const record = this.records.get(validated.id)
    if (!record || record.ownerId !== ownerId) {
      throw new TerminalServiceError('TERMINAL_CLOSED', '终端不存在或已结束')
    }

    // 重复 start 共享进行中的结果：同一 ID 只允许一次 spawn。
    if (record.info.state === 'running') return { accepted: true }
    if (record.info.state === 'starting') {
      if (record.startPromise) return record.startPromise
      return { accepted: true }
    }
    if (record.info.state !== 'reserved') {
      throw new TerminalServiceError('TERMINAL_CLOSED', `终端当前状态为 ${record.info.state}`)
    }
    if (this.isFrozenProject(record.info.projectId)) {
      throw new TerminalServiceError('TERMINAL_CLOSED', '项目正在清理终端')
    }

    this.clearReserveTimer(record)

    // 启动前同步核对项目、目录与 Shell（不插入异步等待）。
    const profile = this.prepareStart(record)
    record.info.state = 'starting'
    this.cancelIdleTimer()

    const promise = this.runStart(record, validated, profile)
    record.startPromise = promise
    try {
      return await promise
    } finally {
      if (record.startPromise === promise) record.startPromise = null
    }
  }

  /**
   * 启动前的同步校验：项目存在、根目录未变、cwd 仍是项目内真实目录、Shell 可用。
   * 失败时把记录标为 failed 并抛出服务错误。
   */
  private prepareStart(record: TerminalRecord): { file: string; args: string[] } {
    const project = this.store.getProject(record.info.projectId)
    if (!project) {
      this.failRecord(record, 'TERMINAL_CWD_INVALID')
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '项目已移除')
    }
    if (isWorkspacePending(project)) {
      this.failRecord(record, 'TERMINAL_CWD_INVALID')
      throw new TerminalServiceError(
        'TERMINAL_CWD_INVALID',
        'WORKSPACE_REAUTH_REQUIRED: 工作区待重新绑定/授权，不能启动项目终端',
      )
    }
    if (toReal(workspaceRootOf(project)) !== record.rootReal) {
      this.failRecord(record, 'TERMINAL_CWD_INVALID')
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '项目目录已变化，请重新选择')
    }
    if (workspaceRootModeOf(project) !== 'write') {
      this.failRecord(record, 'WORKSPACE_READ_ONLY')
      throw new TerminalServiceError(
        'WORKSPACE_READ_ONLY',
        'WORKSPACE_READ_ONLY: 项目工作区已变为只读授权，不能启动项目终端',
      )
    }
    try {
      const cwd = this.resolveCwd(
        project,
        record.info.cwdRel === '' ? undefined : record.info.cwdRel,
      )
      record.cwdAbsolute = cwd.absolute
    } catch (error) {
      const code =
        error instanceof TerminalServiceError ? error.code : 'TERMINAL_CWD_INVALID'
      const detail = error instanceof Error ? error.message : String(error)
      this.failRecord(record, code)
      throw new TerminalServiceError(code, detail)
    }
    const profile = resolveShellProfile(record.info.profileId, this.profilesEnv)
    if (!profile.ok) {
      this.failRecord(record, profile.code)
      throw new TerminalServiceError(profile.code, profile.message)
    }
    return profile.profile
  }

  private async runStart(
    record: TerminalRecord,
    validated: TerminalStartInput,
    profile: { file: string; args: string[] },
  ): Promise<TerminalStartResult> {
    const id = record.info.id
    try {
      await this.runtime.start()
    } catch (error) {
      if (this.records.get(id) !== record || record.info.state !== 'starting') {
        return { accepted: false }
      }
      const detail = error instanceof Error ? error.message : String(error)
      this.failRecord(record, 'TERMINAL_UNAVAILABLE')
      throw new TerminalServiceError('TERMINAL_UNAVAILABLE', detail)
    }

    // 等待宿主握手完成后重新确认：记录仍是同一对象、状态仍为 starting、
    // 项目未在移除/冻结、页面仍有效、项目根与目录未变。
    if (this.records.get(id) !== record || record.info.state !== 'starting') {
      return { accepted: false }
    }
    // 注意：冻结只拦住新的 create/start 入口；已经在启动中的记录属于协调范围的
    // 任务集合——用户确认后由 close 接管（关闭优先于迟到启动），取消时继续启动。
    if (!this.isOwnerValid(record.ownerId)) {
      this.clearReserveTimer(record)
      if (this.records.get(id) === record) this.records.delete(id)
      this.maybeStopHost()
      throw new TerminalServiceError('TERMINAL_CLOSED', '页面已失效')
    }
    let shell: { file: string; args: string[] }
    try {
      shell = this.prepareStart(record)
    } catch (error) {
      if (error instanceof TerminalServiceError) {
        throw new TerminalServiceError(error.code, error.message)
      }
      throw error
    }

    // 检查与发送 spawn 之间不再插入异步等待。
    let spawnPromise: Promise<{ accepted?: boolean; pid?: number } | undefined>
    try {
      spawnPromise = this.runtime.request('spawn', {
        id,
        file: shell.file,
        args: shell.args,
        cwd: record.cwdAbsolute,
        env: this.snapshotEnv(),
        cols: validated.cols,
        rows: validated.rows,
      }) as Promise<{ accepted?: boolean; pid?: number } | undefined>
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.failRecord(record, 'TERMINAL_START_FAILED')
      throw new TerminalServiceError('TERMINAL_START_FAILED', detail)
    }

    record.spawnPromise = spawnPromise
    // spawn 请求已发出：结果未知前，关闭方必须向宿主核对而不能断言未创建。
    record.mayHaveSpawned = true

    try {
      let result: { accepted?: boolean; pid?: number } | undefined
      try {
        result = await spawnPromise
      } catch (error) {
        const code = structuredErrorCode(error)
        if (code !== null) {
          // 结构化拒绝：宿主明确未创建（或原生模块不可用）。
          record.mayHaveSpawned = false
        }
        // 非结构化错误（RPC 超时、宿主停止）：结果未知，保留 mayHaveSpawned。
        if (this.records.get(id) === record && record.info.state === 'starting') {
          const mapped = code ?? 'TERMINAL_START_FAILED'
          this.failRecord(record, mapped)
          throw new TerminalServiceError(
            mapped,
            error instanceof Error ? error.message : String(error),
          )
        }
        return { accepted: false }
      }

      if (!result?.accepted) {
        // 明确未创建（例如被关闭取消）。
        record.mayHaveSpawned = false
        if (this.records.get(id) === record && record.info.state === 'starting') {
          this.failRecord(record, 'TERMINAL_START_FAILED')
          throw new TerminalServiceError('TERMINAL_START_FAILED', '终端宿主未受理启动请求')
        }
        return { accepted: false }
      }

      // 宿主回传了 PTY pid：留给「服务」面板把监听端口归属到这个终端。
      // 写入时机必须先于状态判断：`started` 事件可能已先把状态推进到 running。
      if (typeof result.pid === 'number' && result.pid > 0) record.info.pid = result.pid

      if (this.records.get(id) !== record || record.info.state !== 'starting') {
        // 等待期间已被关闭：不返回启动成功；补偿关闭由 close 在等待 spawn 结果后执行。
        return { accepted: false }
      }
      return { accepted: true }
    } finally {
      if (record.spawnPromise === spawnPromise) record.spawnPromise = null
    }
  }

  /* ───────────────────────── 运行期操作 ───────────────────────── */

  async write(ownerId: number, id: unknown, data: unknown): Promise<TerminalWriteResult> {
    const record = this.requireOwned(ownerId, id)
    if (record.info.state !== 'running') {
      throw new TerminalServiceError('TERMINAL_CLOSED', '终端未在运行')
    }
    if (typeof data !== 'string') throw new Error('参数错误')
    if (Buffer.byteLength(data, 'utf8') > TERMINAL_LIMITS.maxInputChunkBytes) {
      throw new TerminalServiceError(
        'TERMINAL_INPUT_LIMIT',
        `单次最多 ${TERMINAL_LIMITS.maxInputChunkBytes} 字节`,
      )
    }
    try {
      await this.runtime.request('write', { id: record.info.id, data })
      return { accepted: true }
    } catch (error) {
      const code = structuredErrorCode(error) ?? 'TERMINAL_CLOSED'
      const detail = error instanceof Error ? error.message : String(error)
      throw new TerminalServiceError(code, detail)
    }
  }

  resize(ownerId: number, id: unknown, cols: unknown, rows: unknown): void {
    if (typeof id !== 'string' || !isValidCols(cols) || !isValidRows(rows)) return
    const record = this.records.get(id)
    if (!record || record.ownerId !== ownerId || record.info.state !== 'running') return
    void this.runtime.request('resize', { id, cols, rows }).catch(() => undefined)
  }

  ack(ownerId: number, id: unknown, seq: unknown): void {
    if (typeof id !== 'string' || typeof seq !== 'number' || !Number.isInteger(seq)) return
    const record = this.records.get(id)
    if (!record || record.ownerId !== ownerId || record.info.state === 'closing') return
    void this.runtime.request('ack', { id, seq }).catch(() => undefined)
  }

  async close(ownerId: number, id: unknown): Promise<TerminalCloseResult> {
    if (typeof id !== 'string') throw new Error('参数错误')
    const record = this.records.get(id)
    if (!record || record.ownerId !== ownerId) return { released: true }
    return this.closeRecord(record)
  }

  /**
   * 关闭单个记录：同一 ID 同时只有一项关闭工作。
   * 预留/已退出/明确未创建的失败记录可直接本地释放；其余进入 closing 并等待
   * 宿主确认，失败时保留记录与重试所需的最小身份信息。
   */
  private closeRecord(record: TerminalRecord): Promise<TerminalCloseResult> {
    if (record.closePromise) return record.closePromise
    this.clearReserveTimer(record)

    // 自然退出已由宿主事件确认；预留/未接触宿主的失败记录可直接释放。
    const localOnly =
      record.info.state === 'exited' ||
      (!record.mayHaveSpawned && REVIEWABLE_STATES.has(record.info.state))
    if (localOnly) {
      if (this.records.get(record.info.id) === record) this.records.delete(record.info.id)
      this.maybeStopHost()
      return Promise.resolve({ released: true })
    }

    record.info.state = 'closing'
    const promise = this.performClose(record).finally(() => {
      if (record.closePromise === promise) record.closePromise = null
    })
    record.closePromise = promise
    return promise
  }

  private async performClose(record: TerminalRecord): Promise<TerminalCloseResult> {
    const id = record.info.id

    // spawn 已发出而响应未到：等待该 ID 的最终结果；创建成功就补偿关闭，
    // 明确未创建才能直接释放。RPC 超时只表示结果未知，继续向宿主核对。
    const pendingSpawn = record.spawnPromise
    if (pendingSpawn) {
      try {
        const outcome = await pendingSpawn
        record.mayHaveSpawned = outcome?.accepted === true
      } catch (error) {
        if (structuredErrorCode(error) !== null) record.mayHaveSpawned = false
        // 其它错误：结果未知，保持 mayHaveSpawned=true 交由宿主 close 核对。
      }
    }

    if (!record.mayHaveSpawned) {
      if (this.records.get(id) === record) this.records.delete(id)
      this.maybeStopHost()
      return { released: true }
    }
    // 等待期间收到真实退出事件并已结算：视为可释放。
    if (this.records.get(id) !== record) return { released: true }

    if (!this.runtime.isRunning()) {
      // 宿主已消失：不能据此断言子进程已退出。首次保留未确认；
      // 用户重试时启动新宿主核对（新宿主没有该实例，返回可释放）。
      if (record.info.reason) {
        try {
          await this.runtime.start()
        } catch {
          record.info.reason = 'TERMINAL_CLEANUP_TIMEOUT'
          return { released: false, reason: 'TERMINAL_CLEANUP_TIMEOUT' }
        }
      } else {
        record.info.reason = 'TERMINAL_RUNTIME_EXITED'
        return { released: false, reason: 'TERMINAL_RUNTIME_EXITED' }
      }
    }

    try {
      const result = (await this.runtime.request(
        'close',
        { id },
        TERMINAL_LIMITS.closeRequestTimeoutMs,
      )) as TerminalCloseResult | undefined
      if (result?.released) {
        if (this.records.get(id) === record) this.records.delete(id)
        record.mayHaveSpawned = false
        this.maybeStopHost()
        return { released: true }
      }
      const reason: TerminalCloseReason =
        result?.reason === 'TERMINAL_RUNTIME_EXITED'
          ? 'TERMINAL_RUNTIME_EXITED'
          : 'TERMINAL_CLEANUP_TIMEOUT'
      record.info.reason = reason
      return { released: false, reason }
    } catch {
      record.info.reason = 'TERMINAL_CLEANUP_TIMEOUT'
      return { released: false, reason: 'TERMINAL_CLEANUP_TIMEOUT' }
    }
  }

  /* ───────────────────────── 宿主事件与回收 ───────────────────────── */

  private handleEvent(event: TerminalEvent): void {
    const record = this.records.get(event.id)
    if (!record) return
    const id = record.info.id

    switch (event.kind) {
      case 'started':
        // closing / failed 不可转回 running；迟到的 started 直接丢弃。
        if (record.info.state === 'starting' || record.info.state === 'running') {
          record.info.state = 'running'
          delete record.info.reason
          this.deliver(record.ownerId, event)
        }
        return
      case 'data':
        record.lastSeq = event.seq
        this.deliver(record.ownerId, event)
        return
      case 'exit': {
        record.lastSeq = event.lastSeq
        if (record.info.state === 'closing') {
          // 关闭等待中收到真实退出：结算这次关闭（超时后迟到的事件也走这里）。
          this.deliver(record.ownerId, event)
          if (record.mayHaveSpawned) {
            record.mayHaveSpawned = false
            if (this.records.get(id) === record) this.records.delete(id)
            this.maybeStopHost()
          }
          return
        }
        if (record.info.state === 'exited') return
        if (event.code !== 0) terminalIssue({ source: 'terminal', terminalId: id,
          shell: record.info.profileId, code: 'SHELL_EXITED', exitCode: event.code })
        record.info.state = 'exited'
        this.clearReserveTimer(record)
        this.deliver(record.ownerId, event)
        this.maybeStopHost()
        return
      }
      case 'error':
        terminalIssue({ source: 'terminal', terminalId: id, shell: record.info.profileId, code: event.code })
        record.lastSeq = event.lastSeq
        if (record.info.state === 'closing') {
          // 清理失败不伪装成自然退出：保留 closing 与失败原因。
          record.info.reason = event.code
          this.deliver(record.ownerId, event)
          return
        }
        if (record.info.state === 'failed') return
        record.info.state = 'failed'
        record.info.reason = event.code
        this.clearReserveTimer(record)
        this.deliver(record.ownerId, event)
        this.maybeStopHost()
        return
    }
  }

  private handleRuntimeExit(_code: number): void {
    for (const record of this.records.values()) {
      if (record.info.state === 'closing') {
        // 收起尾期间宿主消失：保留未确认状态与重试入口。
        if (!record.info.reason) record.info.reason = 'TERMINAL_RUNTIME_EXITED'
        continue
      }
      if (!ACTIVE_STATES.has(record.info.state)) continue
      record.info.state = 'failed'
      terminalIssue({ source: 'terminal', terminalId: record.info.id, shell: record.info.profileId,
        code: 'TERMINAL_RUNTIME_EXITED', exitCode: _code })
      record.info.reason = 'TERMINAL_RUNTIME_EXITED'
      this.deliver(record.ownerId, {
        kind: 'error',
        id: record.info.id,
        lastSeq: record.lastSeq,
        code: 'TERMINAL_RUNTIME_EXITED',
        truncated: false,
      })
    }
  }

  private failRecord(record: TerminalRecord, code: ErrorCode): void {
    terminalIssue({ source: 'terminal', terminalId: record.info.id, shell: record.info.profileId, code })
    record.info.state = 'failed'
    record.info.reason = code
    this.clearReserveTimer(record)
    this.maybeStopHost()
  }

  private clearReserveTimer(record: TerminalRecord): void {
    if (record.reserveTimer) {
      clearTimeout(record.reserveTimer)
      record.reserveTimer = null
    }
  }

  private expireReserved(id: string): void {
    const record = this.records.get(id)
    if (!record || record.info.state !== 'reserved') return
    this.records.delete(id)
  }

  /** 释放某个页面的全部终端：页面卸载、关闭或重载时调用（无交互收尾）。 */
  releaseOwner(ownerId: number): void {
    const owned = [...this.records.values()].filter((record) => record.ownerId === ownerId)
    for (const record of owned) {
      void this.closeRecord(record).catch(() => undefined)
    }
  }

  /** 应用退出：停掉宿主并尽量收干净所有 PTY。调用前应已完成退出确认。 */
  async dispose(): Promise<void> {
    this.cancelIdleTimer()
    const records = [...this.records.values()]
    await Promise.all(records.map((record) => this.closeRecord(record).catch(() => undefined)))
    for (const record of this.records.values()) this.clearReserveTimer(record)
    this.records.clear()
    this.frozen.clear()
    await this.runtime.stop().catch(() => undefined)
  }

  private requireOwned(ownerId: number, id: unknown): TerminalRecord {
    if (typeof id !== 'string') throw new Error('参数错误')
    const record = this.records.get(id)
    if (!record || record.ownerId !== ownerId) {
      throw new TerminalServiceError('TERMINAL_CLOSED', '终端不存在或已结束')
    }
    return record
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private maybeStopHost(): void {
    this.cancelIdleTimer()
    const hasActive = [...this.records.values()].some((record) =>
      ACTIVE_STATES.has(record.info.state),
    )
    if (hasActive || !this.runtime.isRunning()) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      const stillActive = [...this.records.values()].some((record) =>
        ACTIVE_STATES.has(record.info.state),
      )
      if (!stillActive) void this.runtime.stop().catch(() => undefined)
    }, this.idleHostMs)
    this.idleTimer.unref?.()
  }

  /* ───────────────────────── 校验 ───────────────────────── */

  private validateCreate(input: unknown): TerminalCreate {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    const record = input as Record<string, unknown>
    const requestId = record.requestId
    const projectId = record.projectId
    const profileId = record.profileId
    const cwdRel = record.cwdRel

    if (typeof requestId !== 'string' || !requestId || requestId.length > 200) {
      throw new Error('参数错误：requestId')
    }
    if (typeof projectId !== 'string' || !projectId) throw new Error('参数错误：projectId')
    if (!isProfileId(profileId)) throw new Error('参数错误：profileId')
    if (cwdRel !== undefined && (typeof cwdRel !== 'string' || cwdRel.length > 1024)) {
      throw new Error('参数错误：cwdRel')
    }
    return {
      requestId,
      projectId,
      profileId: profileId as ProfileId,
      ...(cwdRel === undefined ? {} : { cwdRel }),
    }
  }

  private validateStart(input: unknown): TerminalStartInput {
    if (typeof input !== 'object' || input === null) throw new Error('参数错误')
    const record = input as Record<string, unknown>
    if (typeof record.id !== 'string' || !record.id) throw new Error('参数错误：id')
    if (!isValidCols(record.cols) || !isValidRows(record.rows)) {
      throw new Error('参数错误：终端尺寸')
    }
    return { id: record.id, cols: record.cols, rows: record.rows }
  }

  /**
   * 解析并校验启动目录：项目内相对路径，或项目引用工作区的绝对路径（仅限已授权
   * 读写）。无父级跳转（相对路径）/盘符/UNC/空字节，目录真实存在且可访问，
   * 且真实路径仍在工作区授权范围内（防止符号链接逃出）。
   */
  private resolveCwd(project: WorkspaceProject, cwdRel?: string): { absolute: string; rel: string } {
    assertWorkspaceActive(project, '使用项目终端')
    const requested = !cwdRel || cwdRel === '.' ? '.' : cwdRel
    let target: { absolute: string; rel: string; insideProject: boolean }

    if (requested !== '.' && requested.includes('\0')) {
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '路径包含非法字符')
    }
    const absoluteLike =
      isAbsolute(requested) ||
      /^[a-zA-Z]:/.test(requested) ||
      requested.startsWith('\\\\') ||
      requested.startsWith('//')
    if (requested !== '.' && !absoluteLike) {
      const segments = requested.split(/[\\/]+/)
      if (segments.includes('..')) {
        throw new TerminalServiceError('TERMINAL_CWD_INVALID', '拒绝父级跳转')
      }
    }
    try {
      // 终端可以执行任意命令，必须取得目标目录的写授权：只读项目/引用不能打开终端。
      // 默认目录（项目根）同样走统一解析，不能用 root 字符串绕过只读判定。
      const resolved = resolveWorkspacePath(project, requested, 'write')
      target = {
        absolute: resolved.absolute,
        // 项目内仍存相对路径；引用工作区存绝对路径，重启后可按同一入口重新解析。
        rel: resolved.link ? resolved.absolute : resolved.rel,
        insideProject: !resolved.link,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : ''
      if (/只读/.test(message)) {
        const code = message.startsWith('LINK_READ_ONLY') ? 'LINK_READ_ONLY' : 'WORKSPACE_READ_ONLY'
        throw new TerminalServiceError(code, message)
      }
      if (/WORKSPACE_REAUTH_REQUIRED/.test(message)) {
        throw new TerminalServiceError('WORKSPACE_REAUTH_REQUIRED', message)
      }
      if (absoluteLike) {
        throw new TerminalServiceError('TERMINAL_CWD_INVALID', '只接受项目内相对路径或已授权读写的引用路径')
      }
      throw new TerminalServiceError('PATH_OUTSIDE_GRANT', cwdRel ?? '.')
    }

    try {
      if (!statSync(target.absolute).isDirectory()) {
        throw new TerminalServiceError('TERMINAL_CWD_INVALID', '目标不是目录')
      }
    } catch (error) {
      if (error instanceof TerminalServiceError) throw error
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '目录不存在')
    }

    try {
      if (process.platform !== 'win32') accessSync(target.absolute, fsConstants.X_OK)
    } catch {
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '目录不可访问')
    }

    return { absolute: target.absolute, rel: target.rel }
  }
}
