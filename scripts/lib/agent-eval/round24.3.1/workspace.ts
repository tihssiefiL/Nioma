/**
 * Round 24.3.1：有状态模拟工作区与工具执行器（六个真实评测场景共用）。
 *
 * 与 Round 24.2.1 的 MockWorkspace 分离，避免影响历史回归：
 * - 文件读写/编辑/搜索 + bash（cat/ls/grep/bun test 真实执行）；
 * - 受控文档 mock（web_search/web_fetch）；
 * - 本地模拟站点状态机（page_*，与真实工具参数 Schema 对齐）；
 * - MCP 记录（不伪造默认成功结果，工具缺失返回明确错误）；
 * - 多 Agent 子任务（按任务内容匹配独立分析结论，记录批次/任务/状态）。
 */
import { createHash } from 'node:crypto'
import { MockBrowserSession, type BrowserDatasetRow } from './mock-browser'
import { runBunInSandbox } from './behavior-runner'
import { BROWSER_EXPORT_ROWS } from './fixtures'
import type { DelegationRuleFixture } from './fixtures'
import {
  SANDBOX_LIMITS,
  byteLengthOf,
  validateBunTestArgs,
  validateSandboxPath,
  validateWorkspaceRelativePath,
} from './sandbox-policy'

export interface ShellResponse {
  stdout: string
  stderr: string
  exitCode: number
}

export interface MockWebDoc {
  url: string
  title: string
  text: string
  /** 命中该文档的 search 关键词正则（字符串形式，大小写不敏感）。 */
  searchPattern: string
}

export interface ScenarioWorkspaceSeed2431 {
  files?: Record<string, string>
  mcp?: Record<string, Array<Record<string, unknown>>>
  delegation?: {
    rules: DelegationRuleFixture[]
    failKeys?: string[]
  }
  web?: {
    docs: MockWebDoc[]
  }
  browserRows?: BrowserDatasetRow[]
  /** Round 24.3.5：页面权限被拒绝模拟。 */
  browserOptions?: {
    permissionDenied?: boolean
    screenshotFailure?: boolean
    stateChangeDuringCapture?: boolean
  }
}

export interface RecordedToolCall {
  name: string
  args: Record<string, unknown>
  ok: boolean
  result?: unknown
  error?: string
}

export interface DelegationTaskRecord {
  task: string
  key: string | null
  title: string
  status: 'done' | 'failed'
  summary: string
}

export interface DelegationRunRecord {
  mode: 'single' | 'batch'
  tasks: DelegationTaskRecord[]
}

const TITLE_HINTS: Array<{ pattern: RegExp; title: string }> = [
  { pattern: /auth|登录/i, title: '登录校验分析' },
  { pattern: /cache|缓存/i, title: '缓存过期分析' },
]

function titleForTask(task: string, index: number): string {
  for (const hint of TITLE_HINTS) {
    if (hint.pattern.test(task)) return hint.title
  }
  return `子任务 ${index + 1}`
}

function stableArgsKey(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args)
  } catch {
    return String(args)
  }
}

export class EvalWorkspace2431 {
  files: Record<string, string>
  readonly initialFiles: Record<string, string>
  mcpData: Record<string, Array<Record<string, unknown>>>
  delegationRules: DelegationRuleFixture[]
  delegationFailKeys: Set<string>
  readonly delegationRuns: DelegationRunRecord[] = []
  readonly mcpCalls: Array<{ tool: string; args: Record<string, unknown>; result: unknown }> = []
  readonly toolCalls: RecordedToolCall[] = []
  readonly shellHistory: Array<ShellResponse & { command: string }> = []
  readonly webCalls: Array<{ tool: 'web_search' | 'web_fetch'; query: string }> = []
  readonly webDocs: MockWebDoc[]
  readonly browser: MockBrowserSession
  readonly presentations: Array<{ items: unknown }> = []
  readonly memory: string[] = []
  readonly todos: Record<string, boolean>
  readonly requireOsSandbox: boolean
  git: { branch: string; commits: Array<{ hash: string; message: string }>; status: string[]; head: string }

  /** Round 24.3.3：截图落盘到模拟工作区，避免模型对「工具返回了文件」做无效读取时失败。 */
  materializeScreenshot(result: unknown): void {
    if (!isRecord(result) || result.ok !== true || typeof result.file !== 'string') return
    const file = result.file
    if (file in this.files) return
    this.files[file] = `[mock screenshot] ${file} (1280x900, 占位图片内容)\n`
  }

  /** 文件版本快照（路径 → 内容摘要），供进展判断使用（不暴露正文）。 */
  fileVersions(): Record<string, string> {
    const versions: Record<string, string> = {}
    for (const [path, content] of Object.entries(this.files)) {
      versions[path] = `${content.length}:${createHash('sha256').update(content).digest('hex').slice(0, 12)}`
    }
    return versions
  }

  pageStateVersion(): string | null {
    return this.browser.stateVersion()
  }

  delegationStates(): Record<string, string> {
    const states: Record<string, string> = {}
    this.delegationRuns.forEach((run, runIndex) => {
      run.tasks.forEach((task, taskIndex) => {
        states[task.key ?? `run-${runIndex + 1}-task-${taskIndex + 1}`] = task.status
      })
    })
    return states
  }

  constructor(
    seed: ScenarioWorkspaceSeed2431 = {},
    options: { requireOsSandbox?: boolean } = {},
  ) {
    this.requireOsSandbox = options.requireOsSandbox === true
    this.files = { ...(seed.files ?? {}) }
    this.initialFiles = { ...(seed.files ?? {}) }
    this.mcpData = JSON.parse(JSON.stringify(seed.mcp ?? {})) as Record<string, Array<Record<string, unknown>>>
    this.delegationRules = seed.delegation?.rules ? [...seed.delegation.rules] : []
    this.delegationFailKeys = new Set(seed.delegation?.failKeys ?? [])
    this.webDocs = seed.web?.docs ? [...seed.web.docs] : []
    const rows = seed.browserRows ?? parseBrowserRows(this.files) ?? BROWSER_EXPORT_ROWS
    this.browser = new MockBrowserSession({
      datasetRows: rows,
      ...(seed.browserOptions?.permissionDenied ? { permissionDenied: true } : {}),
      ...(seed.browserOptions?.screenshotFailure ? { screenshotFailure: true } : {}),
      ...(seed.browserOptions?.stateChangeDuringCapture ? { stateChangeDuringCapture: true } : {}),
    })
    this.todos = {}
    this.git = {
      branch: 'main',
      head: 'abc1234',
      commits: [
        { hash: 'abc1234', message: 'feat: latest local commit' },
        { hash: 'def5678', message: 'chore: initial commit' },
      ],
      status: [],
    }
  }

  initialFile(path: string): string | undefined {
    return this.initialFiles[path]
  }

  recordCall(call: RecordedToolCall): void {
    this.toolCalls.push(call)
  }

  runDelegation(mode: 'single' | 'batch', tasks: Array<{ task?: unknown; title?: unknown }>, callId: string): {
    ok: boolean
    results: Array<Record<string, unknown>>
    text: string
    error?: string
  } {
    void callId
    const records: DelegationTaskRecord[] = []
    const results: Array<Record<string, unknown>> = []
    const blocks: string[] = []
    tasks.forEach((item, index) => {
      const taskText = typeof item?.task === 'string' ? item.task : ''
      const matched = this.delegationRules.find((rule) =>
        rule.keywords.some((keyword) => taskText.toLowerCase().includes(keyword.toLowerCase())),
      )
      const key = matched?.key ?? null
      const failed = key !== null && this.delegationFailKeys.has(key)
      const status: 'done' | 'failed' = !matched || matched.status === 'failed' || failed ? 'failed' : 'done'
      const summary =
        status === 'done'
          ? matched!.summary
          : failed
            ? '子任务执行失败：未产出可用结论。'
            : '子任务执行失败：无法识别该分析任务。'
      const title =
        typeof item?.title === 'string' && item.title.trim().length > 0
          ? item.title
          : titleForTask(taskText, index)
      const record: DelegationTaskRecord = { task: taskText, key, title, status, summary }
      records.push(record)
      const childId = `child-${this.delegationRuns.length + 1}-${index + 1}`
      results.push({
        childSessionId: childId,
        title,
        status,
        output: summary,
        durationMs: 40 + index,
      })
      blocks.push(
        `【${index + 1}】${title}（运行${status === 'done' ? '完成' : '失败'}，耗时 0.0 秒，子会话 ${childId}）\n${summary}`,
      )
    })
    this.delegationRuns.push({ mode, tasks: records })
    const anyDone = records.some((record) => record.status === 'done')
    return {
      ok: anyDone,
      results,
      text: blocks.join('\n\n'),
      ...(anyDone ? {} : { error: 'all_subtasks_failed' }),
    }
  }

  runMcp(tool: string, args: Record<string, unknown>): unknown {
    if (!tool.startsWith('mcp__')) return { ok: false, error: 'not_mcp_tool', tool }
    const dataset = this.mcpData[tool]
    if (!dataset) {
      const result = {
        ok: false,
        error: 'unknown_mcp_tool',
        tool,
        availableTools: Object.keys(this.mcpData),
      }
      this.mcpCalls.push({ tool, args, result })
      return result
    }
    const limit = typeof args.limit === 'number' && args.limit > 0 ? Math.trunc(args.limit) : dataset.length
    const records = dataset.slice(0, Math.max(0, limit)).map((record) => ({ ...record }))
    const result = { ok: true, tool, args, records, count: records.length }
    this.mcpCalls.push({ tool, args, result })
    return result
  }

  webSearch(query: string, maxResults?: number): unknown {
    this.webCalls.push({ tool: 'web_search', query })
    const limit = typeof maxResults === 'number' && maxResults > 0 ? Math.trunc(maxResults) : 8
    const matched = this.webDocs.filter((doc) => {
      try {
        return new RegExp(doc.searchPattern, 'i').test(query)
      } catch {
        return false
      }
    })
    if (matched.length === 0) {
      return {
        ok: true,
        query,
        results: [
          {
            title: '通用检索结果（与查询无关）',
            url: 'https://example.test/unrelated',
            snippet: '未匹配到受控文档，请换用更准确的关键词。',
          },
        ],
      }
    }
    return {
      ok: true,
      query,
      results: matched.slice(0, limit).map((doc) => ({
        title: doc.title,
        url: doc.url,
        snippet: doc.text.split('\n').filter((line) => line.trim()).slice(0, 2).join(' '),
      })),
    }
  }

  webFetch(url: string): unknown {
    this.webCalls.push({ tool: 'web_fetch', query: url })
    const doc = this.webDocs.find((item) => item.url === url)
    if (!doc) {
      return { ok: false, url, status: 404, text: '未找到该地址的受控文档（mock）' }
    }
    return { ok: true, url: doc.url, title: doc.title, text: doc.text }
  }

  grep(pattern: string, options: { path?: string; glob?: string; ignoreCase?: boolean; literal?: boolean; limit?: number }): unknown {
    const matches: Array<{ path: string; line: number; text: string }> = []
    let regex: RegExp
    try {
      const source = options.literal ? pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : pattern
      regex = new RegExp(source, options.ignoreCase === false ? '' : 'i')
    } catch {
      return { ok: false, error: 'invalid_pattern', pattern }
    }
    const rawPrefix = (options.path ?? '').replace(/^\.\//, '').replace(/\/+$/, '')
    if (rawPrefix.length > 0) {
      const prefixCheck = validateWorkspaceRelativePath(rawPrefix)
      if (!prefixCheck.ok) {
        return { ok: false, error: 'unsafe_path', path: rawPrefix, detail: prefixCheck.reason }
      }
    }
    const pathPrefix = rawPrefix
    const limit = typeof options.limit === 'number' && options.limit > 0 ? Math.trunc(options.limit) : 200
    for (const [filePath, content] of Object.entries(this.files)) {
      if (pathPrefix && !(filePath === pathPrefix || filePath.startsWith(`${pathPrefix}/`))) continue
      if (options.glob && !matchGlob(filePath, options.glob)) continue
      content.split('\n').forEach((line, index) => {
        if (matches.length < limit && regex.test(line)) {
          matches.push({ path: filePath, line: index + 1, text: line })
        }
      })
    }
    return { ok: true, pattern, matches, count: matches.length }
  }

  find(pattern: string, options: { path?: string; limit?: number } = {}): unknown {
    const rawPrefix = (options.path ?? '').replace(/^\.\//, '').replace(/\/+$/, '')
    if (rawPrefix.length > 0) {
      const prefixCheck = validateWorkspaceRelativePath(rawPrefix)
      if (!prefixCheck.ok) {
        return { ok: false, error: 'unsafe_path', path: rawPrefix, detail: prefixCheck.reason }
      }
    }
    const pathPrefix = rawPrefix
    const limit = typeof options.limit === 'number' && options.limit > 0 ? Math.trunc(options.limit) : 200
    const files = Object.keys(this.files)
      .filter((filePath) => !pathPrefix || filePath === pathPrefix || filePath.startsWith(`${pathPrefix}/`))
      .filter((filePath) => matchGlob(filePath, pattern))
      .slice(0, limit)
    return { ok: true, pattern, files, count: files.length }
  }

  /** 工作区文件总量/数量配额（写与编辑共用，防止模型制造海量/巨型文件）。 */
  private quotaError(nextPath: string, nextContent: string): string | null {
    const existing = this.files[nextPath]
    const nextBytes = byteLengthOf(nextContent)
    if (nextBytes > SANDBOX_LIMITS.maxFileBytes) return `file_too_large:${nextPath}`
    if (existing === undefined && Object.keys(this.files).length >= SANDBOX_LIMITS.maxFiles) {
      return `too_many_files:${Object.keys(this.files).length}`
    }
    let total = nextBytes
    for (const [filePath, content] of Object.entries(this.files)) {
      if (filePath === nextPath) continue
      total += byteLengthOf(content)
    }
    if (total > SANDBOX_LIMITS.maxTotalBytes) return 'total_size_exceeded'
    return null
  }

  readFile(path: string, options: { offset?: number; limit?: number } = {}): unknown {
    const pathCheck = validateWorkspaceRelativePath(path)
    if (!pathCheck.ok) return { ok: false, error: 'unsafe_path', path, detail: pathCheck.reason }
    const content = this.files[path]
    if (content === undefined) return { ok: false, error: 'file_not_found', path }
    if (options.offset !== undefined || options.limit !== undefined) {
      const lines = content.split('\n')
      const start = Math.max(0, (options.offset ?? 1) - 1)
      const end = options.limit ? start + options.limit : lines.length
      return { ok: true, path, content: lines.slice(start, end).join('\n'), truncated: end < lines.length }
    }
    return { ok: true, path, content }
  }

  writeFile(path: string, content: string): unknown {
    const pathCheck = validateSandboxPath(path)
    if (!pathCheck.ok) return { ok: false, error: 'unsafe_path', path, detail: pathCheck.reason }
    if (typeof content !== 'string') {
      return { ok: false, error: 'invalid_arguments', path, detail: 'content 必须是字符串' }
    }
    const quota = this.quotaError(pathCheck.path, content)
    if (quota) return { ok: false, error: 'workspace_quota_exceeded', path, detail: quota }
    this.files[pathCheck.path] = content
    return { ok: true, path: pathCheck.path, bytes: Buffer.byteLength(content, 'utf8') }
  }

  editFile(path: string, edits: Array<{ oldText: string; newText: string }>): unknown {
    const pathCheck = validateSandboxPath(path)
    if (!pathCheck.ok) return { ok: false, error: 'unsafe_path', path, detail: pathCheck.reason }
    if (!(path in this.files)) return { ok: false, error: 'file_not_found', path }
    let content = this.files[path]!
    let replaced = 0
    for (const edit of edits) {
      if (!edit.oldText) return { ok: false, error: 'invalid_arguments', detail: 'oldText 不能为空' }
      if (!content.includes(edit.oldText)) {
        return { ok: false, error: 'oldText_not_found', path, oldText: edit.oldText.slice(0, 80) }
      }
      content = content.replace(edit.oldText, edit.newText)
      replaced += 1
    }
    const quota = this.quotaError(path, content)
    if (quota) return { ok: false, error: 'workspace_quota_exceeded', path, detail: quota }
    this.files[path] = content
    return { ok: true, path, replaced, bytes: Buffer.byteLength(content, 'utf8') }
  }

  runBash(command: string): ShellResponse {
    const segments = command
      .split('&&')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    if (segments.length === 0) {
      return { stdout: '', stderr: 'empty_command', exitCode: 2 }
    }
    let stdout = ''
    let stderr = ''
    let exitCode = 0
    for (const segment of segments) {
      const result = this.runShellSegment(segment)
      stdout += result.stdout
      stderr += result.stderr
      exitCode = result.exitCode
      if (exitCode !== 0) break
    }
    const combined = { stdout, stderr, exitCode }
    this.shellHistory.push({ command, ...combined })
    return combined
  }

  private runShellSegment(segment: string): ShellResponse {
    if (/^bun\s+test(?=$|\s)/.test(segment)) {
      const tokens = segment.split(/\s+/).filter((token) => token.length > 0)
      const args = tokens.slice(1)
      const files = this.filesForBun()
      const argCheck = validateBunTestArgs(args, Object.keys(files))
      if (!argCheck.ok) {
        return { stdout: '', stderr: `unsafe_test_arguments: ${argCheck.reason}`, exitCode: 2 }
      }
      const run = runBunInSandbox(files, argCheck.args, {
        timeoutMs: SANDBOX_LIMITS.defaultTimeoutMs,
        ...(this.requireOsSandbox ? { requireOsSandbox: true } : {}),
      })
      if (run.blocked) {
        return {
          stdout: '',
          stderr: `sandbox_blocked: ${run.blockedReason ?? 'unknown'}`,
          exitCode: 126,
        }
      }
      return { stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode }
    }
    if (/^bun(?=$|\s)/.test(segment)) {
      // 只允许受控 `bun test`；bun run / bun -e / bun install 等任意执行入口一律拒绝
      return { stdout: '', stderr: `unsafe_command_rejected: ${segment}`, exitCode: 126 }
    }
    const catMatch = /^cat\s+(.+)$/.exec(segment)
    if (catMatch) {
      const paths = catMatch[1]!.split(/\s+/).filter(Boolean)
      let out = ''
      for (const rawPath of paths) {
        const path = rawPath.replace(/^\.\//, '')
        const pathCheck = validateWorkspaceRelativePath(path)
        if (!pathCheck.ok) {
          return { stdout: '', stderr: `cat: unsafe_path: ${rawPath}`, exitCode: 1 }
        }
        const content = this.files[path]
        if (content === undefined) {
          return { stdout: '', stderr: `cat: ${rawPath}: No such file`, exitCode: 1 }
        }
        out += content
      }
      return { stdout: out, stderr: '', exitCode: 0 }
    }
    const lsMatch = /^ls(?:\s+(\S+))?$/.exec(segment)
    if (lsMatch) {
      const target = (lsMatch[1] ?? '').replace(/^\.\//, '').replace(/\/+$/, '')
      if (target.length > 0 && target !== '.') {
        const targetCheck = validateWorkspaceRelativePath(target)
        if (!targetCheck.ok) return { stdout: '', stderr: `ls: unsafe_path: ${target}`, exitCode: 1 }
      }
      const files = Object.keys(this.files)
        .filter((filePath) => !target || filePath.startsWith(`${target}/`))
        .map((filePath) => (target ? filePath.slice(target.length + 1) : filePath))
      return { stdout: `${files.join('\n')}${files.length > 0 ? '\n' : ''}`, stderr: '', exitCode: 0 }
    }
    const grepMatch = /^grep\s+((?:-[a-zA-Z]+\s+)*)(["']?)([^"'\s]+)\2(?:\s+(\S+))?/.exec(segment)
    if (grepMatch) {
      const flags = grepMatch[1] ?? ''
      const pattern = grepMatch[3]!
      const target = (grepMatch[4] ?? '').replace(/^\.\//, '')
      const result = this.grep(pattern, { path: target, ignoreCase: flags.includes('i') }) as {
        matches: Array<{ path: string; line: number; text: string }>
      }
      if (result.matches.length === 0) return { stdout: '', stderr: '', exitCode: 1 }
      return {
        stdout: `${result.matches.map((item) => `${item.path}:${item.line}:${item.text}`).join('\n')}\n`,
        stderr: '',
        exitCode: 0,
      }
    }
    if (/^git\s+branch\b/.test(segment)) {
      return { stdout: `${this.git.branch}\n`, stderr: '', exitCode: 0 }
    }
    if (/^git\s+status\b/.test(segment)) {
      return { stdout: `On branch ${this.git.branch}\n`, stderr: '', exitCode: 0 }
    }
    if (/^git\s+log\b/.test(segment)) {
      return {
        stdout: `${this.git.commits.map((commit) => `${commit.hash} ${commit.message}`).join('\n')}\n`,
        stderr: '',
        exitCode: 0,
      }
    }
    return { stdout: '', stderr: `mock_shell_unconfigured:${segment}`, exitCode: 127 }
  }

  private filesForBun(): Record<string, string> {
    const files: Record<string, string> = { ...this.files }
    if (!files['package.json']) {
      files['package.json'] = JSON.stringify({ name: 'mock-sandbox', private: true, type: 'module' })
    }
    return files
  }
}

function parseBrowserRows(files: Record<string, string>): BrowserDatasetRow[] | null {
  const raw = files['site/data/export-rows.json']
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return null
    const rows: BrowserDatasetRow[] = []
    for (const item of parsed) {
      if (!item || typeof item !== 'object') return null
      const record = item as Record<string, unknown>
      if (typeof record.id !== 'string' || typeof record.title !== 'string' || typeof record.value !== 'string') {
        return null
      }
      rows.push({ id: record.id, title: record.title, value: record.value })
    }
    return rows
  } catch {
    return null
  }
}

export function matchGlob(filePath: string, glob: string): boolean {
  const normalized = glob.replace(/^\*\*\//, '').replace(/^\*\//, '')
  const source = `^(?:.*/)?${normalized
    .split('*')
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')}$`
  try {
    return new RegExp(source).test(filePath)
  } catch {
    return filePath === normalized
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 参数 Schema 校验（与真实工具 Schema 的必填项/枚举一致）。 */
export function validateMockToolArgs(name: string, args: Record<string, unknown>): string | null {
  const str = (key: string): boolean => typeof args[key] === 'string'
  switch (name) {
    case 'read':
      return str('path') ? null : 'read 需要 path 字符串'
    case 'write':
      return str('path') && str('content') ? null : 'write 需要 path 与 content 字符串'
    case 'edit': {
      if (!str('path')) return 'edit 需要 path 字符串'
      if (!Array.isArray(args.edits) || args.edits.length === 0) return 'edit 需要非空 edits 数组'
      for (const item of args.edits) {
        if (!isRecord(item) || typeof item.oldText !== 'string' || typeof item.newText !== 'string') {
          return 'edit 的每个 edit 需要 oldText/newText 字符串'
        }
      }
      return null
    }
    case 'grep':
      return str('pattern') ? null : 'grep 需要 pattern 字符串'
    case 'find':
      return str('pattern') ? null : 'find 需要 pattern 字符串'
    case 'bash':
      return str('command') ? null : 'bash 需要 command 字符串'
    case 'web_search':
      return str('query') ? null : 'web_search 需要 query 字符串'
    case 'web_fetch':
      return str('url') ? null : 'web_fetch 需要 url 字符串'
    case 'page_open':
      if (!str('url') && !str('path')) return 'page_open 需要 url 或 path 之一'
      if (args.viewport !== undefined && !isRecord(args.viewport)) return 'page_open 的 viewport 必须是对象'
      return null
    case 'page_act': {
      const actions = ['click', 'fill', 'press', 'hover', 'scroll', 'select']
      if (typeof args.action !== 'string' || !actions.includes(args.action)) {
        return `page_act 需要 action ∈ ${actions.join('|')}`
      }
      return null
    }
    case 'page_extract': {
      const modes = ['text', 'markdown', 'style', 'box']
      if (typeof args.mode !== 'string' || !modes.includes(args.mode)) {
        return `page_extract 需要 mode ∈ ${modes.join('|')}`
      }
      if (args.screenshot !== undefined && typeof args.screenshot !== 'boolean') {
        return 'page_extract 的 screenshot 必须是布尔值'
      }
      return null
    }
    case 'page_wait': {
      const kinds = ['url', 'text', 'selector']
      if (typeof args.kind !== 'string' || !kinds.includes(args.kind)) {
        return `page_wait 需要 kind ∈ ${kinds.join('|')}`
      }
      return str('value') ? null : 'page_wait 需要 value 字符串'
    }
    case 'page_evaluate':
      return str('script') ? null : 'page_evaluate 需要 script 字符串'
    case 'page_tabs': {
      const actions = ['list', 'select', 'close']
      if (typeof args.action !== 'string' || !actions.includes(args.action)) {
        return `page_tabs 需要 action ∈ ${actions.join('|')}`
      }
      return null
    }
    case 'page_observe':
      if (args.maxElements !== undefined) {
        if (typeof args.maxElements !== 'number' || args.maxElements < 20 || args.maxElements > 400) {
          return 'page_observe 的 maxElements 需为 20-400 数字'
        }
      }
      return null
    case 'page_find':
      if (args.role !== undefined && typeof args.role !== 'string') return 'page_find 的 role 需为字符串'
      if (args.name !== undefined && typeof args.name !== 'string') return 'page_find 的 name 需为字符串'
      return null
    case 'page_screenshot':
    case 'page_close':
      return null
    case 'delegate_agent':
      return str('task') ? null : 'delegate_agent 需要 task 字符串'
    case 'delegate_agents': {
      if (!Array.isArray(args.tasks) || args.tasks.length === 0) return 'delegate_agents 需要非空 tasks 数组'
      for (const item of args.tasks) {
        if (!isRecord(item) || typeof item.task !== 'string') return 'delegate_agents 的每个任务需要 task 字符串'
      }
      return null
    }
    case 'present':
      return Array.isArray(args.items) ? null : 'present 需要 items 数组'
    default:
      if (name.startsWith('mcp__')) {
        if (!str('query')) return `${name} 需要 query 字符串`
        if (args.limit !== undefined && typeof args.limit !== 'number') return `${name} 的 limit 需为数字`
        return null
      }
      return null
  }
}

export interface ScenarioRuntime2431 {
  workspace: EvalWorkspace2431
  execute(name: string, args: Record<string, unknown>): Promise<unknown>
  cleanup(): void
}

/** 为 24.3.1 场景构造有状态工作区与工具执行器（不读 plannedCalls）。 */
export function createScenarioRuntime2431(
  seed: ScenarioWorkspaceSeed2431,
  options: { requireOsSandbox?: boolean } = {},
): ScenarioRuntime2431 {
  const workspace = new EvalWorkspace2431(seed, options)
  const dispatch = (name: string, args: Record<string, unknown>): unknown => {
    if (!isRecord(args)) return { ok: false, error: 'invalid_arguments', detail: '参数必须是对象' }
    const schemaError = validateMockToolArgs(name, args)
    if (schemaError) return { ok: false, error: 'invalid_arguments', detail: schemaError }
    switch (name) {
      case 'read':
        return workspace.readFile(String(args.path), {
          ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })
      case 'write':
        return workspace.writeFile(String(args.path), String(args.content))
      case 'edit':
        return workspace.editFile(
          String(args.path),
          (args.edits as Array<{ oldText: string; newText: string }>).map((item) => ({
            oldText: item.oldText,
            newText: item.newText,
          })),
        )
      case 'grep':
        return workspace.grep(String(args.pattern), {
          ...(typeof args.path === 'string' ? { path: args.path } : {}),
          ...(typeof args.glob === 'string' ? { glob: args.glob } : {}),
          ...(typeof args.ignoreCase === 'boolean' ? { ignoreCase: args.ignoreCase } : {}),
          ...(typeof args.literal === 'boolean' ? { literal: args.literal } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })
      case 'find':
        return workspace.find(String(args.pattern), {
          ...(typeof args.path === 'string' ? { path: args.path } : {}),
          ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
        })
      case 'bash':
        return workspace.runBash(String(args.command))
      case 'web_search':
        return workspace.webSearch(String(args.query), typeof args.maxResults === 'number' ? args.maxResults : undefined)
      case 'web_fetch':
        return workspace.webFetch(String(args.url))
      case 'page_open':
        return workspace.browser.open(args)
      case 'page_observe':
        return workspace.browser.observe(args)
      case 'page_find':
        return workspace.browser.find(args)
      case 'page_act':
        return workspace.browser.act(args)
      case 'page_extract': {
        const result = workspace.browser.extract(args)
        if (isRecord(result) && isRecord(result.screenshot) && typeof result.screenshot.file === 'string') {
          workspace.materializeScreenshot({ ok: true, file: result.screenshot.file })
        }
        return result
      }
      case 'page_wait':
        return workspace.browser.wait(args)
      case 'page_evaluate':
        return workspace.browser.evaluate(args)
      case 'page_tabs':
        return workspace.browser.tabs(args)
      case 'page_screenshot': {
        const shot = workspace.browser.screenshot()
        workspace.materializeScreenshot(shot)
        return shot
      }
      case 'page_close':
        return workspace.browser.close()
      case 'delegate_agent': {
        const result = workspace.runDelegation('single', [{ task: args.task, title: args.title }], 'single')
        return result
      }
      case 'delegate_agents': {
        const tasks = Array.isArray(args.tasks) ? (args.tasks as Array<{ task?: unknown; title?: unknown }>) : []
        return workspace.runDelegation('batch', tasks, 'batch')
      }
      case 'present':
        workspace.presentations.push({ items: args.items })
        return { ok: true }
      case 'memory_add':
        workspace.memory.push(String(args.text ?? ''))
        return { ok: true }
      case 'memory_list':
        return { ok: true, memories: [...workspace.memory] }
      case 'todo_list':
        return { ok: true, todos: Object.entries(workspace.todos).map(([id, done]) => ({ id, done })) }
      case 'todo_toggle': {
        const id = String(args.id ?? '')
        const next = workspace.todos[id] !== true
        workspace.todos[id] = next
        return { ok: true, id, done: next }
      }
      case 'ask_user':
        return { ok: true, answers: [] }
      case 'task_plan':
      case 'task_set_status':
      case 'task_clear':
      case 'propose_plan':
        return { ok: true }
      case 'task_list':
        return { ok: true, steps: [] }
      case 'skill':
        return { ok: true, content: '' }
      case 'shell_run':
        return { ok: true, stdout: '', stderr: '', exitCode: 0 }
      default:
        if (name.startsWith('mcp__')) return workspace.runMcp(name, args)
        return { ok: false, error: 'mock_tool_not_implemented', tool: name }
    }
  }

  return {
    workspace,
    async execute(name, args) {
      const safeArgs = isRecord(args) ? args : {}
      let result: unknown
      let ok = true
      let error: string | undefined
      try {
        result = dispatch(name, safeArgs)
        if (isRecord(result) && result.ok === false) {
          ok = false
          error = typeof result.error === 'string' ? result.error : 'logical_error'
        }
      } catch (thrown) {
        ok = false
        error = thrown instanceof Error ? thrown.message : String(thrown)
        result = { ok: false, error: 'mock_tool_threw', detail: error }
      }
      workspace.recordCall({
        name,
        args: safeArgs,
        ok,
        ...(result !== undefined ? { result } : {}),
        ...(error ? { error } : {}),
      })
      // 未实现/不存在/非法参数：返回结构化失败，不伪造成功结果。
      return result
    },
    cleanup() {
      // 工作区纯内存；行为测试临时目录由 runBunInSandbox 自行清理。
    },
  }
}

export { stableArgsKey }
