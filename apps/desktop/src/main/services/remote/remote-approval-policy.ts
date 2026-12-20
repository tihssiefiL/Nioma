import type { RemoteApprovalItem, RemoteApprovalRisk, RemotePermission } from '@nioma/protocol'

/**
 * 远程审批风险分级（对齐 `command-policy.ts` 的规则 id，不另造一套命令判定）。
 *
 * - normal：`ask` 类常见风险，手机单次确认即可批准；
 * - high：可能破坏数据 / 系统 / 远端状态，手机可见可拒，批准需长按确认且设备要有 approveHighRisk；
 * - out_of_scope：授权目录外写入（`sandbox-write-scope`），与 high 同等对待；
 * - denied：策略直接拒绝（如 `fork-bomb` / deny verdict），任何一端都不提供批准。
 */
const HIGH_RULES = new Set([
  'sudo',
  'disk',
  'power',
  'rm-critical',
  'chmod-critical',
  'kill-by-name',
  'kill-foreign',
  'remote-exec',
  'publish',
])

const NORMAL_RULES = new Set([
  'rm-recursive',
  'git-destructive',
  'service-control',
  'find-delete',
  'chmod-recursive',
])

const DENIED_RULES = new Set(['fork-bomb'])

export interface RemoteApprovalInput {
  id: string
  ruleId: string
  ruleTitle: string
  command?: string
  cwd?: string
  targetPath?: string
  /** 命令风险判定结果；deny 时无论规则都视为策略禁止。 */
  verdict?: 'allow' | 'ask' | 'deny'
}

export function classifyRemoteApproval(
  input: RemoteApprovalInput,
  permissions: readonly RemotePermission[],
): RemoteApprovalItem {
  let risk: RemoteApprovalRisk
  if (input.verdict === 'deny' || DENIED_RULES.has(input.ruleId)) {
    risk = 'denied'
  } else if (input.ruleId === 'sandbox-write-scope') {
    risk = 'out_of_scope'
  } else if (HIGH_RULES.has(input.ruleId)) {
    risk = 'high'
  } else if (NORMAL_RULES.has(input.ruleId)) {
    risk = 'normal'
  } else {
    // 未列入的规则按高危处理：新规则默认收紧，而不是默认可远程放行。
    risk = 'high'
  }

  const canApprove =
    risk === 'denied'
      ? false
      : risk === 'normal'
        ? permissions.includes('approve')
        : permissions.includes('approveHighRisk')
  const requiresLongPress = risk === 'high' || risk === 'out_of_scope'
  const note =
    risk === 'denied'
      ? '桌面策略禁止该操作，无法批准'
      : risk === 'out_of_scope'
        ? '写入超出授权目录，确认前请核对目标路径'
        : risk === 'high'
          ? '该操作风险较高，确认前请核对完整命令'
          : '普通风险操作'

  return {
    id: input.id,
    ruleId: input.ruleId,
    ruleTitle: input.ruleTitle,
    ...(input.command ? { command: input.command } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.targetPath ? { targetPath: input.targetPath } : {}),
    risk,
    canApprove,
    canReject: risk !== 'denied',
    requiresLongPress,
    note,
  }
}
