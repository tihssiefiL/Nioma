/**
 * 工具失败恢复分类与建议（第九轮 P1；第十七轮补齐可执行恢复语义）。
 *
 * 目标：把高频真实失败（edit 匹配失败、read 路径/目录错误、bash 命令不存在 /
 * 非零退出 / 超时、write 权限与授权拒绝、工具参数/名称错误）区分成「可恢复」
 * 与「不可恢复」，返回稳定错误码、类别、是否可重试、是否需刷新上下文、替代
 * 工具、是否需要授权、副作用是否不确定与明确下一步建议，帮助模型修正参数或
 * 换工具，而不是原样重试。
 *
 * 约束：
 * - 不自动扩大权限、不绕过 WorkspaceGrant / 审批 / 安全策略；
 * - 不把非幂等操作自动重试，也不建议用整文件 write 粗暴覆盖 edit 失败；
 * - 非零退出码不一律视为任务失败（测试失败/无匹配等应看具体语义）；
 * - 建议文本保持简洁（不拼接多段重复说明），避免显著增加上下文 Token 成本。
 */

export type ToolFailureRecoveryClass =
  | 'recoverable-parameter'
  | 'recoverable-retry-after-refresh'
  | 'recoverable-alternative'
  | 'environment-missing'
  | 'non-recoverable-permission'
  | 'non-recoverable-stopped'
  | 'inspect-result'

/** 稳定的机器可读错误码（用于评测统计与模型下一步决策，不依赖英文原文）。 */
export type ToolFailureCode =
  | 'TOOL_NOT_FOUND'
  | 'INVALID_ARGUMENT'
  | 'EDIT_TARGET_NOT_FOUND'
  | 'EDIT_TARGET_AMBIGUOUS'
  | 'EDIT_OVERLAPPING_CHANGES'
  | 'EDIT_NO_CHANGE'
  | 'FILE_WRITE_CONFLICT'
  | 'PATH_NOT_FOUND'
  | 'PATH_IS_DIRECTORY'
  | 'PERMISSION_DENIED'
  | 'USER_REJECTED'
  | 'USER_CANCELLED'
  | 'COMMAND_NOT_FOUND'
  | 'COMMAND_TIMEOUT'
  | 'COMMAND_FAILED'
  | 'OPTIONAL_PROBE_FAILED'
  | 'COMMAND_NO_MATCH'
  | 'TEST_FAILED'
  | 'DEPENDENCY_MISSING'
  | 'SANDBOX_WRITE_DENIED'
  | 'NETWORK_ERROR'
  | 'NO_SPACE'
  | 'INSPECT_RESULT'

export interface ToolFailureRecovery {
  /** 是否属于可通过模型行为恢复的失败。 */
  recoverable: boolean
  /** 细分类别（用于诊断与评测分类，不直接改变工具执行）。 */
  kind: ToolFailureRecoveryClass
  /** 稳定错误码。 */
  code: ToolFailureCode
  /** 是否允许在修正参数/刷新状态后重试同类操作。 */
  retryable: boolean
  /** 是否需要先重新读取文件/刷新上下文再重试。 */
  refreshContext: boolean
  /** 是否需要用户授权或调整权限边界（不能靠重试绕过）。 */
  requiresAuth: boolean
  /** 副作用结果是否不确定（不得盲目重放）。 */
  sideEffectUncertain: boolean
  /** 可选替代工具（只给已存在的专用工具名）。 */
  alternatives: string[]
  /** 可操作建议；追加到失败工具结果末尾，供模型下一步决策。 */
  hint: string
}

const SANDBOX_WRITE_PATTERN =
  /(?:SANDBOX_WRITE_DENIED|NIOMA_PATH_GUARD|Operation not permitted|sandbox.*(?:denied|deny|拒绝)|(?:写入|创建).*沙箱.*(?:拒绝|禁止))/i
const PERMISSION_PATTERN =
  /(?:EACCES|EPERM|permission denied|权限不足|无权限|WorkspaceGrant|PATH_OUTSIDE_GRANT|READ_ONLY|GRANT_READ_ONLY|PROJECT_PROTECTED|PATH_GUARD|工作目录越界|授权|不在.*授权)/i
const APPROVAL_REJECTED_PATTERN = /(?:APPROVAL_REJECTED|审批被拒绝|方案被拒绝|用户拒绝|PLAN_REQUIRED|计划未批准)/i
const CANCELLED_PATTERN = /(?:USER_CANCELLED|用户取消|已取消|Command aborted|Operation aborted|AbortError)/i
const NOT_FOUND_PATTERN = /(?:ENOENT|no such file or directory|文件不存在|路径不存在|File not found|Could not find file)/i
const IS_DIRECTORY_PATTERN = /(?:EISDIR|is a directory|目录而不是文件|目标路径是目录|illegal operation on a directory)/i
const EDIT_NOT_FOUND_PATTERN = /(?:EDIT_TARGET_NOT_FOUND|Could not find the exact text|Could not find edits\[\d+\])/i
const EDIT_AMBIGUOUS_PATTERN = /(?:EDIT_TARGET_AMBIGUOUS|Found \d+ occurrences)/i
const EDIT_NO_CHANGE_PATTERN = /(?:EDIT_NO_CHANGE|No changes made to)/i
const FILE_WRITE_CONFLICT_PATTERN = /(?:FILE_WRITE_CONFLICT|文件已被其他会话或外部修改|已拒绝覆盖|在本运行读取后|在本次编辑读取之后)/i
const EDIT_OVERLAP_PATTERN = /(?:EDIT_OVERLAPPING_CHANGES|overlap in)/i
const COMMAND_NOT_FOUND_PATTERN =
  /(?:command not found|CommandNotFoundException|not recognized|不是内部或外部命令|exit(?:ed with)? code 127|Command exited with code 127)/i
const TIMEOUT_PATTERN = /(?:Command timed out|TIMEOUT|timeout:)/i
const DEPENDENCY_PATTERN =
  /(?:Cannot find module|Cannot find package|Module not found|ERR_MODULE_NOT_FOUND|No module named|DEPENDENCY_MISSING)/i
const TEST_FAILURE_PATTERN =
  /(?:\bFAIL\b|failed tests?|Tests?\s+\d+\s+failed|AssertionError|expected .* to (?:be|equal)|测试失败|not ok \d+)/i
const COMMAND_FAILED_PATTERN = /(?:Command exited with code|exited with code|COMMAND_FAILED|non-zero exit)/i
const NETWORK_PATTERN = /(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Could not resolve host|NETWORK_ERROR|socket hang up)/i
const ENOSPC_PATTERN = /(?:ENOSPC|no space left on device|磁盘空间不足)/i
const INVALID_ARGUMENT_PATTERN =
  /(?:INVALID_ARGUMENT|invalid argument|参数无效|参数类型|Validation failed|validation error|must have required property|must be (?:a|an) (?:string|number|boolean|array|object)|Expected (?:string|number|boolean|array|object)|TypeError:|is not of type)/i
const TOOL_NOT_FOUND_PATTERN = /(?:Tool ["'`]?[\w-]+["'`]? (?:not found|is not available)|Unknown tool|未知工具|工具不存在)/i

function recovery(
  code: ToolFailureCode,
  kind: ToolFailureRecoveryClass,
  recoverable: boolean,
  hint: string,
  flags: Partial<{
    retryable: boolean
    refreshContext: boolean
    requiresAuth: boolean
    sideEffectUncertain: boolean
    alternatives: string[]
  }> = {},
): ToolFailureRecovery {
  return {
    recoverable,
    kind,
    code,
    retryable: flags.retryable ?? recoverable,
    refreshContext: flags.refreshContext ?? false,
    requiresAuth: flags.requiresAuth ?? false,
    sideEffectUncertain: flags.sideEffectUncertain ?? false,
    alternatives: flags.alternatives ?? [],
    hint,
  }
}

export interface BashExitContext {
  /** 工具调用参数（bash 的 command 等）；只用于语义分类，不落盘保存。 */
  input?: unknown
  /** 可信结构化退出码；缺省时从输出文本解析。 */
  exitCode?: number | null
}

export type BashExitSemantics =
  | 'success'
  | 'expected-no-match'
  | 'optional-probe-failed'
  | 'real-error'

function bashCommandOf(input: unknown): string {
  if (typeof input === 'string') return input
  if (!input || typeof input !== 'object') return ''
  const record = input as { command?: unknown; cmd?: unknown }
  if (typeof record.command === 'string') return record.command
  if (typeof record.cmd === 'string') return record.cmd
  return ''
}

const BASH_ERROR_LINE_PATTERN =
  /(?:error:|Error:|No such file|not found|ENOENT|EACCES|Permission denied|command not found|Traceback|SyntaxError|TypeScript|TS\d{4}|panic:|Segmentation fault|FAIL|AssertionError|Cannot find)/i

/**
 * 区分 bash 非零退出码的真实语义：正常无匹配 / 可选文件探测失败 / 真实错误。
 *
 * 只用于恢复提示，不吞掉非零退出码、不改写工具 isError 状态：真实错误仍然报错；
 * 可选探测失败与 grep 无匹配给模型更准确下一步，避免不必要的重复重试。
 */
export function classifyBashExitSemantics(input: {
  exitCode?: number | null
  command?: string
  output?: string
}): BashExitSemantics {
  const exitCode = input.exitCode
  if (exitCode === 0) return 'success'
  if (exitCode === null || exitCode === undefined) return 'real-error'
  const command = (input.command ?? '').trim()
  const output = input.output ?? ''
  const lines = output
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^Command exited with code -?\d+$/i.test(line) &&
        !/^\[恢复建议\]/.test(line),
    )
  const hasErrorLikeLine = lines.some((line) => BASH_ERROR_LINE_PATTERN.test(line))

  if (!command) return 'real-error'
  const compound = /&&|\|\||[;|\n]/.test(command)
  // grep/rg 的退出码 1 表示正常无匹配（不是命令故障），且输出没有错误行。
  if (exitCode === 1 && !compound && /^(?:rg|grep|ag|ack)\b/.test(command) && !hasErrorLikeLine) {
    return 'expected-no-match'
  }
  // 组合只读探测里某个可选文件/子命令失败：exit 1，stderr 被显式重定向或输出中
  // 只有正常目录/文件内容，没有错误行；不把它当成项目故障或产品缺陷。
  const suppressesStderr = /2>\s*\/dev\/null/.test(command)
  const optionalPackageProbe =
    /(?:cat|test|stat|ls|node\s+-e\s+[^;|&]*readFileSync)[^;|&\n]*package\.json/i.test(command) &&
    (suppressesStderr || /\|\|\s*(?:true|:)/.test(command))
  if (
    exitCode === 1 &&
    (suppressesStderr || optionalPackageProbe || (compound && lines.length > 0)) &&
    !hasErrorLikeLine
  ) {
    return 'optional-probe-failed'
  }
  return 'real-error'
}

/**
 * 根据工具名与失败文本给出恢复分类与建议。纯函数、无副作用，便于测试与评测。
 * 未识别时返回 INSPECT_RESULT（要求模型查看输出后决定，而非盲目重试）。
 */
export function describeToolFailureRecovery(
  toolName: string,
  errorText: string,
  context?: BashExitContext,
): ToolFailureRecovery {
  const text = errorText ?? ''
  const tool = toolName.toLowerCase()

  if (TOOL_NOT_FOUND_PATTERN.test(text)) {
    return recovery(
      'TOOL_NOT_FOUND',
      'recoverable-alternative',
      true,
      '工具名不存在：使用本轮实际提供的工具名，必要时先用可用能力对应的专用工具；不要重复调用不存在的工具名。',
      { alternatives: ['bash', 'read', 'write', 'edit'] },
    )
  }
  if (APPROVAL_REJECTED_PATTERN.test(text)) {
    return recovery(
      'USER_REJECTED',
      'non-recoverable-stopped',
      false,
      '这是用户/审批门禁的明确拒绝，不是参数问题。停止当前被拒操作，不要换等价方式绕过；向用户说明阻塞或询问是否调整要求。',
      { retryable: false },
    )
  }
  if (CANCELLED_PATTERN.test(text)) {
    return recovery(
      'USER_CANCELLED',
      'non-recoverable-stopped',
      false,
      '操作已被用户取消。不要重放，确认用户是否仍要继续以及新的目标；若副作用可能已部分发生，先核对实际状态。',
      { retryable: false, sideEffectUncertain: true },
    )
  }
  if (SANDBOX_WRITE_PATTERN.test(text) && !DEPENDENCY_PATTERN.test(text.replace(/.*Module not found.*/gi, ''))) {
    return recovery(
      'SANDBOX_WRITE_DENIED',
      'non-recoverable-permission',
      false,
      '写入被安全沙箱拒绝（如共享 /tmp 不在授权工作区）。不要扩大权限或绕过沙箱：请改用已授权的项目工作区目录，或使用任务私有工作区/TMPDIR 内的临时文件；仍无法写入时向用户说明边界。',
      { retryable: false, requiresAuth: false },
    )
  }
  if (SANDBOX_WRITE_PATTERN.test(text)) {
    return recovery(
      'SANDBOX_WRITE_DENIED',
      'non-recoverable-permission',
      false,
      '写入被安全沙箱拒绝（如共享 /tmp 不在授权工作区），后续的 Module not found 只是未创建文件的连带结果，不是依赖缺失。不要安装依赖或绕过沙箱：请改用已授权的项目工作区目录，或使用任务私有工作区/TMPDIR 内的临时文件。',
      { retryable: false, requiresAuth: false },
    )
  }
  if (PERMISSION_PATTERN.test(text)) {
    return recovery(
      'PERMISSION_DENIED',
      'non-recoverable-permission',
      false,
      '权限/授权边界不允许此次操作，不能通过重试或换路径绕过；请在已授权范围内操作，或向用户说明需要授权。',
      { retryable: false, requiresAuth: true },
    )
  }
  if (ENOSPC_PATTERN.test(text)) {
    return recovery(
      'NO_SPACE',
      'environment-missing',
      false,
      '磁盘空间不足，属于环境问题；先告知用户清理空间，不要继续重复写入。',
      { retryable: false },
    )
  }
  if (FILE_WRITE_CONFLICT_PATTERN.test(text)) {
    return recovery(
      'FILE_WRITE_CONFLICT',
      'recoverable-retry-after-refresh',
      true,
      '文件在本次读取后已被其他会话或外部修改，写入被拒绝。先用 read 重新读取最新内容，再基于最新内容重新生成编辑/写入；不要原样重试或强制覆盖。',
      { retryable: true, refreshContext: true, alternatives: ['read'] },
    )
  }
  if (INVALID_ARGUMENT_PATTERN.test(text) && tool !== 'edit') {
    return recovery(
      'INVALID_ARGUMENT',
      'recoverable-parameter',
      true,
      '工具参数无效或类型不匹配。对照该工具的必填参数与类型修正输入后再调用；不要原样重复同一参数。',
      { retryable: true },
    )
  }

  if (tool === 'edit') {
    if (EDIT_AMBIGUOUS_PATTERN.test(text)) {
      return recovery(
        'EDIT_TARGET_AMBIGUOUS',
        'recoverable-parameter',
        true,
        'oldText 在文件中出现多次。先用 read 查看目标附近内容，把 oldText 扩大为能唯一确定的片段后重试；不要用整文件 write 覆盖。',
        { retryable: true, refreshContext: true, alternatives: ['read'] },
      )
    }
    if (EDIT_OVERLAP_PATTERN.test(text)) {
      return recovery(
        'EDIT_OVERLAPPING_CHANGES',
        'recoverable-parameter',
        true,
        '多个 edits 的范围重叠。把它们合并为一条不重叠的编辑后重试。',
        { retryable: true },
      )
    }
    if (EDIT_NO_CHANGE_PATTERN.test(text)) {
      return recovery(
        'EDIT_NO_CHANGE',
        'inspect-result',
        false,
        'oldText 与 newText 相同，文件没有变化。确认目标内容是否已经改好，不需要重复编辑。',
        { retryable: false },
      )
    }
    if (INVALID_ARGUMENT_PATTERN.test(text)) {
      return recovery(
        'INVALID_ARGUMENT',
        'recoverable-parameter',
        true,
        'edit 参数无效：edits 必须是非空数组，每项包含 oldText/newText 字符串；修正参数后再调用。',
        { retryable: true },
      )
    }
    if (EDIT_NOT_FOUND_PATTERN.test(text) || NOT_FOUND_PATTERN.test(text)) {
      return recovery(
        'EDIT_TARGET_NOT_FOUND',
        'recoverable-retry-after-refresh',
        true,
        '文件当前内容与 oldText 不一致（可能已被修改、换行/空白不同，或目标内容已经生效）。先用 read 重新读取最新内容，再按真实内容构造 oldText；不要原样重试或整文件覆盖。',
        { retryable: true, refreshContext: true, alternatives: ['read'] },
      )
    }
  }

  if (tool === 'read') {
    if (IS_DIRECTORY_PATTERN.test(text)) {
      return recovery(
        'PATH_IS_DIRECTORY',
        'recoverable-alternative',
        true,
        'read 只能读取文件，不能读取目录。用 ls 或 find 列出目录内容，再把具体文件路径传给 read。',
        { retryable: true, alternatives: ['find', 'grep'] },
      )
    }
    if (NOT_FOUND_PATTERN.test(text)) {
      return recovery(
        'PATH_NOT_FOUND',
        'recoverable-parameter',
        true,
        '路径不存在。用 find 或 ls 核对项目内实际文件名、大小写与相对路径，再重新 read；若该文件本来可选，可以跳过并说明。',
        { retryable: true, alternatives: ['find', 'grep'] },
      )
    }
  }

  if (tool === 'write') {
    if (IS_DIRECTORY_PATTERN.test(text)) {
      return recovery(
        'PATH_IS_DIRECTORY',
        'recoverable-parameter',
        true,
        '目标路径已存在同名目录，无法当文件写入。换一个文件名；如果目录是误建的，先用 bash 核实后再处理（不要盲目递归删除）。',
        { retryable: true },
      )
    }
    if (NOT_FOUND_PATTERN.test(text)) {
      return recovery(
        'PATH_NOT_FOUND',
        'recoverable-parameter',
        true,
        '父目录不存在。先创建父目录（工具通常会自动建目录，若仍失败可用 bash mkdir -p），再写入文件。',
        { retryable: true },
      )
    }
  }

  if (COMMAND_NOT_FOUND_PATTERN.test(text) || (tool === 'bash' && /exit(?:ed with)? code 127/i.test(text))) {
    return recovery(
      'COMMAND_NOT_FOUND',
      'environment-missing',
      true,
      '命令在当前环境不存在（PATH/依赖问题）。先用 which/command -v 或查看项目脚本确认可用命令；换用已安装工具或如实报告环境缺失，不要原样重试。',
      { retryable: true, alternatives: ['bash_background', 'read', 'find'] },
    )
  }
  if (TIMEOUT_PATTERN.test(text)) {
    return recovery(
      'COMMAND_TIMEOUT',
      'recoverable-alternative',
      true,
      '命令超时。先核对实际状态（避免重复副作用），再缩小执行范围或改用后台作业（bash_background）执行并读取结果；不要原样长等待。',
      { retryable: true, sideEffectUncertain: true, alternatives: ['bash_background', 'job_output'] },
    )
  }
  if (DEPENDENCY_PATTERN.test(text)) {
    return recovery(
      'DEPENDENCY_MISSING',
      'environment-missing',
      true,
      '依赖缺失（模块/包未安装）。确认项目包管理器与锁文件；如获授权可安装依赖，否则如实报告缺失依赖。',
      { retryable: true },
    )
  }
  if (NETWORK_PATTERN.test(text)) {
    return recovery(
      'NETWORK_ERROR',
      'recoverable-retry-after-refresh',
      true,
      '网络请求失败。确认地址/服务是否可用后再有限重试，不要连续原样重试；若操作可能有副作用，先核对实际状态。',
      { retryable: true, refreshContext: true, sideEffectUncertain: true, alternatives: ['bash'] },
    )
  }
  if (tool === 'bash' || tool === 'shell_run' || tool === 'bash_background') {
    const exitMatch = /exited with code (-?\d+)/i.exec(text)
    const exitCode =
      typeof context?.exitCode === 'number'
        ? context.exitCode
        : exitMatch
          ? Number(exitMatch[1])
          : null
    if (TEST_FAILURE_PATTERN.test(text)) {
      return recovery(
        'TEST_FAILED',
        'recoverable-retry-after-refresh',
        true,
        '测试/断言失败：先阅读失败输出定位具体用例并修复代码，再重新运行同一测试；失败时不要报告测试通过。',
        { retryable: true, refreshContext: true, alternatives: ['read', 'edit'] },
      )
    }
    const command = bashCommandOf(context?.input)
    const semantics = classifyBashExitSemantics({ exitCode, command, output: text })
    if (semantics === 'expected-no-match') {
      return recovery(
        'COMMAND_NO_MATCH',
        'inspect-result',
        true,
        'grep/rg 返回退出码 1 通常表示正常无匹配，不是命令执行故障；如果想继续搜索可调整关键字/范围，或改用 grep/find 工具，不要把它当成项目错误。',
        { retryable: false, alternatives: ['grep', 'find'] },
      )
    }
    if (semantics === 'optional-probe-failed') {
      return recovery(
        'OPTIONAL_PROBE_FAILED',
        'inspect-result',
        true,
        '组合探测中有可选文件/子命令（如不存在时的 package.json 探测）以退出码 1 结束（stderr 为空或已重定向），通常不是项目故障；需要的信息请拆成 read/grep/find 在同一次回复中并行获取，组合命令用 ; 而不是 &&，真正需要的命令失败时再按输出修复。',
        { retryable: true, sideEffectUncertain: false, alternatives: ['read', 'grep', 'find'] },
      )
    }
    if (COMMAND_FAILED_PATTERN.test(text)) {
      return recovery(
        'COMMAND_FAILED',
        'inspect-result',
        true,
        '命令以非零退出码结束，不等于任务失败：先读输出判断原因（无匹配/测试失败/参数错误/环境缺失），据此修复后重试；必要时说明该非零退出是预期结果。' +
          (exitCode !== null ? `（exitCode=${exitCode}）` : ''),
        { retryable: true, sideEffectUncertain: true, alternatives: ['read', 'grep', 'bash_background'] },
      )
    }
  }

  if (NOT_FOUND_PATTERN.test(text)) {
    return recovery(
      'PATH_NOT_FOUND',
      'recoverable-parameter',
      true,
      '目标路径不存在。核对路径与工作目录后再重试。',
      { retryable: true, alternatives: ['find'] },
    )
  }
  return recovery(
    'INSPECT_RESULT',
    'inspect-result',
    false,
    '请先阅读完整错误输出定位原因；不要原样重复同一调用，必要时更换参数、工具或向用户说明阻塞。',
    { retryable: false, sideEffectUncertain: true },
  )
}

/** 生成追加到失败工具结果末尾的简洁结构化建议文本。 */
export function recoveryHintText(
  toolName: string,
  errorText: string,
  context?: BashExitContext,
): string {
  const recovery = describeToolFailureRecovery(toolName, errorText, context)
  const flags: string[] = [
    `码=${recovery.code}`,
    `类=${recovery.kind}`,
    `可重试=${recovery.retryable ? '是' : '否'}`,
  ]
  if (recovery.refreshContext) flags.push('需刷新=是')
  if (recovery.requiresAuth) flags.push('需授权=是')
  if (recovery.sideEffectUncertain) flags.push('副作用不确定=是')
  if (recovery.alternatives.length > 0) flags.push(`替代=${recovery.alternatives.join('/')}`)
  return `\n\n[恢复建议] ${flags.join('；')}；下一步：${recovery.hint}`
}
