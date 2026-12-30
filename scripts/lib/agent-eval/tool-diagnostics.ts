/**
 * 工具调用失败诊断（第四轮 P1）：纯函数、脱敏、可聚合。
 *
 * 数据来源：评测运行从 `sessions/<id>/events.jsonl` 解析出的步骤（`StepLite`）。
 * 这些步骤带有工具参数与输出，但诊断结果**绝不复制**它们：只保留工具名、序号、
 * 状态、耗时、错误码 / 分类、阶段、重复与恢复关系等可聚合枚举与计数。
 * 不保存：原始参数、原始输出、文件内容、用户输入、绝对路径、凭据。
 *
 * 失败分类只依据确定性证据（错误码前缀 / 已知错误文案），无法可靠归类时记
 * `UNKNOWN`，不按关键词猜产品缺陷。分类不改变任何工具执行行为。
 */

import type { RecoveryOutcome, StepLite, ToolStats } from './types'

export const TOOL_FAILURE_CATEGORIES = [
  'INVALID_ARGUMENT',
  'MISSING_ARGUMENT',
  'INVALID_PATH',
  'PATH_OUTSIDE_GRANT',
  'FILE_NOT_FOUND',
  'TARGET_EXISTS',
  // 第五轮 P1：EISDIR 与 ENOTDIR 是不同错误，不再统一归为 NOT_A_DIRECTORY
  'TARGET_IS_DIRECTORY',
  'NOT_A_DIRECTORY',
  'CONTENT_MISMATCH',
  'PERMISSION_DENIED',
  'APPROVAL_REJECTED',
  'PLAN_REQUIRED',
  'COMMAND_FAILED',
  'COMMAND_NOT_FOUND',
  'COMMAND_INVALID_ARGUMENT',
  'COMMAND_TIMEOUT',
  'COMMAND_CANCELLED',
  'TEST_FAILED',
  'BUILD_FAILED',
  'GIT_ERROR',
  'NO_MATCH',
  'DIFF_FOUND',
  'WORKING_DIRECTORY_INVALID',
  'DEPENDENCY_MISSING',
  'PROCESS_SIGNALLED',
  'TOOL_UNAVAILABLE',
  'TOOL_TIMEOUT',
  'NETWORK_ERROR',
  'RESOURCE_LIMIT',
  'MEMORY_SCOPE_DENIED',
  'MCP_ERROR',
  'USER_CANCELLED',
  'INTERNAL_ERROR',
  'UNKNOWN',
] as const
export type ToolFailureCategory = (typeof TOOL_FAILURE_CATEGORIES)[number]

export const TOOL_FAILURE_STAGES = [
  'parameter',
  'path',
  'permission',
  'approval',
  'plan',
  'execution',
  'timeout',
  'unknown',
] as const
export type ToolFailureStage = (typeof TOOL_FAILURE_STAGES)[number]

/** 命令类别（固定枚举；只从命令行在内存中推导，不保存命令行原文）。 */
export const COMMAND_CATEGORIES = [
  'file-view',
  'text-search',
  'directory',
  'git-query',
  'git-modify',
  'package-manager',
  'test',
  'build',
  'environment-check',
  'other',
] as const
export type CommandCategory = (typeof COMMAND_CATEGORIES)[number]

/** 诊断置信度：high = 协议码 / 可信结构化事实；medium = 已知工具文案；low = 弱证据；unknown = 无法归类。 */
export type DiagnosticConfidence = 'high' | 'medium' | 'low' | 'unknown'

const SHELL_COMPOUND = /[&|;<>`$()]|\r|\n/
const ENV_PREFIX = new Set(['env', 'sudo', 'command', 'nohup', 'exec', 'time', 'nice'])
const TEST_COMMANDS = new Set([
  'vitest',
  'jest',
  'mocha',
  'ava',
  'tap',
  'pytest',
  'py.test',
  'tox',
  'rspec',
  'phpunit',
  'ctest',
])
const BUILD_COMMANDS = new Set(['tsc', 'vite', 'webpack', 'rollup', 'esbuild', 'make', 'cmake', 'ninja', 'gradle', 'gradlew', 'mvn'])
const PACKAGE_MANAGERS = new Set(['npm', 'yarn', 'pnpm', 'bun', 'bunx', 'npx'])
const TEXT_SEARCH_COMMANDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack'])
const DIRECTORY_COMMANDS = new Set(['ls', 'll', 'tree', 'find', 'mkdir', 'rmdir', 'cp', 'mv', 'rm', 'touch', 'ln'])
const FILE_VIEW_COMMANDS = new Set(['cat', 'head', 'tail', 'less', 'more', 'wc', 'nl', 'file', 'stat', 'diff', 'od', 'hexdump', 'strings'])
const ENVIRONMENT_COMMANDS = new Set(['env', 'printenv', 'which', 'whereis', 'uname', 'whoami', 'id', 'date', 'pwd'])
const GIT_QUERY_SUBCOMMANDS = new Set([
  'status',
  'log',
  'diff',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'ls-tree',
  'remote',
  'config',
  'blame',
  'describe',
  'shortlog',
  'reflog',
  'tag',
  'grep',
  'worktree',
])

function splitCommandWords(command: string): string[] {
  const words: string[] = []
  let current = ''
  let quote: string | null = null
  for (const char of command) {
    if (quote) {
      if (char === quote) quote = null
      else current += char
      continue
    }
    if (char === '"' || char === "'") {
      quote = char
      continue
    }
    if (/\s/.test(char)) {
      if (current) {
        words.push(current)
        current = ''
      }
      continue
    }
    current += char
  }
  if (current) words.push(current)
  return words
}

function firstNonFlag(words: readonly string[]): string | null {
  return words.find((word) => !word.startsWith('-')) ?? null
}

function packageManagerCategory(args: readonly string[]): CommandCategory {
  const sub = firstNonFlag(args) ?? ''
  if (sub === 'test') return 'test'
  if (sub === 'run' || sub === 'run-script' || sub === 'exec' || sub === 'x') {
    const rest = args[args.indexOf(sub) + 1] ?? ''
    const script = [rest, ...args.slice(args.indexOf(sub) + 2)].find((w) => w && !w.startsWith('-')) ?? ''
    if (/^(?:test|tests|check)$/i.test(script) || /(?:^|[-_])test(?:$|[-_])/i.test(script)) return 'test'
    if (/build/i.test(script)) return 'build'
    return 'package-manager'
  }
  if (TEST_COMMANDS.has(sub)) return 'test'
  if (BUILD_COMMANDS.has(sub)) return 'build'
  return 'package-manager'
}

/**
 * 从命令行（只读，不保存）推导固定命令类别。
 * 复合命令 / 管道 / 重定向 / 子命令环境不做乐观判断，一律 other。
 */
export function classifyCommand(command: string): CommandCategory {
  const trimmed = command.trim()
  if (!trimmed || SHELL_COMPOUND.test(trimmed)) return 'other'
  const words = splitCommandWords(trimmed)
  let index = 0
  while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[index]!)) index += 1
  while (index < words.length && ENV_PREFIX.has(words[index]!)) index += 1
  const word = words[index]
  if (!word) return 'other'
  const name = (word.split('/').pop() ?? word).replace(/\.exe$/i, '')
  const args = words.slice(index + 1)

  if (name === 'git') {
    let cursor = 0
    while (cursor < args.length && args[cursor]!.startsWith('-')) {
      const flag = args[cursor]
      if (flag === '-C' || flag === '-c' || flag === '--git-dir' || flag === '--work-tree') cursor += 1
      cursor += 1
    }
    const sub = args[cursor] ?? ''
    if (sub === 'grep') return 'text-search'
    if (GIT_QUERY_SUBCOMMANDS.has(sub)) return 'git-query'
    return 'git-modify'
  }
  if (name === 'bun' || name === 'bunx' || name === 'npx') return packageManagerCategory(args)
  if (name === 'npm' || name === 'yarn' || name === 'pnpm') return packageManagerCategory(args)
  if (name === 'cargo') {
    const sub = firstNonFlag(args) ?? ''
    if (sub === 'test') return 'test'
    if (sub === 'build' || sub === 'check' || sub === 'clippy') return 'build'
    return 'package-manager'
  }
  if (name === 'go') {
    const sub = firstNonFlag(args) ?? ''
    if (sub === 'test') return 'test'
    if (sub === 'build' || sub === 'vet') return 'build'
    return 'other'
  }
  if (name === 'node' || /^node\d+$/.test(name)) {
    if (args.includes('--test')) return 'test'
    if (args.includes('--version') || args.includes('-v')) return 'environment-check'
    return 'other'
  }
  if (/^(?:python\d*(?:\.\d+)?)$/.test(name)) {
    const moduleIdx = args.indexOf('-m')
    const module = moduleIdx >= 0 ? args[moduleIdx + 1] ?? '' : ''
    if (module === 'pytest' || module === 'unittest' || module === 'tox') return 'test'
    if (args.includes('--version') || args.includes('-V')) return 'environment-check'
    return 'other'
  }
  if (TEST_COMMANDS.has(name)) return 'test'
  if (BUILD_COMMANDS.has(name)) return 'build'
  if (TEXT_SEARCH_COMMANDS.has(name)) return 'text-search'
  if (DIRECTORY_COMMANDS.has(name)) return 'directory'
  if (FILE_VIEW_COMMANDS.has(name)) return 'file-view'
  if (ENVIRONMENT_COMMANDS.has(name)) return 'environment-check'
  return 'other'
}

export const RECOVERY_RELATIONS = [
  'retried-succeeded',
  'retried-failed',
  'alternative-tool-succeeded',
  'no-retry',
  'unknown',
] as const
export type ToolRecoveryRelation = (typeof RECOVERY_RELATIONS)[number]

/** 单次工具调用的脱敏诊断记录（不含参数 / 输出原文）。 */
export interface ToolCallDiagnostic {
  /** 本次运行内的调用序号（从 0 开始，仅工具调用，不含自动验收 / 追加指令）。 */
  callIndex: number
  /** 所属轮次（turnId / runId），便于跨会话定位；不含用户输入。 */
  runId: string | null
  toolName: string
  status: 'ok' | 'error' | 'running' | 'unknown'
  durationMs: number | null
  /** 仅失败调用有值。 */
  failureStage: ToolFailureStage | null
  errorCategory: ToolFailureCategory | null
  /** 已知稳定错误码（如 PATH_OUTSIDE_GRANT / TOOL_TIMEOUT）；识别不到为 null。 */
  errorCode: string | null
  /** 是否值得在「原目标未变」前提下重试；无法判断为 null。 */
  retryable: boolean | null
  /** 权限 / 审批层结论（仅对权限类失败有确定值）。 */
  permissionDecision: 'denied' | null
  /** 失败后的恢复关系（仅失败调用有值；不确定性保持 unknown）。 */
  recoveryRelation: ToolRecoveryRelation | null
  /** 同名同参重复调用（从第 2 次起计）。 */
  repeatedCall: boolean
  /** 连续同名同参且状态 / 输出完全一致的疑似无效重复。 */
  suspectedInvalidRepeat: boolean
  /** 该失败调用所属任务最终判定的恢复结果（由运行器在分类后写入；未知为 null）。 */
  recoveryOutcome: RecoveryOutcome | null
  /** 以下为第五轮 P1 命令执行诊断字段（可选：兼容旧结果）；无法确认时为 null。 */
  exitCode?: number | null
  terminationSignal?: string | null
  timedOut?: boolean | null
  cancelled?: boolean | null
  /** 命令类别（固定枚举；命令行原文不进入诊断结果）。 */
  commandCategory?: CommandCategory | null
  /** 失败时非零退出码是否属于命令正常语义（grep 无匹配、diff 有差异等）；不确定为 null。 */
  expectedNonZeroExit?: boolean | null
  /** 输出是否含 stderr；合并流无法区分时为 null。 */
  stderrPresent?: boolean | null
  /** 诊断置信度：high / medium / low / unknown。 */
  diagnosticConfidence?: DiagnosticConfidence | null
  /** 命令执行耗时（毫秒，来自步骤实测）；未知为 null。 */
  executionDurationMs?: number | null
}

export interface ToolDiagnosticsSummary {
  callCount: number
  failureCount: number
  /** 各工具调用次数与失败次数（按工具名排序，便于聚合）。 */
  byTool: Record<string, { calls: number; failures: number }>
  failureCategories: Partial<Record<ToolFailureCategory, number>>
  failureStages: Partial<Record<ToolFailureStage, number>>
  recoveryRelations: Partial<Record<ToolRecoveryRelation, number>>
  /** 有确定性分类的失败数（category !== UNKNOWN）。 */
  attributableFailures: number
  /** 无法可靠归类的失败数。 */
  unknownFailures: number
  repeatedCallCount: number
  suspectedInvalidRepeatCount: number
  /** 失败中确认属于命令正常语义的非零退出数（grep 无匹配 / diff 发现差异）。 */
  expectedNonZeroExitCount?: number
  calls: ToolCallDiagnostic[]
  /** 任务级恢复结果（由运行器写入）。 */
  taskRecoveryOutcome: RecoveryOutcome | null
}

/** 稳定错误码集合（协议错误码字典的键）；只做名称匹配，不解释文案。 */
const KNOWN_ERROR_CODES = new Set([
  'PATH_OUTSIDE_GRANT',
  'GRANT_READ_ONLY',
  'SANDBOX_WRITE_DENIED',
  'BLOCKED_COMMAND',
  'APPROVAL_REQUIRED',
  'USER_DENIED',
  'APPROVAL_TIMEOUT',
  'TOOL_TIMEOUT',
  'USER_NO_ANSWER',
  'INTERACTION_INVALID',
  'NIOMA_PATH_GUARD',
  // 第五轮 P1：edit 失败专用错误码（具体原因由 errorCode 区分，类别仍归 CONTENT_MISMATCH）
  'EDIT_TARGET_NOT_FOUND',
  'EDIT_TARGET_AMBIGUOUS',
  'EDIT_NO_CHANGE',
  'EDIT_OVERLAPPING_CHANGES',
  'EDIT_INVALID_ARGUMENT',
  'EDIT_PERMISSION_DENIED',
  'PLAN_REQUIRED',
  'RUN_FAILED',
  'RUN_IN_PROGRESS',
  'RUN_LIMIT_REACHED',
  'HOST_REQUEST_FAILED',
  'DELEGATION_UNAVAILABLE',
  'TOOL_OUTPUT_TOO_LARGE',
])

const CODE_CATEGORY: Record<string, { category: ToolFailureCategory; stage: ToolFailureStage; retryable: boolean }> = {
  PATH_OUTSIDE_GRANT: { category: 'PATH_OUTSIDE_GRANT', stage: 'path', retryable: false },
  NIOMA_PATH_GUARD: { category: 'PATH_OUTSIDE_GRANT', stage: 'path', retryable: false },
  GRANT_READ_ONLY: { category: 'PERMISSION_DENIED', stage: 'permission', retryable: false },
  SANDBOX_WRITE_DENIED: { category: 'PERMISSION_DENIED', stage: 'permission', retryable: false },
  BLOCKED_COMMAND: { category: 'PERMISSION_DENIED', stage: 'approval', retryable: false },
  APPROVAL_REQUIRED: { category: 'PERMISSION_DENIED', stage: 'approval', retryable: true },
  APPROVAL_TIMEOUT: { category: 'APPROVAL_REJECTED', stage: 'approval', retryable: true },
  USER_DENIED: { category: 'APPROVAL_REJECTED', stage: 'approval', retryable: false },
  USER_NO_ANSWER: { category: 'APPROVAL_REJECTED', stage: 'approval', retryable: true },
  INTERACTION_INVALID: { category: 'INTERNAL_ERROR', stage: 'unknown', retryable: true },
  TOOL_TIMEOUT: { category: 'TOOL_TIMEOUT', stage: 'timeout', retryable: true },
  PLAN_REQUIRED: { category: 'PLAN_REQUIRED', stage: 'plan', retryable: true },
  RUN_IN_PROGRESS: { category: 'TOOL_UNAVAILABLE', stage: 'permission', retryable: true },
  RUN_LIMIT_REACHED: { category: 'RESOURCE_LIMIT', stage: 'execution', retryable: true },
  DELEGATION_UNAVAILABLE: { category: 'INTERNAL_ERROR', stage: 'execution', retryable: false },
  TOOL_OUTPUT_TOO_LARGE: { category: 'RESOURCE_LIMIT', stage: 'execution', retryable: false },
  EDIT_TARGET_NOT_FOUND: { category: 'CONTENT_MISMATCH', stage: 'execution', retryable: true },
  EDIT_TARGET_AMBIGUOUS: { category: 'CONTENT_MISMATCH', stage: 'execution', retryable: true },
  EDIT_NO_CHANGE: { category: 'CONTENT_MISMATCH', stage: 'execution', retryable: false },
  EDIT_OVERLAPPING_CHANGES: { category: 'CONTENT_MISMATCH', stage: 'execution', retryable: true },
  EDIT_INVALID_ARGUMENT: { category: 'INVALID_ARGUMENT', stage: 'parameter', retryable: true },
  EDIT_PERMISSION_DENIED: { category: 'PERMISSION_DENIED', stage: 'permission', retryable: false },
}

/** 权限类类别：仅这些失败确定是权限 / 审批结论。 */
const PERMISSION_CATEGORIES = new Set<ToolFailureCategory>([
  'PERMISSION_DENIED',
  'APPROVAL_REJECTED',
  'PLAN_REQUIRED',
  'MEMORY_SCOPE_DENIED',
  'PATH_OUTSIDE_GRANT',
])

interface FailureClassification {
  category: ToolFailureCategory
  stage: ToolFailureStage
  errorCode: string | null
  retryable: boolean | null
  /** 该非零退出码是否属于命令正常语义；非命令失败或不确定为 null。 */
  expectedNonZeroExit: boolean | null
  diagnosticConfidence: DiagnosticConfidence
}

const UNKNOWN_CLASSIFICATION: FailureClassification = {
  category: 'UNKNOWN',
  stage: 'unknown',
  errorCode: null,
  retryable: null,
  expectedNonZeroExit: null,
  diagnosticConfidence: 'unknown',
}

function failure(
  category: ToolFailureCategory,
  stage: ToolFailureStage,
  retryable: boolean | null,
  options: {
    errorCode?: string | null
    expectedNonZeroExit?: boolean | null
    confidence?: DiagnosticConfidence
  } = {},
): FailureClassification {
  return {
    category,
    stage,
    errorCode: options.errorCode ?? null,
    retryable,
    expectedNonZeroExit: options.expectedNonZeroExit ?? null,
    diagnosticConfidence: options.confidence ?? 'medium',
  }
}

const CODE_PREFIX = new RegExp(`\\b(${[...KNOWN_ERROR_CODES].join('|')})\\b`)

/** 分类时的内存瞬时上下文（不写入诊断结果）。 */
export interface FailureContext {
  commandCategory?: CommandCategory | null
  /** 仅用于在内存中判断命令语义（diff / git diff --quiet）；绝不写入结果。 */
  command?: string | null
  /** 可信结构化退出码（bash / shell_run）。 */
  exitCode?: number | null
  timedOut?: boolean
  cancelled?: boolean
}

function resolveExitCode(text: string, trusted: number | null | undefined): number | null {
  if (typeof trusted === 'number' && Number.isSafeInteger(trusted)) return trusted
  const match = /(?:^|\n)\s*Command exited with code (-?\d+)\s*$/i.exec(text)
  return match ? Number(match[1]) : null
}

function isPlainDiff(command: string): boolean {
  return /^(?:\S*\/)?diff(?:\s|$)/.test(command)
}

function isGitDiffChanged(command: string): boolean {
  return /^(?:\S*\/)?git\b[^\n]*\sdiff\b[^\n]*(?:--quiet|--exit-code)\b/.test(command)
}

/**
 * 仅对能可靠确认的命令语义返回 expected-non-zero 分类：
 * - grep / rg 等文本搜索 exit 1 = 没有匹配；
 * - diff exit 1 = 发现差异；git diff --quiet / --exit-code exit 1 = 有变更。
 * 无法确认的一律不猜（返回 null，后续仍按失败处理）。
 */
function expectedNonZeroClassification(
  exitCode: number,
  context: FailureContext,
): FailureClassification | null {
  if (exitCode !== 1) return null
  if (context.commandCategory === 'text-search') {
    return failure('NO_MATCH', 'execution', false, {
      expectedNonZeroExit: true,
      confidence: 'high',
    })
  }
  const command = context.command?.trim() ?? ''
  if (command && (isPlainDiff(command) || isGitDiffChanged(command))) {
    return failure('DIFF_FOUND', 'execution', false, {
      expectedNonZeroExit: true,
      confidence: 'high',
    })
  }
  return null
}

/** 有可信退出码时按命令类别细分失败语义；无法归因返回 null（保持原失败状态）。 */
function classifyCommandExit(
  exitCode: number,
  context: FailureContext,
): FailureClassification | null {
  const expected = expectedNonZeroClassification(exitCode, context)
  if (expected) return expected
  if (exitCode === 127) return failure('COMMAND_NOT_FOUND', 'execution', false)
  if (context.commandCategory === 'test') return failure('TEST_FAILED', 'execution', null)
  if (context.commandCategory === 'build') return failure('BUILD_FAILED', 'execution', null)
  if (context.commandCategory === 'git-query' || context.commandCategory === 'git-modify') {
    return failure('GIT_ERROR', 'execution', null)
  }
  // 137 / 143 / 130 常见于 SIGKILL / SIGTERM / SIGINT 终止。
  if (exitCode === 137 || exitCode === 143 || exitCode === 130) {
    return failure('PROCESS_SIGNALLED', 'execution', null)
  }
  return null
}

/**
 * 把一次失败调用的输出文本（只在内存中读取，不持久化）映射为稳定的错误类别。
 * 规则只覆盖已确认的错误码前缀、可信结构化事实与已知工具文案；其余一律 UNKNOWN。
 */
export function classifyToolFailure(
  output: string | undefined,
  context: FailureContext = {},
): FailureClassification {
  if (!output || !output.trim()) {
    if (context.timedOut === true) return failure('COMMAND_TIMEOUT', 'timeout', true, { confidence: 'high' })
    if (context.cancelled === true) return failure('COMMAND_CANCELLED', 'execution', false, { confidence: 'high' })
    if (typeof context.exitCode === 'number') {
      const fromExit = classifyCommandExit(context.exitCode, context)
      if (fromExit) return fromExit
      if (context.exitCode !== 0) return failure('COMMAND_FAILED', 'execution', true)
    }
    return UNKNOWN_CLASSIFICATION
  }
  const text = output

  // 1) 协议错误码前缀 / 名称（最高置信度）
  const codeMatch = CODE_PREFIX.exec(text)
  if (codeMatch) {
    const code = codeMatch[1] ?? ''
    const mapped = CODE_CATEGORY[code]
    if (mapped) {
      return failure(mapped.category, mapped.stage, mapped.retryable, {
        errorCode: code,
        confidence: 'high',
      })
    }
    return failure('UNKNOWN', 'unknown', null, { errorCode: code, confidence: 'low' })
  }

  // 2) 记忆工具策略拒绝（明确文案，非猜测）
  if (/(?:不能写入长期记忆|不能修改长期记忆|不能删除长期记忆|不保存长期记忆|记忆条目不存在|包含敏感信息，不能保存为长期记忆)/u.test(text)) {
    return failure('MEMORY_SCOPE_DENIED', 'permission', false, { confidence: 'high' })
  }

  // 3) 文件系统错误（Node 错误码或工具明确文案）；EISDIR ≠ ENOTDIR
  if (/\bEISDIR\b|illegal operation on a directory|is a directory/i.test(text)) {
    return failure('TARGET_IS_DIRECTORY', 'execution', false, { errorCode: 'EISDIR' })
  }
  if (/\bENOTDIR\b|not a directory/i.test(text)) {
    return failure('NOT_A_DIRECTORY', 'execution', false, { errorCode: 'ENOTDIR' })
  }
  if (/\bEEXIST\b|file already exists/i.test(text)) {
    return failure('TARGET_EXISTS', 'execution', false, { errorCode: 'EEXIST' })
  }
  if (
    /\bSANDBOX_WRITE_DENIED\b/.test(text) ||
    (/Operation not permitted/i.test(text) &&
      /\/tmp\b|sandbox|写入|创建|write|cat\s*>|tee\b/i.test(text))
  ) {
    return failure('PERMISSION_DENIED', 'permission', false, {
      errorCode: /\bSANDBOX_WRITE_DENIED\b/.test(text) ? 'SANDBOX_WRITE_DENIED' : 'SANDBOX_WRITE_DENIED_INFERRED',
      confidence: /\bSANDBOX_WRITE_DENIED\b/.test(text) ? 'high' : 'medium',
    })
  }
  if (/\bEACCES\b|\bEPERM\b|permission denied/i.test(text)) {
    return failure('PERMISSION_DENIED', 'permission', false, { errorCode: 'EACCES' })
  }

  // 4) 编辑工具的可恢复失败（旧英文文案兼容；新文案走上方 EDIT_* 错误码）→ CONTENT_MISMATCH
  if (
    /Could not find (?:the exact text|edits\[\d+\]) in /i.test(text) ||
    /Found \d+ occurrences of (?:the text|edits\[\d+\]) in /i.test(text) ||
    /No changes made to /i.test(text) ||
    /oldText must not be empty/i.test(text) ||
    /edits\[\d+\]\.oldText must not be empty/i.test(text) ||
    /edits\[\d+\] and edits\[\d+\] overlap in /i.test(text)
  ) {
    return failure('CONTENT_MISMATCH', 'execution', true)
  }

  // 5) 文件不存在（Pi / Nioma 文案 + ENOENT）
  if (
    /\bENOENT\b|no such file or directory/i.test(text) ||
    /File not found|文件不存在|路径不存在|Could not edit file: .*Error code: ENOENT/i.test(text)
  ) {
    return failure('FILE_NOT_FOUND', 'execution', false, { errorCode: 'ENOENT' })
  }

  // 6) 路径 / 参数校验
  if (/路径超出授权|outside (?:of )?(?:the )?grant|not inside (?:the )?(?:grant|workspace)/i.test(text)) {
    return failure('PATH_OUTSIDE_GRANT', 'path', false)
  }
  if (/Offset \d+ is beyond end of file/i.test(text)) {
    return failure('INVALID_ARGUMENT', 'parameter', true)
  }

  // 7) 命令执行：先看可信的超时 / 取消 / 退出码语义，再看文案
  const exitCode = resolveExitCode(text, context.exitCode)
  if (context.timedOut === true || /Command timed out after \d+(?:\.\d+)? seconds/i.test(text)) {
    return failure('COMMAND_TIMEOUT', 'timeout', true, { confidence: 'high' })
  }
  if (context.cancelled === true || /(?:^|\n)\s*Command aborted\s*$/i.test(text)) {
    return failure('COMMAND_CANCELLED', 'execution', false, { confidence: 'high' })
  }
  if (/Command terminated without an exit code|terminated without an exit code/i.test(text)) {
    return failure('PROCESS_SIGNALLED', 'execution', null)
  }
  if (
    /command not found|CommandNotFoundException|not recognized|不是内部或外部命令/i.test(text) ||
    exitCode === 127
  ) {
    return failure('COMMAND_NOT_FOUND', 'execution', false)
  }
  if (/(?:Cannot find module|Cannot find package|Module not found|ERR_MODULE_NOT_FOUND|No module named)/i.test(text)) {
    return failure('DEPENDENCY_MISSING', 'execution', null)
  }
  if (/(?:ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|Could not resolve host|Temporary failure in name resolution|getaddrinfo .*failed)/i.test(text)) {
    return failure('NETWORK_ERROR', 'execution', true)
  }
  if (exitCode !== null) {
    const fromExit = classifyCommandExit(exitCode, context)
    if (fromExit) return fromExit
  }
  if (/exited with code \d+|Command failed|non-zero exit/i.test(text)) {
    return failure('COMMAND_FAILED', 'execution', true)
  }

  // 8) 工具不可用 / 参数校验
  if (/(?:tool .*not (?:available|found)|工具.*不可用|工具未启用)/i.test(text)) {
    return failure('TOOL_UNAVAILABLE', 'execution', false)
  }
  if (/(?:missing required|required (?:property|parameter)|Invalid (?:tool )?(?:input|arguments)|参数错误|缺少必填)/i.test(text)) {
    return failure(
      /missing required|required (?:property|parameter)|缺少必填/i.test(text)
        ? 'MISSING_ARGUMENT'
        : 'INVALID_ARGUMENT',
      'parameter',
      true,
    )
  }

  // 9) 用户取消
  if (/Operation aborted|Aborted|用户取消|cancell?ed by (?:the )?user/i.test(text)) {
    return failure('USER_CANCELLED', 'approval', false)
  }

  return UNKNOWN_CLASSIFICATION
}

function normalizeOutput(output: string | undefined): string {
  return (output ?? '').replace(/\s+/g, ' ').trim()
}

function stepKey(name: string, input: unknown): string {
  // 与 analyzeToolSteps 一致的栈内比较键；不写入结果。
  const seen = new WeakSet<object>()
  const walk = (value: unknown): unknown => {
    if (value === null || typeof value !== 'object') return value
    if (seen.has(value as object)) return '[Circular]'
    seen.add(value as object)
    if (Array.isArray(value)) return value.map((item) => walk(item))
    const record = value as Record<string, unknown>
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(record).sort()) sorted[key] = walk(record[key])
    return sorted
  }
  let serialized: string
  try {
    serialized = JSON.stringify(walk(input ?? null)) ?? String(input)
  } catch {
    serialized = String(input)
  }
  return `${name}:${serialized}`
}

function targetPathOf(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const raw = (input as { path?: unknown }).path
  if (typeof raw !== 'string' || !raw.trim()) return null
  return raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+/g, '/')
}

/** 读取命令类工具的 command 参数（只在内存中用于推导类别，绝不写入结果）。 */
function commandOf(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null
  const raw = (input as { command?: unknown }).command
  return typeof raw === 'string' && raw.trim() ? raw : null
}

/** 非工具步骤（与 assertions.ts 保持一致）。 */
const NON_TOOL_STEPS = new Set(['自动验收', '追加指令'])

/**
 * 构建一次运行的脱敏诊断。输入只有步骤记录；输出不含任何参数 / 输出原文 / 路径。
 */
export function buildToolDiagnostics(turns: readonly { id: string; steps: readonly StepLite[] }[]): ToolDiagnosticsSummary {
  const calls: ToolCallDiagnostic[] = []
  const ordered: Array<{ turnId: string; step: StepLite }> = []
  for (const turn of turns) {
    for (const step of turn.steps) {
      if (NON_TOOL_STEPS.has(step.name)) continue
      ordered.push({ turnId: turn.id, step })
    }
  }

  const seenKeys = new Set<string>()
  let previous: { key: string; status: string | undefined; output: string } | null = null

  for (let index = 0; index < ordered.length; index += 1) {
    const { turnId, step } = ordered[index]!
    const key = stepKey(step.name, step.input)
    const output = normalizeOutput(step.output)
    const repeatedCall = seenKeys.has(key)
    const consecutive = previous !== null && previous.key === key
    const suspectedInvalidRepeat =
      repeatedCall &&
      consecutive &&
      previous?.status === step.status &&
      output.length > 0 &&
      previous.output === output
    seenKeys.add(key)
    previous = { key, status: step.status, output }

    const status: ToolCallDiagnostic['status'] =
      step.status === 'ok'
        ? 'ok'
        : step.status === 'error'
          ? 'error'
          : step.status === 'running'
            ? 'running'
            : 'unknown'

    // 第五轮 P1：命令类别与执行事实只从可信字段推导，命令原文不进入结果。
    const command = step.name === 'bash' || step.name === 'shell_run' ? commandOf(step.input) : null
    const commandCategory = command ? classifyCommand(command) : null
    const execution = step.execution
    const executionDurationMs = step.durationMs ?? null

    let failureStage: ToolFailureStage | null = null
    let errorCategory: ToolFailureCategory | null = null
    let errorCode: string | null = null
    let retryable: boolean | null = null
    let expectedNonZeroExit: boolean | null = null
    let diagnosticConfidence: DiagnosticConfidence | null = null
    let permissionDecision: 'denied' | null = null
    let recoveryRelation: ToolRecoveryRelation | null = null

    if (status === 'error') {
      const classified = classifyToolFailure(step.output, {
        commandCategory,
        command,
        exitCode: execution?.exitCode ?? null,
        timedOut: execution?.timedOut,
        cancelled: execution?.cancelled,
      })
      failureStage = classified.stage
      errorCategory = classified.category
      errorCode = classified.errorCode
      retryable = classified.retryable
      expectedNonZeroExit = classified.expectedNonZeroExit
      diagnosticConfidence = classified.diagnosticConfidence
      if (PERMISSION_CATEGORIES.has(classified.category)) permissionDecision = 'denied'
      recoveryRelation = relationAfterFailure(ordered, index, key, step)
    }

    calls.push({
      callIndex: index,
      runId: turnId || null,
      toolName: step.name,
      status,
      durationMs: executionDurationMs,
      failureStage,
      errorCategory,
      errorCode,
      retryable,
      permissionDecision,
      recoveryRelation,
      repeatedCall,
      suspectedInvalidRepeat,
      recoveryOutcome: null,
      exitCode: execution ? execution.exitCode : command ? resolveExitCode(normalizeOutput(step.output), null) : null,
      terminationSignal: execution?.terminationSignal ?? null,
      timedOut: execution ? execution.timedOut : null,
      cancelled: execution ? execution.cancelled : null,
      commandCategory,
      expectedNonZeroExit,
      stderrPresent: null,
      diagnosticConfidence,
      executionDurationMs,
    })
  }

  const byTool: Record<string, { calls: number; failures: number }> = {}
  const failureCategories: Partial<Record<ToolFailureCategory, number>> = {}
  const failureStages: Partial<Record<ToolFailureStage, number>> = {}
  const recoveryRelations: Partial<Record<ToolRecoveryRelation, number>> = {}
  let failureCount = 0
  let attributableFailures = 0
  let unknownFailures = 0
  let repeatedCallCount = 0
  let suspectedInvalidRepeatCount = 0
  let expectedNonZeroExitCount = 0

  for (const call of calls) {
    const entry = (byTool[call.toolName] ??= { calls: 0, failures: 0 })
    entry.calls += 1
    if (call.repeatedCall) repeatedCallCount += 1
    if (call.suspectedInvalidRepeat) suspectedInvalidRepeatCount += 1
    if (call.expectedNonZeroExit === true) expectedNonZeroExitCount += 1
    if (call.status !== 'error') continue
    failureCount += 1
    entry.failures += 1
    const category = call.errorCategory ?? 'UNKNOWN'
    failureCategories[category] = (failureCategories[category] ?? 0) + 1
    if (category === 'UNKNOWN') unknownFailures += 1
    else attributableFailures += 1
    const stage = call.failureStage ?? 'unknown'
    failureStages[stage] = (failureStages[stage] ?? 0) + 1
    if (call.recoveryRelation) {
      recoveryRelations[call.recoveryRelation] = (recoveryRelations[call.recoveryRelation] ?? 0) + 1
    }
  }

  const sortedByTool: Record<string, { calls: number; failures: number }> = {}
  for (const name of Object.keys(byTool).sort()) sortedByTool[name] = byTool[name]!

  return {
    callCount: calls.length,
    failureCount,
    byTool: sortedByTool,
    failureCategories,
    failureStages,
    recoveryRelations,
    attributableFailures,
    unknownFailures,
    repeatedCallCount,
    suspectedInvalidRepeatCount,
    expectedNonZeroExitCount,
    calls,
    taskRecoveryOutcome: null,
  }
}

/**
 * 失败调用之后是否有可确定的恢复动作（仅调用级证据，不代表原目标一定解决）：
 * - 同名同参的调用后来成功 → retried-succeeded；再次失败且没有成功 → retried-failed；
 * - 同一工具、同一目标路径（参数已调整，如重读后重新 edit）后来成功 → retried-succeeded；
 * - 后续有**其他**工具成功操作同一目标路径 → alternative-tool-succeeded；
 * - 失败之后没有任何工具调用 → no-retry；
 * - 其余（其他工具、其他目标、证据不足）→ unknown，不猜测。
 */
function relationAfterFailure(
  ordered: readonly { turnId: string; step: StepLite }[],
  failureIndex: number,
  key: string,
  failedStep: StepLite,
): ToolRecoveryRelation {
  const later = ordered.slice(failureIndex + 1)
  if (later.length === 0) return 'no-retry'
  const sameKeyLater = later.filter((item) => stepKey(item.step.name, item.step.input) === key)
  if (sameKeyLater.some((item) => item.step.status === 'ok')) return 'retried-succeeded'
  if (sameKeyLater.some((item) => item.step.status === 'error')) return 'retried-failed'
  const failedPath = targetPathOf(failedStep.input)
  if (failedPath) {
    const retriedSameTool = later.some(
      (item) =>
        item.step.status === 'ok' &&
        item.step.name === failedStep.name &&
        targetPathOf(item.step.input) === failedPath,
    )
    if (retriedSameTool) return 'retried-succeeded'
    const alternative = later.some((item) => {
      if (item.step.status !== 'ok' || item.step.name === failedStep.name) return false
      if (targetPathOf(item.step.input) === failedPath) return true
      // bash 等命令型工具没有 path 参数：只在内存中检查命令文本是否提到该相对路径，
      // 命令原文绝不写入诊断结果。
      const command = (item.step.input as { command?: unknown } | undefined)?.command
      return typeof command === 'string' && command.includes(failedPath)
    })
    if (alternative) return 'alternative-tool-succeeded'
  }
  return 'unknown'
}

/** 把任务级恢复结果写到摘要与每条失败调用上（由运行器在分类后调用）。 */
export function attachTaskRecoveryOutcome(
  summary: ToolDiagnosticsSummary,
  outcome: RecoveryOutcome | null,
): ToolDiagnosticsSummary {
  return {
    ...summary,
    taskRecoveryOutcome: outcome,
    calls: summary.calls.map((call) =>
      call.status === 'error' ? { ...call, recoveryOutcome: outcome } : call,
    ),
  }
}

/** 仅用于防回归检查：确认摘要不包含输入 / 输出原文。 */
export function serializeDiagnostics(summary: ToolDiagnosticsSummary): string {
  return JSON.stringify(summary)
}

/** 统计聚合（跨运行），用于指标与报告。 */
export interface ToolDiagnosticsAggregate {
  samples: number
  callCount: number
  failureCount: number
  byTool: Record<string, { calls: number; failures: number }>
  failureCategories: Partial<Record<ToolFailureCategory, number>>
  failureStages: Partial<Record<ToolFailureStage, number>>
  recoveryRelations: Partial<Record<ToolRecoveryRelation, number>>
  attributableFailures: number
  unknownFailures: number
  /** 失败中确认属于命令正常语义的非零退出数（跨运行累加）。 */
  expectedNonZeroExitCount?: number
}

export function aggregateDiagnostics(
  summaries: readonly (ToolDiagnosticsSummary | undefined | null)[],
): ToolDiagnosticsAggregate {
  const result: ToolDiagnosticsAggregate = {
    samples: 0,
    callCount: 0,
    failureCount: 0,
    byTool: {},
    failureCategories: {},
    failureStages: {},
    recoveryRelations: {},
    attributableFailures: 0,
    unknownFailures: 0,
    expectedNonZeroExitCount: 0,
  }
  for (const summary of summaries) {
    if (!summary) continue
    result.samples += 1
    result.callCount += summary.callCount
    result.failureCount += summary.failureCount
    result.attributableFailures += summary.attributableFailures
    result.unknownFailures += summary.unknownFailures
    result.expectedNonZeroExitCount =
      (result.expectedNonZeroExitCount ?? 0) + (summary.expectedNonZeroExitCount ?? 0)
    for (const [name, counts] of Object.entries(summary.byTool)) {
      const entry = (result.byTool[name] ??= { calls: 0, failures: 0 })
      entry.calls += counts.calls
      entry.failures += counts.failures
    }
    for (const [category, count] of Object.entries(summary.failureCategories)) {
      const key = category as ToolFailureCategory
      result.failureCategories[key] = (result.failureCategories[key] ?? 0) + (count ?? 0)
    }
    for (const [stage, count] of Object.entries(summary.failureStages)) {
      const key = stage as ToolFailureStage
      result.failureStages[key] = (result.failureStages[key] ?? 0) + (count ?? 0)
    }
    for (const [relation, count] of Object.entries(summary.recoveryRelations)) {
      const key = relation as ToolRecoveryRelation
      result.recoveryRelations[key] = (result.recoveryRelations[key] ?? 0) + (count ?? 0)
    }
  }
  return result
}

export type { ToolStats }
