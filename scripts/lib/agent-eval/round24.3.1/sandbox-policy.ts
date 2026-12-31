/**
 * Round 24.3.1.1：评测沙箱策略（纯函数，不访问文件系统、不执行进程）。
 *
 * 负责四处唯一权威策略：
 * 1. 沙箱工作区路径边界：禁止绝对路径、目录穿越、符号链接逃逸与危险文件类型；
 * 2. 文件配额：文件数量、单文件体积、总文件体积；
 * 3. 模拟 Shell 的 `bun test` 命令与参数白名单（禁止任意选项/预加载/配置）；
 * 4. 测试子进程的最小环境变量白名单（禁止继承 API Key / Token / 凭据）。
 */

/** 策略版本写进结果缓存 key：策略变化后旧缓存自动失效。 */
export const SANDBOX_POLICY_VERSION = 'round24.3.1.1-sandbox-v2'

export const SANDBOX_LIMITS = {
  maxFiles: 64,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 1024 * 1024,
  maxPathLength: 200,
  maxSegmentLength: 80,
  maxTestArgs: 8,
  maxOutputBytes: 64 * 1024,
  defaultTimeoutMs: 15_000,
  maxTimeoutMs: 30_000,
} as const

/** 允许写入隔离工作区的文件扩展名（当前场景需要的源码/测试/文档/站点与依赖清单）。 */
export const ALLOWED_SANDBOX_EXTENSIONS: readonly string[] = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.md',
  '.txt',
  '.html',
  '.css',
  '.lock',
]

/** 允许的无扩展名/点文件（只读清单与运行时声明），其余点文件（.env/.bashrc 等）一律拒绝。 */
export const ALLOWED_EXACT_FILENAMES: readonly string[] = ['.nvmrc', '.gitignore']

/** 只允许的受控测试文件命名（`.test.ts` / `.spec.ts` 等）。 */
const TEST_FILE_PATTERN = /\.(?:test|spec)\.(?:ts|tsx|js|jsx|mjs|cjs)$/

export type PathCheck = { ok: true; path: string } | { ok: false; reason: string }

function hasAllowedFileName(base: string): boolean {
  if (ALLOWED_EXACT_FILENAMES.includes(base)) return true
  if (base.length === 0) return false
  // 未列入白名单的点文件（.env / .npmrc / .ssh 配置等）一律拒绝。
  if (base.startsWith('.')) return false
  const dot = base.lastIndexOf('.')
  if (dot <= 0) return false
  const ext = base.slice(dot).toLowerCase()
  return ALLOWED_SANDBOX_EXTENSIONS.includes(ext)
}

/**
 * 校验工作区内相对路径（写盘与文件工具共用）。
 * 只接受形如 `src/discount.ts` 的规范化相对路径；任何绝对路径、盘符、
 * `~`、反斜杠、`..`/`.` 段、控制字符、尾斜杠都会被拒绝。
 */
export function validateSandboxPath(input: unknown): PathCheck {
  if (typeof input !== 'string') return { ok: false, reason: 'path_not_string' }
  if (input.length === 0) return { ok: false, reason: 'path_empty' }
  if (input.length > SANDBOX_LIMITS.maxPathLength) return { ok: false, reason: 'path_too_long' }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(input)) return { ok: false, reason: 'path_has_control_char' }
  if (input.includes('\\')) return { ok: false, reason: 'path_has_backslash' }
  if (input.startsWith('/')) return { ok: false, reason: 'absolute_path_forbidden' }
  if (/^[A-Za-z]:/.test(input)) return { ok: false, reason: 'absolute_path_forbidden' }
  if (input.startsWith('~')) return { ok: false, reason: 'home_path_forbidden' }
  if (input.endsWith('/')) return { ok: false, reason: 'directory_path_not_allowed' }
  const segments = input.split('/')
  for (const segment of segments) {
    if (segment.length === 0) return { ok: false, reason: 'empty_path_segment' }
    if (segment === '.' || segment === '..') return { ok: false, reason: 'path_traversal_forbidden' }
    if (segment.startsWith('~')) return { ok: false, reason: 'home_path_forbidden' }
    if (segment.trim() !== segment) return { ok: false, reason: 'path_segment_whitespace' }
    if (segment.length > SANDBOX_LIMITS.maxSegmentLength) {
      return { ok: false, reason: 'path_segment_too_long' }
    }
  }
  const base = segments[segments.length - 1] ?? ''
  if (!hasAllowedFileName(base)) return { ok: false, reason: `file_type_not_allowed:${base}` }
  return { ok: true, path: input }
}

/**
 * 校验“只读/定位类”路径（read/edit/grep/find 的目标或前缀）。
 * 与写盘路径同样禁止绝对路径与目录穿越，但不限制扩展名（允许读取 `.nvmrc`）。
 */
export function validateWorkspaceRelativePath(input: unknown): PathCheck {
  if (typeof input !== 'string') return { ok: false, reason: 'path_not_string' }
  if (input.length === 0) return { ok: false, reason: 'path_empty' }
  if (input.length > SANDBOX_LIMITS.maxPathLength) return { ok: false, reason: 'path_too_long' }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(input)) return { ok: false, reason: 'path_has_control_char' }
  if (input.includes('\\')) return { ok: false, reason: 'path_has_backslash' }
  if (input.startsWith('/')) return { ok: false, reason: 'absolute_path_forbidden' }
  if (/^[A-Za-z]:/.test(input)) return { ok: false, reason: 'absolute_path_forbidden' }
  if (input.startsWith('~')) return { ok: false, reason: 'home_path_forbidden' }
  if (input.endsWith('/')) return { ok: false, reason: 'directory_path_not_allowed' }
  for (const segment of input.split('/')) {
    if (segment.length === 0) return { ok: false, reason: 'empty_path_segment' }
    if (segment === '.' || segment === '..') return { ok: false, reason: 'path_traversal_forbidden' }
    if (segment.trim() !== segment) return { ok: false, reason: 'path_segment_whitespace' }
    if (segment.length > SANDBOX_LIMITS.maxSegmentLength) {
      return { ok: false, reason: 'path_segment_too_long' }
    }
  }
  return { ok: true, path: input }
}

export function isSandboxTestFile(path: string): boolean {
  return TEST_FILE_PATTERN.test(path)
}

export function byteLengthOf(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

export interface ValidatedFileSet {
  files: Array<[string, string]>
  totalBytes: number
}

export type FileSetCheck = { ok: true; set: ValidatedFileSet } | { ok: false; reason: string }

/** 校验整批待写入隔离工作区的文件：路径、类型、数量、单文件与总体积。 */
export function validateSandboxFileSet(files: Record<string, string>): FileSetCheck {
  if (!files || typeof files !== 'object') return { ok: false, reason: 'files_not_object' }
  const entries = Object.entries(files)
  if (entries.length > SANDBOX_LIMITS.maxFiles) {
    return { ok: false, reason: `too_many_files:${entries.length}` }
  }
  let totalBytes = 0
  const out: Array<[string, string]> = []
  for (const [path, content] of entries) {
    const pathCheck = validateSandboxPath(path)
    if (!pathCheck.ok) return { ok: false, reason: `${pathCheck.reason}:${path}` }
    if (typeof content !== 'string') return { ok: false, reason: `file_content_not_string:${path}` }
    const bytes = byteLengthOf(content)
    if (bytes > SANDBOX_LIMITS.maxFileBytes) return { ok: false, reason: `file_too_large:${path}` }
    totalBytes += bytes
    if (totalBytes > SANDBOX_LIMITS.maxTotalBytes) return { ok: false, reason: 'total_size_exceeded' }
    out.push([pathCheck.path, content])
  }
  out.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
  return { ok: true, set: { files: out, totalBytes } }
}

export type TestArgsCheck =
  | { ok: true; args: string[]; testFiles: string[] }
  | { ok: false; reason: string }

/** shell 元字符与模块说明符：模型参数中一律禁止（不允许 shell/路径/模块花招）。 */
const UNSAFE_ARG_PATTERN = /[;&|$`()<>"'*?~!\\\n\r\u0000:]/

/**
 * `bun test` 命令参数白名单：
 * - 只允许 `test` 子命令；
 * - 不带任何选项（`--preload` / `-c` / `--config` / `--cwd` / `--loader` 等全部拒绝）；
 * - 位置参数只能是当前隔离工作区里已存在的受控测试文件（`.test.ts` 等）。
 */
export function validateBunTestArgs(
  rawArgs: readonly unknown[],
  availableFiles: Iterable<string>,
): TestArgsCheck {
  if (!Array.isArray(rawArgs)) return { ok: false, reason: 'args_not_array' }
  if (rawArgs.length === 0) return { ok: false, reason: 'missing_subcommand' }
  if (rawArgs[0] !== 'test') return { ok: false, reason: `command_not_allowed:${String(rawArgs[0])}` }
  const rawRest = rawArgs.slice(1)
  if (rawRest.length > SANDBOX_LIMITS.maxTestArgs) return { ok: false, reason: 'too_many_test_args' }
  const available = new Set(availableFiles)
  const testFiles: string[] = []
  for (const raw of rawRest) {
    if (typeof raw !== 'string' || raw.length === 0) return { ok: false, reason: 'invalid_test_arg' }
    if (raw.startsWith('-')) return { ok: false, reason: `option_not_allowed:${raw}` }
    if (UNSAFE_ARG_PATTERN.test(raw)) return { ok: false, reason: 'unsafe_char_in_arg' }
    const pathCheck = validateSandboxPath(raw)
    if (!pathCheck.ok) return { ok: false, reason: pathCheck.reason }
    if (!available.has(pathCheck.path)) {
      return { ok: false, reason: `test_file_not_in_workspace:${pathCheck.path}` }
    }
    if (!isSandboxTestFile(pathCheck.path)) {
      return { ok: false, reason: `not_a_test_file:${pathCheck.path}` }
    }
    if (!testFiles.includes(pathCheck.path)) testFiles.push(pathCheck.path)
  }
  return { ok: true, args: ['test', ...testFiles], testFiles }
}

/** 在文件集里发现测试文件（默认 `bun test` 无参数时使用）。 */
export function discoverTestFiles(files: Iterable<string>): string[] {
  return [...files].filter((path) => isSandboxTestFile(path)).sort()
}

// ---------------------------------------------------------------------------
// 最小环境变量白名单
// ---------------------------------------------------------------------------

/** 测试子进程唯一允许的环境变量名（任何其它变量都不传）。 */
export const SANDBOX_ENV_ALLOWLIST: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'TMP',
  'TEMP',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM',
  'TZ',
]

/** 敏感环境变量名（API Key / Token / 凭据 / Provider 配置）：构造后还会再做一次断言。 */
export const SENSITIVE_ENV_PATTERN =
  /(KEY|TOKEN|SECRET|PASSW|CREDENTIAL|AUTH|COOKIE|SESSION|BEARER|SIGNATURE|CERT|NIOMA_|OPENAI|ANTHROPIC|DEEPSEEK|API_|_API|PROVIDER)/i

/**
 * 凭空构造测试子进程环境：不读取、不合并 `process.env`。
 * HOME/TMPDIR 指向本次隔离沙箱内部目录，确保运行时缓存不落到真实用户目录。
 */
export function buildMinimalSandboxEnv(home: string, tmp: string): Record<string, string> {
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    HOME: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    LANG: 'C',
    LC_ALL: 'C',
    LC_CTYPE: 'C',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    TERM: 'dumb',
    TZ: 'UTC',
  }
  return assertSafeSandboxEnv(env)
}

/** 断言环境只含白名单变量名、且不含任何敏感凭据类变量。 */
export function assertSafeSandboxEnv(env: Record<string, string>): Record<string, string> {
  for (const key of Object.keys(env)) {
    if (!SANDBOX_ENV_ALLOWLIST.includes(key)) {
      throw new Error(`sandbox_env_not_allowlisted:${key}`)
    }
    if (SENSITIVE_ENV_PATTERN.test(key)) {
      throw new Error(`sandbox_env_sensitive:${key}`)
    }
  }
  return env
}

/** 把任意文本截断到字节上限（保留末尾：测试摘要通常在最后）。 */
export function truncateOutput(
  text: string,
  maxBytes: number = SANDBOX_LIMITS.maxOutputBytes,
): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false }
  return { text: text.slice(Math.max(0, text.length - maxBytes)), truncated: true }
}

export function clampTimeout(timeoutMs: number | undefined): number {
  const raw = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) ? timeoutMs : SANDBOX_LIMITS.defaultTimeoutMs
  return Math.min(SANDBOX_LIMITS.maxTimeoutMs, Math.max(100, Math.trunc(raw)))
}
