/**
 * 会话级临时目录授权（P0-B1）。
 *
 * 模型只能「发起请求」，真正授权必须由用户在弹层里显式选择：已登记项目多选，
 * 或通过主进程原生目录选择器添加。渲染层与模型都不能直接构造有效授权——
 * 有效授权只存在于主进程内存里，应用重启即失效。
 */

/** 目录授权的读写级别；默认只读，写入需要用户单独确认。 */
export type DirectoryGrantMode = 'read' | 'write'

/** 有效期范围：本轮（run 结束即无效）或本会话（会话存在期间有效）。 */
export type DirectoryGrantScope = 'turn' | 'session'

/**
 * 目录授权命中的已登记项目（B1.1）。
 *
 * 授权卡片据此展示命中的项目、真实路径与实际权限；`relation` 说明授权根与项目的关系：
 * - `root`：授权根就是项目根；
 * - `child`：授权根在项目子目录里；
 * - `ancestor`：授权根是包含该项目的父目录（受保护子树）。
 */
export interface DirectoryGrantProjectHit {
  id: string
  name: string
  root: string
  relation: 'root' | 'child' | 'ancestor'
  archived?: boolean
}

/** 写请求被降级为只读（或需要用户确认）的原因。 */
export type DirectoryGrantProtectionReason =
  | 'project-root'
  | 'project-child'
  | 'project-ancestor'
  | 'unregistered-git-repo'

/**
 * 一次目录授权裁决命中的保护规则：实际权限（只读 / 待确认）与命中的项目。
 * 没有命中任何保护规则时不出现。
 */
export interface DirectoryGrantProtection {
  reason: DirectoryGrantProtectionReason
  /** 命中的已登记项目（未登记 Git 仓库时为空）。 */
  projects: DirectoryGrantProjectHit[]
  /** 面向用户的说明：实际权限与降级原因。 */
  message: string
  /** 是否可在用户明确确认后授予写权限（仅未登记 Git 仓库为 true）。 */
  confirmable: boolean
}

/** 渲染层可见的一条临时授权。 */
export interface DirectoryGrantInfo {
  id: string
  sessionId: string
  /** realpath 规范化后的授权根。 */
  root: string
  name: string
  mode: DirectoryGrantMode
  scope: DirectoryGrantScope
  /** 限定文件集合（相对 root 的固定文件名，例如 package.json）；缺省 = 整目录。 */
  files?: string[]
  purpose?: string
  createdAt: number
  /** 过期时间（epoch ms）；turn 授权在轮次结束时过期。 */
  expiresAt?: number
  /** 是否仍可用（未撤销、未过期）。 */
  active: boolean
  /** 由谁创建：已登记项目选择 / 原生选择器 / 通用会话工作目录。 */
  source: 'project' | 'picker' | 'workspace'
  /** 命中的保护规则（实际权限与受保护项目）；未命中时缺省。 */
  protection?: DirectoryGrantProtection
}

/** 渲染层正在等待用户确认的一条授权请求。 */
export interface DirectoryGrantRequestView {
  id: string
  sessionId: string
  runId: string
  /** 模型给出的用途说明，展示给用户。 */
  purpose: string
  /** 模型希望的读写级别与有效期；用户在确认时可调整。 */
  mode: DirectoryGrantMode
  scope: DirectoryGrantScope
  /** 模型希望限定的文件集合。 */
  files?: string[]
  /** 已登记项目候选（用户可多选，含已归档项目）；也可用原生选择器添加其他目录。 */
  candidates: Array<{ id: string; name: string; root: string; archived?: boolean }>
  createdAt: number
  /** 用户答复截止时间；超时按拒绝处理。 */
  expiresAt: number
}

export type DirectoryGrantDecision = 'approved' | 'denied' | 'cancelled'

/** 用户对授权请求的答复。 */
export interface DirectoryGrantAnswer {
  decision: DirectoryGrantDecision
  /** 用户选中的目录根（真实路径，可多个）；未选中任何目录时不得 approved。 */
  roots?: string[]
  mode?: DirectoryGrantMode
  scope?: DirectoryGrantScope
  files?: string[]
  /**
   * 用户是否已明确确认对「未登记 Git 仓库」授予写权限。
   *
   * 缺省（未确认）时，普通目录命中 `.git` 的写请求会被降级为只读并提示；
   * 只有用户看到提醒并显式确认后才授写。命中已登记项目的路径不受该字段影响：
   * 即使为 true 也只能授只读。
   */
  confirmUnregisteredGit?: boolean
}

/**
 * 授权前预览（B1.1）：按最新项目登记表给出候选目录的实际权限。
 *
 * 不创建授权，只把降级结果（只读 / 可确认的未登记 Git 仓库）提前告诉用户，
 * 便于授权卡片展示命中的项目、真实路径与实际权限。真正裁决仍在答复时做。
 */
export interface DirectoryGrantPreviewItem {
  root: string
  requestedMode: DirectoryGrantMode
  /** 按当前登记表实际会生效的权限（可能被降级为只读）。 */
  mode: DirectoryGrantMode
  projects: DirectoryGrantProjectHit[]
  protection?: DirectoryGrantProtection
}

/** 目录授权相关 IPC 通道。 */
export const GRANT_IPC = {
  /** 当前会话的临时授权列表（含已撤销 / 已过期项，供界面展示与撤销）。 */
  LIST: 'grant:list',
  /** 撤销一条临时授权。 */
  REVOKE: 'grant:revoke',
  /** 打开主进程原生目录选择器（返回规范化后的目录列表，不直接授权）。 */
  PICK: 'grant:pick',
  /** 授权前预览：候选目录的实际权限（不创建授权）。 */
  PREVIEW: 'grant:preview',
  /** 答复一条待确认的授权请求。 */
  RESPOND: 'grant:respond',
  /** 当前等待用户确认的授权请求。 */
  PENDING: 'grant:pending',
} as const

/** 主进程 → 渲染层推送。 */
export const GRANT_PUSH = {
  /** 有新的授权请求等待用户确认。 */
  REQUESTED: 'grant:requested',
  /** 请求已结束（同意 / 拒绝 / 取消 / 超时）。 */
  SETTLED: 'grant:settled',
  /** 授权列表有变化（新增 / 撤销 / 过期）。 */
  CHANGED: 'grant:changed',
} as const

/** 选中目录后返回的规范化候选（PICK 结果）。 */
export interface DirectoryGrantPickResult {
  roots: Array<{ root: string; name: string }>
}

/** 一条待处理请求的结束原因，用于渲染层清理弹层。 */
export interface DirectoryGrantSettled {
  id: string
  sessionId: string
  decision: DirectoryGrantDecision | 'timeout'
}

/**
 * 写入前复核的操作类型（B1.1）：移动 / 重命名同时检查源与目标，
 * 删除检查目标本身是否包含受保护项目。
 */
export type ProtectedWriteOperation =
  | 'write'
  | 'create'
  | 'edit'
  | 'delete'
  | 'move'
  | 'rename'
