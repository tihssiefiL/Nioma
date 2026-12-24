/**
 * 跨平台受控系统操作（P0-B2）。
 *
 * 只声明「主机支持哪些动作、目标是什么」，不解析自然语言、不硬编码技能流程。
 * 平台适配：macOS = Homebrew；Windows = WinGet（用户级）；其余平台只探测并说明。
 * 每个动作是固定的参数数组 + 可信绝对路径，禁用 shell 拼接，且必须经用户审批。
 */

/** 管理器：首批只适配 Homebrew 与 WinGet。 */
export type SystemOperationManager = 'brew' | 'winget'

/** 动作：查询能力 / 查询是否已安装 / 安装单个软件包 / 启动已支持的服务。 */
export type SystemOperationAction = 'capabilities' | 'installed' | 'install' | 'service-start'

export interface SystemManagerCapability {
  manager: SystemOperationManager
  /** 展示名：Homebrew / WinGet */
  name: string
  /** 是否真的可用（未安装、探测失败、平台不支持都返回 false，并写 note） */
  available: boolean
  /** 可信可执行文件的绝对路径（探测到才有）。 */
  path?: string
  version?: string
  /** 本适配器声明支持的动作（不含 capabilities）。 */
  actions: Array<'installed' | 'install' | 'service-start'>
  /** 不可用 / 被策略禁止时的原因。 */
  note?: string
}

export interface SystemCapabilities {
  /** process.platform 的值（darwin / win32 / linux…） */
  platform: string
  /** 可用的管理器与各自支持的动作。 */
  managers: SystemManagerCapability[]
  /** 平台整体不可执行安装时的说明。 */
  unsupportedReason?: string
}

export interface SystemOperationRequest {
  action: SystemOperationAction
  /** 管理器；省略时由平台推断唯一候选（多候选会让用户选择）。 */
  manager?: SystemOperationManager
  /** 精确目标：brew formula 名 / winget 精确包 ID（如 Git.Git）。 */
  packageId?: string
  /** winget 的显式来源 ID（如 winget）；缺省使用默认来源。 */
  source?: string
}

/**
 * 安装状态查询的结论（P1 修正）：
 * - `installed`：确认已安装；
 * - `not-installed`：确认未安装（只有这种才继续安装流程）；
 * - `unknown`：查询有输出但无法判定（例如空输出 / 解析不出）；
 * - `failed`：查询命令或包管理器本身失败（不能当作未安装）。
 */
export type InstallState = 'installed' | 'not-installed' | 'unknown' | 'failed'

export type SystemOperationStatus =
  | 'ok'
  | 'denied'
  | 'timeout'
  | 'failed'
  | 'unsupported'
  | 'invalid'
  | 'unavailable'
  | 'cancelled'

export interface SystemOperationResult {
  ok: boolean
  action: SystemOperationAction
  status: SystemOperationStatus
  manager?: SystemOperationManager
  packageId?: string
  /** 已安装 / 安装后的版本（查询或验证得到）。 */
  version?: string
  /** 查询类动作的结果：是否已安装（仅在能确定时给出）。 */
  installed?: boolean
  /** 安装状态查询的细分结论；查询失败时不会冒充成「未安装」。 */
  installState?: InstallState
  capabilities?: SystemCapabilities
  /** 脱敏后的错误 / 进度说明。 */
  message?: string
  /** 脱敏后的命令输出（截断）。 */
  output?: string
  /** 对应审批记录标识，便于排查。 */
  approvalId?: string
}
