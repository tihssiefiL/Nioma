import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { basename, isAbsolute, join } from 'node:path'
import {
  describeError,
  type AgentGrant,
  type DirectoryGrantAnswer,
  type DirectoryGrantInfo,
  type DirectoryGrantMode,
  type DirectoryGrantPreviewItem,
  type DirectoryGrantProtection,
  type DirectoryGrantRequestView,
  type DirectoryGrantScope,
  type ProtectedWriteOperation,
} from '@nioma/protocol'
import { isForbiddenRootPath, isInsideBase, toReal } from './workspace'
import {
  evaluateWriteProtection,
  resolveDirectoryGrantVerdict,
  type RegisteredProject,
  type WriteProtectionDecision,
} from './project-protection'

/**
 * 会话级临时目录授权（P0-B1）。
 *
 * 只存在于主进程内存：应用重启即失效。模型只能「发起请求」，真正授权必须由
 * 用户在弹层里显式选择（已登记项目多选或原生目录选择器）。渲染层与模型都不能
 * 直接构造有效授权——`add` 只在用户答复后由本服务调用。
 *
 * 撤销是即时的：`revoke` 会同时通知运行时（`revokeInRuntime`），让正在执行的
 * 旧工具调用也无法继续访问（运行时 `assertInsideGrant` 会跳过已撤销项）。
 */

export interface DirectoryGrantCandidate {
  id: string
  name: string
  root: string
  /** 已归档项目仍保留登记，同样受项目保护（B1.1）。 */
  archived?: boolean
}

export type DirectoryGrantEvent =
  | { type: 'requested'; request: DirectoryGrantRequestView }
  | { type: 'settled'; id: string; sessionId: string; decision: DirectoryGrantAnswer['decision'] | 'timeout' }
  | { type: 'changed'; sessionId: string }

export interface SessionDirGrantOptions {
  /**
   * 最新已登记项目（候选列表 + 项目保护判定用）。
   *
   * 每次裁决 / 写入前复核都会现取，不能缓存快照：否则授权后被导入的项目、
   * 归档状态变化都不会生效。已登记项目不会自动获得授权。
   */
  listProjects: () => DirectoryGrantCandidate[]
  /** 推送给渲染层的事件。 */
  emit: (event: DirectoryGrantEvent) => void
  /** 通知运行时撤销（正在执行的旧调用立刻失效）。 */
  revokeInRuntime: (sessionId: string, grantIds: string[]) => void
  now?: () => number
  /** 等待用户答复的超时（毫秒）。 */
  requestTimeoutMs?: number
}

interface StoredGrant {
  id: string
  sessionId: string
  root: string
  name: string
  mode: DirectoryGrantMode
  scope: DirectoryGrantScope
  files?: string[]
  purpose?: string
  createdAt: number
  expiresAt?: number
  revokedAt?: number
  source: 'project' | 'picker' | 'workspace'
  /** turn 授权绑定的轮次（runId）。 */
  runId?: string
  /** 命中的保护规则（实际权限与受保护项目）；未命中时缺省。 */
  protection?: DirectoryGrantProtection
}

interface PendingRequest {
  view: DirectoryGrantRequestView
  resolve: (result: DirectoryGrantResult) => void
  timer: ReturnType<typeof setTimeout>
}

export interface DirectoryGrantResult {
  decision: 'approved' | 'denied' | 'cancelled' | 'timeout'
  grants: DirectoryGrantInfo[]
  message?: string
  /** 被降级为只读 / 需要确认的根及原因（授权卡片展示实际权限）。 */
  notices?: DirectoryGrantProtection[]
}

/** 单次请求最多允许的目录数。 */
const MAX_GRANT_ROOTS = 20
/** 限定文件集合最多条目数。 */
const MAX_GRANT_FILES = 200
const DEFAULT_REQUEST_TIMEOUT_MS = 180_000

export class SessionDirGrantService {
  private readonly grants = new Map<string, StoredGrant[]>()
  private readonly pending = new Map<string, PendingRequest>()
  private readonly now: () => number
  private readonly timeoutMs: number

  constructor(private readonly options: SessionDirGrantOptions) {
    this.now = options.now ?? (() => Date.now())
    this.timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  }

  /** 已登记项目候选（授权弹层展示用）。 */
  candidates(): DirectoryGrantCandidate[] {
    return this.options.listProjects()
  }

  /**
   * 授权前预览（B1.1）：按最新项目登记表给出候选目录的实际权限，不创建授权。
   *
   * 与 `respond` 里的裁决共用 `resolveDirectoryGrantVerdict`，所以授权卡片上的
   * “实际权限”和真正生效的结果不会分叉。
   */
  previewVerdicts(input: {
    roots: readonly string[]
    mode?: DirectoryGrantMode
    confirmUnregisteredGit?: boolean
  }): DirectoryGrantPreviewItem[] {
    const requestedMode: DirectoryGrantMode = input.mode === 'write' ? 'write' : 'read'
    const projects = this.options.listProjects()
    const roots = (Array.isArray(input.roots) ? input.roots : [])
      .filter((root): root is string => typeof root === 'string' && root !== '')
      .slice(0, MAX_GRANT_ROOTS)
    return roots.map((root) => {
      const verdict = resolveDirectoryGrantVerdict({
        root,
        requestedMode,
        projects,
        ...(input.confirmUnregisteredGit === true ? { confirmUnregisteredGit: true } : {}),
      })
      return {
        root: verdict.root,
        requestedMode: verdict.requestedMode,
        mode: verdict.mode,
        projects: verdict.projects,
        ...(verdict.protection ? { protection: verdict.protection } : {}),
      }
    })
  }

  /** 当前会话的授权列表（含已撤销 / 已过期项，供界面展示与撤销）。 */
  list(sessionId: string): DirectoryGrantInfo[] {
    return (this.grants.get(sessionId) ?? []).map((grant) => this.toInfo(grant))
  }

  /** 仍有效的授权（未撤销、未过期）。 */
  active(sessionId: string, runId?: string): StoredGrant[] {
    return (this.grants.get(sessionId) ?? []).filter((grant) => this.isLive(grant, runId))
  }

  /**
   * 本轮可用的 AgentGrant 列表（含 turn + session 且仍有效）。
   * 每次发送时由主进程重新计算，因此「下一轮生效 / 撤销不复活」天然成立。
   */
  agentGrants(sessionId: string, runId?: string): AgentGrant[] {
    return this.active(sessionId, runId).map((grant) => ({
      root: grant.root,
      mode: grant.mode,
      source: 'session-temporary' as const,
      grantId: grant.id,
      ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
      ...(grant.files && grant.files.length > 0 ? { files: grant.files } : {}),
    }))
  }

  /** 某会话里针对某个根的有效授权（依赖扫描等按根查找用）。 */
  findActiveByRoot(sessionId: string, root: string): StoredGrant | undefined {
    const real = toReal(root)
    return this.active(sessionId).find((grant) => grant.root === real)
  }

  /**
   * 模型发起授权请求：创建 pending 并推给渲染层，等用户答复（或超时）。
   * 返回的 grants 是本次实际创建的授权；拒绝 / 超时返回空数组。
   */
  request(input: {
    sessionId: string
    runId: string
    purpose: string
    mode?: DirectoryGrantMode
    scope?: DirectoryGrantScope
    files?: string[]
  }): Promise<DirectoryGrantResult> {
    const purpose = typeof input.purpose === 'string' ? input.purpose.trim().slice(0, 500) : ''
    if (!purpose) {
      return Promise.resolve({
        decision: 'denied',
        grants: [],
        message: describeError('GRANT_INVALID', '缺少用途说明'),
      })
    }
    const requestedFiles = parseRequestedFiles(input.files)
    if (requestedFiles.requested && !requestedFiles.files) {
      return Promise.resolve({
        decision: 'denied',
        grants: [],
        message: describeError('GRANT_INVALID', '限定文件清单无效（只接受相对路径；不会退化成为整个目录授权）'),
      })
    }
    const files = requestedFiles.files
    const mode: DirectoryGrantMode = files ? 'read' : input.mode === 'write' ? 'write' : 'read'
    const scope: DirectoryGrantScope = input.scope === 'turn' ? 'turn' : 'session'
    const id = randomUUID()
    const createdAt = this.now()
    const view: DirectoryGrantRequestView = {
      id,
      sessionId: input.sessionId,
      runId: input.runId,
      purpose,
      mode,
      scope,
      ...(files ? { files } : {}),
      candidates: this.options.listProjects().map((project) => ({
        id: project.id,
        name: project.name,
        root: project.root,
        ...(project.archived !== undefined ? { archived: project.archived } : {}),
      })),
      createdAt,
      expiresAt: createdAt + this.timeoutMs,
    }
    return new Promise<DirectoryGrantResult>((resolve) => {
      const timer = setTimeout(() => {
        this.settle(id, 'timeout')
      }, this.timeoutMs)
      this.pending.set(id, { view, resolve, timer })
      this.options.emit({ type: 'requested', request: view })
    })
  }

  /** 渲染层答复一条待确认请求。返回 false 表示请求不存在或已结束。 */
  respond(id: string, answer: DirectoryGrantAnswer): boolean {
    const pending = this.pending.get(id)
    if (!pending) return false
    const { view } = pending
    if (answer.decision !== 'approved') {
      this.settle(id, answer.decision === 'cancelled' ? 'cancelled' : 'denied')
      return true
    }
    const roots = sanitizeRoots(answer.roots)
    if (roots.length === 0) {
      // 批准但没有选中任何目录：按拒绝处理，不产生任何授权。
      this.settle(id, 'denied', describeError('GRANT_INVALID', '没有选中任何目录'))
      return true
    }
    const scope: DirectoryGrantScope = answer.scope === 'turn' ? 'turn' : 'session'
    // 明确区分「没有要求限定文件」与「要求了但清单无效」：后者必须拒绝授权，
    // 不能悄悄退化成整目录授权（那会扩大用户同意的范围）。
    const requestedFiles = parseRequestedFiles(answer.files ?? view.files)
    if (requestedFiles.requested && !requestedFiles.files) {
      this.settle(id, 'denied', describeError('GRANT_INVALID', '限定文件清单无效，已拒绝授权（不会退化为整目录授权）'))
      return true
    }
    const files = requestedFiles.files
    // 限定文件集合的授权只能是只读：只拿到某几个文件的读取权，不可能写入。
    // 渲染层会禁用读写选项，但主进程独立执行同一约束——权限边界不能只靠界面。
    const mode: DirectoryGrantMode = files ? 'read' : answer.mode === 'write' ? 'write' : 'read'
    const confirmedGit = answer.confirmUnregisteredGit === true
    const created: StoredGrant[] = []
    const notices: DirectoryGrantProtection[] = []
    for (const root of roots) {
      // B1.1：主进程在授权时按最新项目登记表裁决（项目根 / 子目录 / 包含项目的
      // 父目录 / 未登记 Git 仓库都可能把写请求降为只读），模型与渲染层都不能绕过。
      const verdict = resolveDirectoryGrantVerdict({
        root,
        requestedMode: mode,
        projects: this.options.listProjects(),
        ...(confirmedGit ? { confirmUnregisteredGit: true } : {}),
      })
      if (verdict.protection) notices.push(verdict.protection)
      const grant: StoredGrant = {
        id: randomUUID(),
        sessionId: view.sessionId,
        root: verdict.root,
        name: basename(verdict.root) || verdict.root,
        mode: verdict.mode,
        scope,
        ...(files ? { files } : {}),
        purpose: view.purpose,
        createdAt: this.now(),
        source: 'picker',
        ...(scope === 'turn' ? { runId: view.runId } : {}),
        ...(verdict.protection ? { protection: verdict.protection } : {}),
      }
      created.push(grant)
      this.pushGrant(grant)
    }
    const message =
      notices.length > 0 ? notices.map((notice) => notice.message).join('；') : undefined
    this.finishPending(id, {
      decision: 'approved',
      grants: created.map((grant) => this.toInfo(grant)),
      ...(message ? { message } : {}),
      ...(notices.length > 0 ? { notices } : {}),
    })
    this.options.emit({ type: 'changed', sessionId: view.sessionId })
    return true
  }

  /** 撤销一条授权（立即生效，并通知运行时）。 */
  revoke(sessionId: string, id: string): boolean {
    const grant = (this.grants.get(sessionId) ?? []).find((item) => item.id === id)
    if (!grant || grant.revokedAt !== undefined) return false
    grant.revokedAt = this.now()
    this.options.revokeInRuntime(sessionId, [grant.id])
    this.options.emit({ type: 'changed', sessionId })
    return true
  }

  /** 撤销会话的全部有效授权（关闭工具 / 删除会话时）。返回被撤销的 id。 */
  revokeSession(sessionId: string): string[] {
    const revoked: string[] = []
    for (const grant of this.grants.get(sessionId) ?? []) {
      if (grant.revokedAt !== undefined) continue
      grant.revokedAt = this.now()
      revoked.push(grant.id)
    }
    if (revoked.length > 0) {
      this.options.revokeInRuntime(sessionId, revoked)
      this.options.emit({ type: 'changed', sessionId })
    }
    return revoked
  }

  /** 轮次结束：撤销本轮（turn scope）授权。返回被撤销的 id。 */
  expireTurn(sessionId: string, runId: string): string[] {
    const revoked: string[] = []
    for (const grant of this.grants.get(sessionId) ?? []) {
      if (grant.revokedAt !== undefined) continue
      if (grant.scope !== 'turn' || grant.runId !== runId) continue
      grant.revokedAt = this.now()
      revoked.push(grant.id)
    }
    if (revoked.length > 0) {
      this.options.revokeInRuntime(sessionId, revoked)
      this.options.emit({ type: 'changed', sessionId })
    }
    return revoked
  }

  /** 当前等待用户确认的请求（渲染层刷新后恢复弹层）。 */
  pendingFor(sessionId: string): DirectoryGrantRequestView[] {
    return [...this.pending.values()]
      .filter((item) => item.view.sessionId === sessionId)
      .map((item) => item.view)
  }

  /** 所有会话当前等待确认的请求（远控只用于展示「请在电脑端确认」，不接受远程回应）。 */
  listPending(): DirectoryGrantRequestView[] {
    return [...this.pending.values()].map((item) => item.view)
  }

  /** 停止本轮：该轮挂起的授权请求按取消处理。 */
  cancelRun(runId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.view.runId === runId) this.settle(id, 'cancelled')
    }
  }

  /** 会话被删除：清掉记录与挂起请求。 */
  clearSession(sessionId: string): void {
    for (const [id, pending] of this.pending) {
      if (pending.view.sessionId === sessionId) this.settle(id, 'cancelled')
    }
    this.grants.delete(sessionId)
  }

  /** 校验一个路径是否在某个有效授权内（供依赖扫描等使用）。 */
  allowsPath(sessionId: string, path: string): boolean {
    const real = toReal(path)
    return this.active(sessionId).some((grant) => {
      if (!isInsideBase(real, grant.root)) return false
      if (!grant.files || grant.files.length === 0) return true
      return grant.files.some((file) => toReal(join(grant.root, file)) === real)
    })
  }

  /**
   * 写入前复核（B1.1 的第二道闸）：按**最新**项目登记表判断路径是否受保护。
   *
   * 授权时裁决只管创建那一刻；写入前复核保证「目录先获写授权、之后才被导入为
   * 项目」或「父目录获写后其中新增了项目」在真正落盘前被拒。`ownProjectId` 是
   * 会话自己绑定的项目（通用 / Chat 会话没有，所以受保护项目一律只读）。
   */
  checkWriteProtection(input: {
    paths: readonly string[]
    operation: ProtectedWriteOperation
    ownProjectId?: string
  }): WriteProtectionDecision {
    const projects: RegisteredProject[] = this.options.listProjects()
    return evaluateWriteProtection({
      paths: input.paths,
      operation: input.operation,
      projects,
      ...(input.ownProjectId !== undefined ? { ownProjectId: input.ownProjectId } : {}),
    })
  }

  private isLive(grant: StoredGrant, runId?: string): boolean {
    if (grant.revokedAt !== undefined) return false
    if (grant.expiresAt !== undefined && this.now() >= grant.expiresAt) return false
    if (grant.scope === 'turn' && runId !== undefined && grant.runId !== runId) return false
    return true
  }

  private pushGrant(grant: StoredGrant): void {
    const list = this.grants.get(grant.sessionId)
    if (list) list.push(grant)
    else this.grants.set(grant.sessionId, [grant])
  }

  private toInfo(grant: StoredGrant): DirectoryGrantInfo {
    return {
      id: grant.id,
      sessionId: grant.sessionId,
      root: grant.root,
      name: grant.name,
      mode: grant.mode,
      scope: grant.scope,
      ...(grant.files && grant.files.length > 0 ? { files: grant.files } : {}),
      ...(grant.purpose ? { purpose: grant.purpose } : {}),
      createdAt: grant.createdAt,
      ...(grant.expiresAt !== undefined ? { expiresAt: grant.expiresAt } : {}),
      active: this.isLive(grant),
      source: grant.source,
      ...(grant.protection ? { protection: grant.protection } : {}),
    }
  }

  private settle(
    id: string,
    decision: 'denied' | 'cancelled' | 'timeout',
    message?: string,
  ): void {
    this.finishPending(id, { decision, grants: [], ...(message ? { message } : {}) })
  }

  private finishPending(id: string, result: DirectoryGrantResult): void {
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    clearTimeout(pending.timer)
    this.options.emit({
      type: 'settled',
      id,
      sessionId: pending.view.sessionId,
      decision: result.decision,
    })
    pending.resolve(result)
  }
}

/** 规范化用户选中的目录根：必须存在、是目录、非禁根、realpath 归一化、去重。 */
function sanitizeRoots(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const roots: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !item || !isAbsolute(item)) continue
    let real: string
    try {
      if (!existsSync(item)) continue
      const stat = lstatSync(item)
      if (!stat.isDirectory()) continue
      real = realpathSync.native(item)
    } catch {
      continue
    }
    if (isForbiddenRootPath(real)) continue
    if (roots.includes(real)) continue
    roots.push(real)
    if (roots.length >= MAX_GRANT_ROOTS) break
  }
  return roots
}

/**
 * 解析「限定文件集合」参数。
 *
 * - 没传 / 空数组：没有限定文件 → 目录级授权（照旧）；
 * - 传了非空清单：必须有至少一个合法相对路径，全部非法时 `requested: true` 且
 *   `files: undefined`，调用方必须拒绝授权而不是退化为整目录。
 */
function parseRequestedFiles(value: unknown): { requested: boolean; files?: string[] } {
  if (value === undefined || value === null) return { requested: false }
  if (Array.isArray(value) && value.length === 0) return { requested: false }
  if (!Array.isArray(value)) return { requested: true }
  const files = sanitizeFiles(value)
  return files ? { requested: true, files } : { requested: true }
}

/** 限定文件集合：只接受相对路径，拒绝绝对路径、`..` 与空段。 */
function sanitizeFiles(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const files: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (!trimmed || isAbsolute(trimmed)) continue
    const segments = trimmed.split(/[\\/]+/)
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) continue
    if (files.includes(trimmed)) continue
    files.push(trimmed)
    if (files.length >= MAX_GRANT_FILES) break
  }
  return files.length > 0 ? files : undefined
}
