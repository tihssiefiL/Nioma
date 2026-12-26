/**
 * 工具失败恢复分类与建议（第九轮 P1）。
 *
 * 目标：把高频真实失败（edit 匹配失败、read 路径/目录错误、bash 命令不存在 /
 * 非零退出 / 超时、write 权限与授权拒绝）区分成「可恢复」与「不可恢复」，
 * 返回明确可操作的恢复建议，帮助模型修正参数或换工具，而不是原样重试。
 *
 * 约束：
 * - 不自动扩大权限、不绕过 WorkspaceGrant / 审批 / 安全策略；
 * - 不把非幂等操作自动重试，也不建议用整文件 write 粗暴覆盖 edit 失败；
 * - 非零退出码不一律视为任务失败（测试失败/无匹配等应看具体语义）。
 */

export type ToolFailureRecoveryClass =
  | 'recoverable-parameter'
  | 'recoverable-retry-after-refresh'
  | 'recoverable-alternative'
  | 'environment-missing'
  | 'non-recoverable-permission'
  | 'non-recoverable-stopped'
  | 'inspect-result'

export interface ToolFailureRecovery {
  /** 是否属于可通过模型行为恢复的失败。 */
  recoverable: boolean
  /** 细分类别（用于诊断与评测分类，不直接改变工具执行）。 */
  kind: ToolFailureRecoveryClass
  /** 可操作建议；追加到失败工具结果末尾，供模型下一步决策。 */
  hint: string
}

const PERMISSION_PATTERN =
  /(?:EACCES|EPERM|permission denied|权限不足|无权限|WorkspaceGrant|PATH_OUTSIDE_GRANT|READ_ONLY|PROJECT_PROTECTED|PATH_GUARD|工作目录越界|授权|不在.*授权)/i
const APPROVAL_REJECTED_PATTERN = /(?:APPROVAL_REJECTED|审批被拒绝|方案被拒绝|用户拒绝|PLAN_REQUIRED|计划未批准)/i
const CANCELLED_PATTERN = /(?:USER_CANCELLED|用户取消|已取消|Command aborted|Operation aborted)/i
const NOT_FOUND_PATTERN = /(?:ENOENT|no such file or directory|文件不存在|路径不存在|File not found|Could not find file)/i
const IS_DIRECTORY_PATTERN = /(?:EISDIR|is a directory|目录而不是文件|目标路径是目录|illegal operation on a directory)/i
const EDIT_NOT_FOUND_PATTERN = /(?:EDIT_TARGET_NOT_FOUND|Could not find the exact text)/i
const EDIT_AMBIGUOUS_PATTERN = /(?:EDIT_TARGET_AMBIGUOUS|Found \d+ occurrences)/i
const EDIT_NO_CHANGE_PATTERN = /(?:EDIT_NO_CHANGE|No changes made to)/i
const FILE_WRITE_CONFLICT_PATTERN = /(?:FILE_WRITE_CONFLICT|文件已被其他会话或外部修改|已拒绝覆盖)/i
const EDIT_OVERLAP_PATTERN = /(?:EDIT_OVERLAPPING_CHANGES|overlap in)/i
const COMMAND_NOT_FOUND_PATTERN =
  /(?:command not found|CommandNotFoundException|not recognized|不是内部或外部命令|exit(?:ed with)? code 127|Command exited with code 127)/i
const TIMEOUT_PATTERN = /(?:Command timed out|TIMEOUT|timeout:)/i
const DEPENDENCY_PATTERN =
  /(?:Cannot find module|Cannot find package|Module not found|ERR_MODULE_NOT_FOUND|No module named|DEPENDENCY_MISSING)/i
const TEST_FAILURE_PATTERN =
  /(?:\bFAIL\b|failed tests?|Tests?\s+\d+\s+failed|AssertionError|expected .* to (?:be|equal)|测试失败|not ok \d+)/i
const COMMAND_FAILED_PATTERN = /(?:Command exited with code|exited with code|COMMAND_FAILED|non-zero exit)/i
const NETWORK_PATTERN = /(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Could not resolve host|NETWORK_ERROR)/i
const ENOSPC_PATTERN = /(?:ENOSPC|no space left on device|磁盘空间不足)/i

/**
 * 根据工具名与失败文本给出恢复分类与建议。纯函数、无副作用，便于测试与评测。
 * 未识别时返回 inspect-result（要求模型查看输出后决定，而非盲目重试）。
 */
export function describeToolFailureRecovery(toolName: string, errorText: string): ToolFailureRecovery {
  const text = errorText ?? ''
  const tool = toolName.toLowerCase()

  if (APPROVAL_REJECTED_PATTERN.test(text)) {
    return {
      recoverable: false,
      kind: 'non-recoverable-stopped',
      hint: '这是用户/审批门禁的明确拒绝，不是参数问题。停止当前被拒操作，不要换等价方式绕过；向用户说明阻塞或询问是否调整要求。',
    }
  }
  if (CANCELLED_PATTERN.test(text)) {
    return {
      recoverable: false,
      kind: 'non-recoverable-stopped',
      hint: '操作已被用户取消。不要重放，确认用户是否仍要继续以及新的目标。',
    }
  }
  if (PERMISSION_PATTERN.test(text)) {
    return {
      recoverable: false,
      kind: 'non-recoverable-permission',
      hint: '权限/授权边界不允许此次操作，不能通过重试或换路径绕过；请在已授权范围内操作，或向用户说明需要授权。',
    }
  }
  if (ENOSPC_PATTERN.test(text)) {
    return {
      recoverable: false,
      kind: 'environment-missing',
      hint: '磁盘空间不足，属于环境问题；先告知用户清理空间，不要继续重复写入。',
    }
  }

  if (FILE_WRITE_CONFLICT_PATTERN.test(text)) {
    return {
      recoverable: true,
      kind: 'recoverable-retry-after-refresh',
      hint: '文件在本次读取后已被其他会话或外部修改，写入被拒绝。先用 read 重新读取最新内容，再基于最新内容重新生成编辑/写入；不要原样重试或强制覆盖，也不要重复执行非幂等操作。',
    }
  }

  if (tool === 'edit') {
    if (EDIT_AMBIGUOUS_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'recoverable-parameter',
        hint: 'oldText 在文件中出现多次。先用 read 查看目标附近内容，把 oldText 扩大为能唯一确定的片段后重试；不要用整文件 write 覆盖。',
      }
    }
    if (EDIT_NOT_FOUND_PATTERN.test(text) || NOT_FOUND_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'recoverable-retry-after-refresh',
        hint: '文件当前内容与 oldText 不一致（可能已被修改或换行/空白不同）。先用 read 重新读取该文件最新内容，再按真实内容构造 oldText；不要原样重试或整文件覆盖。',
      }
    }
    if (EDIT_OVERLAP_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'recoverable-parameter',
        hint: '多个 edits 的范围重叠。把它们合并为一条不重叠的编辑后重试。',
      }
    }
    if (EDIT_NO_CHANGE_PATTERN.test(text)) {
      return {
        recoverable: false,
        kind: 'inspect-result',
        hint: 'oldText 与 newText 相同，文件没有变化。确认目标内容是否已经改好，不需要重复编辑。',
      }
    }
  }

  if (tool === 'read') {
    if (IS_DIRECTORY_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'recoverable-alternative',
        hint: 'read 只能读取文件，不能读取目录。用 ls 或 find 列出目录内容，再把具体文件路径传给 read。',
      }
    }
    if (NOT_FOUND_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'recoverable-parameter',
        hint: '路径不存在。用 find 或 ls 核对项目内实际文件名、大小写与相对路径，再重新 read；若该文件本来可选，可以跳过并说明。',
      }
    }
  }

  if (tool === 'write') {
    if (IS_DIRECTORY_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'recoverable-parameter',
        hint: '目标路径已存在同名目录，无法当文件写入。换一个文件名；如果目录是误建的，先用 bash 核实后再处理（不要盲目递归删除）。',
      }
    }
    if (NOT_FOUND_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'recoverable-parameter',
        hint: '父目录不存在。先创建父目录（工具通常会自动建目录，若仍失败可用 bash mkdir -p），再写入文件。',
      }
    }
  }

  if (COMMAND_NOT_FOUND_PATTERN.test(text) || (tool === 'bash' && /exit(?:ed with)? code 127/i.test(text))) {
    return {
      recoverable: true,
      kind: 'environment-missing',
      hint: '命令在当前环境不存在（PATH/依赖问题）。先用 which/command -v 或查看项目脚本确认可用命令；换用已安装工具或如实报告环境缺失，不要原样重试。',
    }
  }
  if (TIMEOUT_PATTERN.test(text)) {
    return {
      recoverable: true,
      kind: 'recoverable-alternative',
      hint: '命令超时。缩小执行范围或改用后台作业（bash_background）执行，再读取结果；不要原样长等待。',
    }
  }
  if (DEPENDENCY_PATTERN.test(text)) {
    return {
      recoverable: true,
      kind: 'environment-missing',
      hint: '依赖缺失（模块/包未安装）。确认项目包管理器与锁文件；如获授权可安装依赖，否则如实报告缺失依赖。',
    }
  }
  if (NETWORK_PATTERN.test(text)) {
    return {
      recoverable: true,
      kind: 'recoverable-retry-after-refresh',
      hint: '网络请求失败。确认地址/服务是否可用后再有限重试，不要连续原样重试。',
    }
  }
  if (tool === 'bash' || tool === 'shell_run' || tool === 'bash_background') {
    const exitMatch = /exited with code (-?\d+)/i.exec(text)
    const exitCode = exitMatch ? Number(exitMatch[1]) : null
    if (TEST_FAILURE_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'recoverable-retry-after-refresh',
        hint: '测试/断言失败：先阅读失败输出定位具体用例并修复代码，再重新运行同一测试；失败时不要报告测试通过。',
      }
    }
    if (COMMAND_FAILED_PATTERN.test(text)) {
      return {
        recoverable: true,
        kind: 'inspect-result',
        hint:
          '命令以非零退出码结束，不等于任务失败：先读输出判断原因（无匹配/测试失败/参数错误/环境缺失），据此修复后重试；必要时说明该非零退出是预期结果。' +
          (exitCode !== null ? `（exitCode=${exitCode}）` : ''),
      }
    }
  }

  if (NOT_FOUND_PATTERN.test(text)) {
    return {
      recoverable: true,
      kind: 'recoverable-parameter',
      hint: '目标路径不存在。核对路径与工作目录后再重试。',
    }
  }
  return {
    recoverable: false,
    kind: 'inspect-result',
    hint: '请先阅读完整错误输出定位原因；不要原样重复同一调用，必要时更换参数、工具或向用户说明阻塞。',
  }
}

/** 生成追加到失败工具结果末尾的建议文本。 */
export function recoveryHintText(toolName: string, errorText: string): string {
  const recovery = describeToolFailureRecovery(toolName, errorText)
  return `\n\n[恢复建议] ${recovery.hint}`
}
