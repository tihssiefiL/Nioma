/**
 * 项目内置终端的主进程服务：所有权、目录校验、配额、启动与回收。
 *
 * 渲染层只能提交 `projectId` 与可选的 `cwdRel`；绝对可执行路径、参数、环境
 * 和初始目录在这里解析，且只在内部 `spawn` 请求里出现。终端归项目所有，
 * 由当前主窗口（webContents）创建并持有。
 *
 * 状态机：reserved → starting → running → exited；启动/宿主失败 → failed；
 * 主动关闭 → closing → 释放。状态以宿主事件为准，请求响应只表示受理。
 */
import { randomUUID } from 'node:crypto'
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import {
  describeError,
  ERROR_CODES,
  isProfileId,
  isValidCols,
  isValidRows,
  TERMINAL_LIMITS,
  type ErrorCode,
  type ProfileId,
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
  type TerminalWriteResult,
} from '@nioma/protocol'
import { assertInsideGrant, toReal, type WorkspaceGrant } from './workspace'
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
  profilesEnv?: TerminalProfileEnvironment
  now?: () => number
  snapshotEnv?: () => Record<string, string>
  idleHostMs?: number
  reserveTtlMs?: number
}

interface TerminalRecord {
  info: TerminalInfo
  ownerId: number
  requestId: string
  paramsKey: string
  cwdAbsolute: string
  lastSeq: number
  reserveTimer: ReturnType<typeof setTimeout> | null
}

const ACTIVE_STATES = new Set(['starting', 'running', 'closing'] as const)

function isErrorCode(value: string): value is ErrorCode {
  return Object.prototype.hasOwnProperty.call(ERROR_CODES, value)
}

export class TerminalService {
  private readonly getTabLimits: TerminalServiceOptions['getTabLimits']
  private readonly records = new Map<string, TerminalRecord>()
  private readonly store: TerminalProjectLookup
  private readonly runtime: TerminalRuntime
  private readonly deliver: (ownerId: number, event: TerminalEvent) => void
  private readonly profilesEnv: TerminalProfileEnvironment
  private readonly now: () => number
  private readonly snapshotEnv: () => Record<string, string>
  private readonly idleHostMs: number
  private readonly reserveTtlMs: number
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(options: TerminalServiceOptions) {
    this.getTabLimits = options.getTabLimits
    this.store = options.store
    this.runtime = options.runtime
    this.deliver = options.deliver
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

  /* ───────────────────────── 创建与启动 ───────────────────────── */

  create(ownerId: number, input: unknown): TerminalInfo {
    const create = this.validateCreate(input)

    const project = this.store.getProject(create.projectId)
    if (!project) {
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '项目不存在或已移除')
    }

    const profile = resolveShellProfile(create.profileId, this.profilesEnv)
    if (!profile.ok) {
      throw new TerminalServiceError(profile.code, profile.message)
    }

    const cwd = this.resolveCwd(project.root, create.cwdRel)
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
      lastSeq: 0,
      reserveTimer: null,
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

    // 重复 start 不重复创建：已运行或正在启动时按幂等受理。
    if (record.info.state === 'running' || record.info.state === 'starting') {
      return { accepted: true }
    }
    if (record.info.state !== 'reserved') {
      throw new TerminalServiceError('TERMINAL_CLOSED', `终端当前状态为 ${record.info.state}`)
    }

    if (record.reserveTimer) {
      clearTimeout(record.reserveTimer)
      record.reserveTimer = null
    }

    // 启动前再次核对项目、目录与 Shell。
    const project = this.store.getProject(record.info.projectId)
    if (!project) {
      this.failRecord(record, 'TERMINAL_CWD_INVALID', '项目已移除')
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '项目已移除')
    }
    let cwdAbsolute: string
    try {
      const cwd = this.resolveCwd(
        project.root,
        record.info.cwdRel === '' ? undefined : record.info.cwdRel,
      )
      cwdAbsolute = cwd.absolute
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.failRecord(record, 'TERMINAL_CWD_INVALID', detail)
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', detail)
    }
    const profile = resolveShellProfile(record.info.profileId, this.profilesEnv)
    if (!profile.ok) {
      this.failRecord(record, profile.code, profile.message)
      throw new TerminalServiceError(profile.code, profile.message)
    }

    record.cwdAbsolute = cwdAbsolute
    record.info.state = 'starting'
    this.cancelIdleTimer()

    try {
      await this.runtime.start()
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.failRecord(record, 'TERMINAL_UNAVAILABLE', detail)
      throw new TerminalServiceError('TERMINAL_UNAVAILABLE', detail)
    }

    try {
      const result = (await this.runtime.request('spawn', {
        id: record.info.id,
        file: profile.profile.file,
        args: profile.profile.args,
        cwd: cwdAbsolute,
        env: this.snapshotEnv(),
        cols: validated.cols,
        rows: validated.rows,
      })) as { accepted?: boolean; pid?: number } | undefined
      if (!result?.accepted) {
        throw new TerminalServiceError('TERMINAL_START_FAILED', '终端宿主未受理启动请求')
      }
      return { accepted: true }
    } catch (error) {
      if (error instanceof TerminalServiceError) {
        this.failRecord(record, 'TERMINAL_START_FAILED', error.message)
        throw error
      }
      const code =
        error instanceof Error && 'code' in error && typeof error.code === 'string' && isErrorCode(error.code)
          ? error.code
          : 'TERMINAL_START_FAILED'
      const detail = error instanceof Error ? error.message : String(error)
      this.failRecord(record, code, detail)
      throw new TerminalServiceError(code, detail)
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
      const code =
        error instanceof Error && 'code' in error && typeof error.code === 'string' && isErrorCode(error.code)
          ? error.code
          : 'TERMINAL_CLOSED'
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

    if (record.reserveTimer) {
      clearTimeout(record.reserveTimer)
      record.reserveTimer = null
    }

    if (record.info.state === 'reserved' || record.info.state === 'failed' || record.info.state === 'exited') {
      this.records.delete(id)
      this.maybeStopHost()
      return { released: true }
    }

    record.info.state = 'closing'
    try {
      await this.runtime.request('close', { id }, 5_000)
    } catch {
      if (this.runtime.isRunning()) {
        // 宿主仍在但未能确认清理：保留归属信息，允许重试，不宣称已释放。
        return { released: false }
      }
      // 宿主已退出：进程随宿主结束。
    }
    this.records.delete(id)
    this.maybeStopHost()
    return { released: true }
  }

  /* ───────────────────────── 宿主事件与回收 ───────────────────────── */

  private handleEvent(event: TerminalEvent): void {
    const record = this.records.get(event.id)
    if (!record) return

    switch (event.kind) {
      case 'started':
        if (record.info.state === 'starting' || record.info.state === 'running') {
          record.info.state = 'running'
        }
        break
      case 'data':
        record.lastSeq = event.seq
        break
      case 'exit':
        record.info.state = 'exited'
        break
      case 'error':
        record.info.state = 'failed'
        break
    }

    this.deliver(record.ownerId, event)

    if (event.kind === 'exit' || event.kind === 'error') {
      if (record.info.state === 'exited' || record.info.state === 'failed') {
        if (record.reserveTimer) {
          clearTimeout(record.reserveTimer)
          record.reserveTimer = null
        }
      }
      this.maybeStopHost()
    }
  }

  private handleRuntimeExit(_code: number): void {
    for (const record of this.records.values()) {
      if (!ACTIVE_STATES.has(record.info.state as 'starting' | 'running' | 'closing')) continue
      if (record.info.state === 'closing') continue
      record.info.state = 'failed'
      this.deliver(record.ownerId, {
        kind: 'error',
        id: record.info.id,
        lastSeq: record.lastSeq,
        code: 'TERMINAL_RUNTIME_EXITED',
        truncated: false,
      })
    }
  }

  private failRecord(record: TerminalRecord, _code: ErrorCode, _detail?: string): void {
    record.info.state = 'failed'
    if (record.reserveTimer) {
      clearTimeout(record.reserveTimer)
      record.reserveTimer = null
    }
    this.maybeStopHost()
  }

  private expireReserved(id: string): void {
    const record = this.records.get(id)
    if (!record || record.info.state !== 'reserved') return
    this.records.delete(id)
  }

  /** 释放某个页面的全部终端：页面卸载、关闭或重载时调用。 */
  releaseOwner(ownerId: number): void {
    const owned = [...this.records.values()].filter((record) => record.ownerId === ownerId)
    for (const record of owned) {
      void this.close(ownerId, record.info.id).catch(() => undefined)
    }
  }

  /** 应用退出：停掉宿主并尽量收干净所有 PTY。 */
  async dispose(): Promise<void> {
    this.cancelIdleTimer()
    for (const record of this.records.values()) {
      if (record.reserveTimer) clearTimeout(record.reserveTimer)
    }
    this.records.clear()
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
      ACTIVE_STATES.has(record.info.state as 'starting' | 'running' | 'closing'),
    )
    if (hasActive || !this.runtime.isRunning()) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      const stillActive = [...this.records.values()].some((record) =>
        ACTIVE_STATES.has(record.info.state as 'starting' | 'running' | 'closing'),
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
   * 解析并校验启动目录：项目内相对路径、无父级跳转/盘符/UNC/空字节，
   * 目录真实存在且可访问，且真实路径仍在项目授权范围内（防止符号链接逃出）。
   */
  private resolveCwd(root: string, cwdRel?: string): { absolute: string; rel: string } {
    const rootReal = toReal(root)
    let target = rootReal

    if (cwdRel && cwdRel !== '.') {
      if (cwdRel.includes('\0')) {
        throw new TerminalServiceError('TERMINAL_CWD_INVALID', '路径包含非法字符')
      }
      if (
        isAbsolute(cwdRel) ||
        /^[a-zA-Z]:/.test(cwdRel) ||
        cwdRel.startsWith('\\\\') ||
        cwdRel.startsWith('//')
      ) {
        throw new TerminalServiceError('TERMINAL_CWD_INVALID', '只接受项目内相对路径')
      }
      const segments = cwdRel.split(/[\\/]+/)
      if (segments.includes('..')) {
        throw new TerminalServiceError('TERMINAL_CWD_INVALID', '拒绝父级跳转')
      }
      target = resolve(rootReal, cwdRel)
    }

    try {
      if (!statSync(target).isDirectory()) {
        throw new TerminalServiceError('TERMINAL_CWD_INVALID', '目标不是目录')
      }
    } catch (error) {
      if (error instanceof TerminalServiceError) throw error
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '目录不存在')
    }

    const real = toReal(target)
    const grant: WorkspaceGrant = {
      root: rootReal,
      mode: 'write',
      source: 'project',
      grantedAt: this.now(),
    }
    let checked: { absolute: string; rel: string }
    try {
      const inside = assertInsideGrant(real, [grant])
      checked = { absolute: inside.absolute, rel: inside.rel }
    } catch {
      throw new TerminalServiceError('PATH_OUTSIDE_GRANT', real)
    }

    try {
      if (process.platform !== 'win32') accessSync(checked.absolute, fsConstants.X_OK)
    } catch {
      throw new TerminalServiceError('TERMINAL_CWD_INVALID', '目录不可访问')
    }

    return { absolute: checked.absolute, rel: checked.rel }
  }
}
