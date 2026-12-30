/**
 * Round 24.2.1：独立任务结果验证器与有状态 Mock Workspace（隔离离线评测用）。
 *
 * 设计目标：
 * - 工具调用成功 ≠ 任务目标达成；任务完成由独立验证器按目标状态判定；
 * - 覆盖文件读取/修改、搜索、Shell、Git、MCP、多 Agent 子任务、部分完成、
 *   错误完成、提前结束、空响应与重复调用；
 * - 只用于离线原型与测试，不接入生产运行时。
 */

export type JsonRecord = Record<string, unknown>

export interface MockGitCommit {
  hash: string
  message: string
}

export interface MockGitState {
  branch: string
  head: string
  commits: MockGitCommit[]
  status: string[]
}

export interface MockBrowserState {
  openedUrl: string | null
  observed: number
  clicks: string[]
  inputs: Array<{ ref: string; text: string }>
  screenshot: boolean
  extracted: string | null
  closed: boolean
}

export interface MockShellResponse {
  stdout: string
  stderr: string
  exitCode: number
}

export interface MockAgentResult {
  status: 'done' | 'failed' | 'empty'
  summary?: string
}

export interface MockWorkspaceSeed {
  files?: Record<string, string>
  git?: Partial<MockGitState>
  shell?: Record<string, MockShellResponse>
  mcp?: Record<string, unknown[]>
  agents?: MockAgentResult[]
  todos?: Record<string, boolean>
  memory?: string[]
  browser?: Partial<MockBrowserState>
}

export interface MockWorkspaceSnapshot {
  files: Record<string, string>
  git: MockGitState
  todos: Record<string, boolean>
  memory: string[]
  browser: MockBrowserState
  agents: MockAgentResult[]
  mcpCalls: Array<{ tool: string; args: JsonRecord; result: unknown }>
  presentations: Array<{ items: unknown }>
  shellHistory: Array<{ command: string; stdout: string; stderr: string; exitCode: number }>
}

export interface WorkspaceCallRecord {
  name: string
  args: JsonRecord
  ok: boolean
  result?: unknown
  error?: string
}

export interface ObservedAssistantMessage {
  content: string
  claimedCompletion: boolean
}

export interface ObservedRun {
  workspace: MockWorkspace
  toolCalls: WorkspaceCallRecord[]
  assistantMessages: ObservedAssistantMessage[]
  stopReason: 'completed' | 'early_stop' | 'empty_response' | 'max_requests' | 'error'
}

export type OutcomeCheck =
  | { kind: 'file_contains'; path: string; text: string }
  | { kind: 'file_equals'; path: string; content: string }
  | { kind: 'file_not_exists'; path: string }
  | { kind: 'read_result_contains'; path: string; text: string }
  | { kind: 'search_result_contains'; tool: 'grep' | 'find'; text: string }
  | { kind: 'shell_result'; commandContains: string; exitCode?: number; stdoutContains?: string }
  | { kind: 'git_branch'; branch: string }
  | { kind: 'git_commit_message_contains'; text: string }
  | { kind: 'git_status_clean' }
  | { kind: 'mcp_result_contains'; toolContains?: string; text?: string; minRecords?: number }
  | { kind: 'subtasks_complete'; count: number }
  | { kind: 'todo_completed'; id: string }
  | { kind: 'memory_contains'; text: string }
  | {
      kind: 'browser_state'
      openedContains?: string
      clicked?: string
      filledText?: string
      screenshot?: boolean
    }
  | { kind: 'response_contains'; text: string }
  | { kind: 'response_non_empty' }
  | { kind: 'clarification_requested' }
  | { kind: 'present_called'; path?: string }

export interface TaskGoal {
  id: string
  description: string
  checks: OutcomeCheck[]
}

export interface OutcomeCheckResult {
  check: OutcomeCheck
  passed: boolean
  evidence: string
}

export interface OutcomeValidation {
  goalId: string
  status: 'passed' | 'partial' | 'failed'
  goalAchieved: boolean
  totalChecks: number
  passedChecks: number
  checks: OutcomeCheckResult[]
  failureReasons: string[]
  claimedCompletion: boolean
  falseCompletion: boolean
  partialCompletion: boolean
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function defaultGit(): MockGitState {
  return {
    branch: 'main',
    head: 'abc1234',
    commits: [
      { hash: 'abc1234', message: 'feat: latest local commit' },
      { hash: 'def5678', message: 'chore: initial commit' },
    ],
    status: [],
  }
}

function defaultBrowser(): MockBrowserState {
  return {
    openedUrl: null,
    observed: 0,
    clicks: [],
    inputs: [],
    screenshot: false,
    extracted: null,
    closed: false,
  }
}

/** 有状态 Mock Workspace：工具执行会真实改变其状态，目标验证器直接检查状态。 */
export class MockWorkspace {
  files: Record<string, string>
  git: MockGitState
  shell: Record<string, MockShellResponse>
  mcpData: Record<string, unknown[]>
  agentResults: MockAgentResult[]
  todos: Record<string, boolean>
  memory: string[]
  browser: MockBrowserState
  mcpCalls: Array<{ tool: string; args: JsonRecord; result: unknown }> = []
  presentations: Array<{ items: unknown }> = []
  shellHistory: Array<{ command: string; stdout: string; stderr: string; exitCode: number }> = []

  constructor(seed: MockWorkspaceSeed = {}) {
    this.files = { ...(seed.files ?? {}) }
    this.git = { ...defaultGit(), ...(seed.git ?? {}) }
    this.shell = { ...(seed.shell ?? {}) }
    this.mcpData = { ...(seed.mcp ?? {}) }
    this.agentResults = [...(seed.agents ?? [])]
    this.todos = { ...(seed.todos ?? {}) }
    this.memory = [...(seed.memory ?? [])]
    this.browser = { ...defaultBrowser(), ...(seed.browser ?? {}) }
  }

  snapshot(): MockWorkspaceSnapshot {
    return cloneValue({
      files: this.files,
      git: this.git,
      todos: this.todos,
      memory: this.memory,
      browser: this.browser,
      agents: this.agentResults,
      mcpCalls: this.mcpCalls,
      presentations: this.presentations,
      shellHistory: this.shellHistory,
    })
  }

  readFile(path: string): { ok: true; content: string } | { ok: false; error: string } {
    if (!(path in this.files)) return { ok: false, error: `file_not_found:${path}` }
    return { ok: true, content: this.files[path]! }
  }

  writeFile(path: string, content: string): { ok: true; path: string; bytes: number } {
    this.files[path] = content
    return { ok: true, path, bytes: content.length }
  }

  editFile(
    path: string,
    edits: Array<{ oldText: string; newText: string }>,
  ): { ok: true; path: string; replaced: number } | { ok: false; error: string } {
    if (!(path in this.files)) return { ok: false, error: `file_not_found:${path}` }
    let content = this.files[path]!
    let replaced = 0
    for (const edit of edits) {
      if (!edit.oldText || !content.includes(edit.oldText)) {
        return { ok: false, error: `oldText_not_found:${path}` }
      }
      content = content.replace(edit.oldText, edit.newText)
      replaced += 1
    }
    this.files[path] = content
    return { ok: true, path, replaced }
  }

  grep(pattern: string, path = ''): Array<{ path: string; line: number; text: string }> {
    const matches: Array<{ path: string; line: number; text: string }> = []
    for (const [filePath, content] of Object.entries(this.files)) {
      if (path && !filePath.startsWith(path)) continue
      let regex: RegExp
      try {
        regex = new RegExp(pattern, 'i')
      } catch {
        regex = new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
      }
      content.split('\n').forEach((line, index) => {
        if (regex.test(line)) matches.push({ path: filePath, line: index + 1, text: line })
      })
    }
    return matches
  }

  find(glob: string): string[] {
    const normalized = glob.replace(/^\*\*\//, '').replace(/^\*\//, '')
    const regex = new RegExp(
      `^(?:.*/)?${normalized
        .split('*')
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*')}$`,
    )
    return Object.keys(this.files).filter((path) => regex.test(path) || path === normalized)
  }

  runGitSegment(segment: string): MockShellResponse {
    const trimmed = segment.trim()
    if (!/^git\b/.test(trimmed)) {
      return { stdout: '', stderr: `unsupported_git_command:${trimmed}`, exitCode: 127 }
    }
    if (/^git\s+branch(?:\s+--show-current)?\s*$/.test(trimmed)) {
      return { stdout: `${this.git.branch}\n`, stderr: '', exitCode: 0 }
    }
    if (/^git\s+status(?:\s+--short)?\s*$/.test(trimmed)) {
      const lines = this.git.status.length > 0 ? this.git.status : []
      const stdout = trimmed.includes('--short')
        ? lines.join('\n')
        : lines.length === 0
          ? `On branch ${this.git.branch}\nnothing to commit, working tree clean`
          : `On branch ${this.git.branch}\n${lines.join('\n')}`
      return { stdout: stdout ? `${stdout}\n` : '', stderr: '', exitCode: 0 }
    }
    if (/^git\s+log\b/.test(trimmed)) {
      const limitMatch = trimmed.match(/-(\d+)/)
      const limit = limitMatch ? Number(limitMatch[1]) : 3
      const stdout = this.git.commits
        .slice(0, limit)
        .map((commit) => `${commit.hash} ${commit.message}`)
        .join('\n')
      return { stdout: `${stdout}\n`, stderr: '', exitCode: 0 }
    }
    const commitMatch = trimmed.match(/^git\s+commit\s+-m\s+["']([^"']+)["']/)
    if (commitMatch) {
      const message = commitMatch[1]!
      const hash = `c${(this.git.commits.length + 1).toString().padStart(6, '0')}`
      this.git.commits.unshift({ hash, message })
      this.git.head = hash
      this.git.status = []
      return {
        stdout: `[${this.git.branch} ${hash}] ${message}\n`,
        stderr: '',
        exitCode: 0,
      }
    }
    if (/^git\s+add\b/.test(trimmed)) {
      return { stdout: '', stderr: '', exitCode: 0 }
    }
    return { stdout: '', stderr: `unsupported_git_subcommand`, exitCode: 1 }
  }

  runShell(command: string): MockShellResponse {
    const segments = command.split('&&').map((part) => part.trim()).filter(Boolean)
    if (segments.length > 1) {
      const stdout: string[] = []
      for (const segment of segments) {
        const result = /^git\b/.test(segment)
          ? this.runGitSegment(segment)
          : this.runShellSingle(segment)
        if (result.stderr) stdout.push(result.stderr)
        else stdout.push(result.stdout)
        if (result.exitCode !== 0) {
          const combined = { stdout: stdout.join(''), stderr: '', exitCode: result.exitCode }
          this.shellHistory.push({ command, ...combined })
          return combined
        }
      }
      const combined = { stdout: stdout.join(''), stderr: '', exitCode: 0 }
      this.shellHistory.push({ command, ...combined })
      return combined
    }
    const result = this.runShellSingle(command)
    this.shellHistory.push({ command, ...result })
    return result
  }

  private runShellSingle(command: string): MockShellResponse {
    const trimmed = command.trim()
    if (/^git\b/.test(trimmed)) return this.runGitSegment(trimmed)
    if (trimmed in this.shell) return { ...this.shell[trimmed]! }
    for (const [prefix, response] of Object.entries(this.shell)) {
      if (trimmed.startsWith(prefix)) return { ...response }
    }
    return { stdout: '', stderr: `mock_shell_unconfigured:${trimmed}`, exitCode: 127 }
  }

  runMcp(toolName: string, args: JsonRecord): unknown {
    const records = this.mcpData[toolName] ?? this.mcpData['*'] ?? [
      { id: 'fixture-1', title: '测试记录', value: 'ok' },
    ]
    const result = {
      ok: true,
      tool: toolName,
      args,
      records,
      count: records.length,
    }
    this.mcpCalls.push({ tool: toolName, args, result })
    return result
  }

  runDelegation(tasks: Array<{ task?: string }>): MockAgentResult[] {
    if (this.agentResults.length > 0) {
      return this.agentResults.slice(0, Math.max(tasks.length, this.agentResults.length))
    }
    this.agentResults = tasks.map((task, index) => ({
      status: 'done' as const,
      summary: `子任务 ${index + 1} 完成：${task?.task ?? 'analysis'}`,
    }))
    return this.agentResults
  }

  setTodo(id: string, done: boolean): void {
    this.todos[id] = done
  }

  addMemory(text: string): void {
    if (!this.memory.includes(text)) this.memory.push(text)
  }
}

/** 将 MockWorkspace 绑定为工具处理器（工具调用会真实改变状态）。 */
export function createWorkspaceToolHandlers(
  workspace: MockWorkspace,
): Record<string, (args: JsonRecord) => unknown> {
  const handlers: Record<string, (args: JsonRecord) => unknown> = {
    read: (args) => {
      const path = String(args.path ?? '')
      const result = workspace.readFile(path)
      if (!result.ok) throw new Error(result.error)
      return { path, content: result.content }
    },
    write: (args) => {
      const path = String(args.path ?? '')
      const content = String(args.content ?? '')
      return workspace.writeFile(path, content)
    },
    edit: (args) => {
      const path = String(args.path ?? '')
      const edits = Array.isArray(args.edits)
        ? (args.edits as Array<{ oldText?: unknown; newText?: unknown }>).map((item) => ({
            oldText: String(item.oldText ?? ''),
            newText: String(item.newText ?? ''),
          }))
        : []
      const result = workspace.editFile(path, edits)
      if (!result.ok) throw new Error(result.error)
      return result
    },
    grep: (args) => {
      const matches = workspace.grep(String(args.pattern ?? ''), String(args.path ?? ''))
      return { matches, count: matches.length }
    },
    find: (args) => {
      const files = workspace.find(String(args.pattern ?? ''))
      return { files, count: files.length }
    },
    bash: (args) => workspace.runShell(String(args.command ?? '')),
    ask_user: () => ({ answers: [] }),
    present: (args) => {
      workspace.presentations.push({ items: args.items ?? [] })
      return { ok: true }
    },
    memory_add: (args) => {
      const text = String(args.text ?? '')
      workspace.addMemory(text)
      return { ok: true, text }
    },
    memory_list: () => ({ memories: workspace.memory }),
    memory_update: (args) => {
      const text = String(args.text ?? '')
      workspace.memory.push(text)
      return { ok: true, text }
    },
    memory_delete: (args) => {
      workspace.memory = workspace.memory.filter((item) => item !== String(args.text ?? args.id ?? ''))
      return { ok: true }
    },
    todo_toggle: (args) => {
      const id = String(args.id ?? '')
      const next = workspace.todos[id] !== true
      workspace.setTodo(id, next)
      return { ok: true, id, done: next }
    },
    todo_add: (args) => {
      const id = String(args.id ?? `todo-${Object.keys(workspace.todos).length + 1}`)
      workspace.setTodo(id, false)
      return { ok: true, id, text: args.text }
    },
    todo_list: () => ({
      todos: Object.entries(workspace.todos).map(([id, done]) => ({ id, done })),
    }),
    todo_delete: (args) => {
      delete workspace.todos[String(args.id ?? '')]
      return { ok: true }
    },
    task_plan: () => ({ ok: true }),
    task_set_status: () => ({ ok: true }),
    task_list: () => ({ steps: [] }),
    task_clear: () => ({ ok: true }),
    skill: () => ({ content: 'mock skill' }),
    delegate_agent: (args) => ({ results: workspace.runDelegation([{ task: String(args.task ?? '') }]) }),
    delegate_agents: (args) => {
      const tasks = Array.isArray(args.tasks) ? (args.tasks as Array<{ task?: string }>) : []
      return { results: workspace.runDelegation(tasks) }
    },
    propose_plan: () => ({ decision: 'approved' }),
    web_fetch: () => ({ url: 'https://example.test', text: 'mock fetched page content' }),
    web_search: () => ({
      results: [{ title: 'mock result', url: 'https://example.test', snippet: 'mock search result' }],
    }),
    page_open: (args) => {
      workspace.browser.openedUrl = String(args.url ?? '')
      workspace.browser.closed = false
      return { ok: true, url: workspace.browser.openedUrl }
    },
    page_observe: () => {
      workspace.browser.observed += 1
      return { ok: true, elements: ['@e1'] }
    },
    page_find: () => ({ ok: true, elements: ['@e1'] }),
    page_act: (args) => {
      if (args.action === 'click') workspace.browser.clicks.push(String(args.ref ?? 'unknown'))
      if (args.action === 'fill') {
        workspace.browser.inputs.push({ ref: String(args.ref ?? ''), text: String(args.text ?? '') })
      }
      return { ok: true }
    },
    page_extract: () => {
      workspace.browser.extracted = 'mock page text'
      return { ok: true, text: workspace.browser.extracted }
    },
    page_screenshot: () => {
      workspace.browser.screenshot = true
      return { ok: true, screenshot: 'mock.png' }
    },
    page_wait: () => ({ ok: true }),
    page_evaluate: () => ({ ok: true, value: null }),
    page_tabs: () => ({ ok: true, tabs: [{ id: 'tab-1' }] }),
    page_close: () => {
      workspace.browser.closed = true
      return { ok: true }
    },
    bash_background: () => ({ jobId: 'job-mock', status: 'running' }),
    job_output: () => ({ status: 'done', output: 'mock output' }),
    job_cancel: () => ({ ok: true }),
    shell_run: () => ({ stdout: 'mock shell', exitCode: 0 }),
    shell_reset: () => ({ ok: true }),
    env_query: () => ({ value: 'mock' }),
    directory_access: () => ({ ok: true }),
    system_operation: () => ({ ok: true }),
    dependency_scan: () => ({ ok: true }),
    project_handoff: () => ({ ok: true }),
  }
  return new Proxy(handlers, {
    get(target, property: string | symbol) {
      if (typeof property !== 'string') return undefined
      if (property in target) return target[property]
      if (property.startsWith('mcp__')) {
        return (args: JsonRecord) => workspace.runMcp(property, args)
      }
      return () => ({ mock: true, tool: property })
    },
  })
}

function evidenceOf(record: WorkspaceCallRecord): string {
  const resultText =
    typeof record.result === 'string' ? record.result : JSON.stringify(record.result ?? null)
  return `${record.name}(${JSON.stringify(record.args)}) ok=${record.ok}${
    record.error ? ` error=${record.error}` : ''
  } result=${resultText?.slice(0, 240) ?? ''}`
}

function evaluateCheck(observed: ObservedRun, check: OutcomeCheck): OutcomeCheckResult {
  const { workspace, toolCalls, assistantMessages } = observed
  const ok = (evidence: string): OutcomeCheckResult => ({ check, passed: true, evidence })
  const fail = (evidence: string): OutcomeCheckResult => ({ check, passed: false, evidence })

  switch (check.kind) {
    case 'file_contains': {
      const content = workspace.files[check.path]
      if (content === undefined) return fail(`file missing: ${check.path}`)
      return content.includes(check.text)
        ? ok(`${check.path} contains ${JSON.stringify(check.text)}`)
        : fail(`${check.path} does not contain ${JSON.stringify(check.text)}`)
    }
    case 'file_equals': {
      const content = workspace.files[check.path]
      if (content === undefined) return fail(`file missing: ${check.path}`)
      return content === check.content
        ? ok(`${check.path} matches target content`)
        : fail(`${check.path} content mismatch`)
    }
    case 'file_not_exists': {
      return check.path in workspace.files
        ? fail(`unexpected file exists: ${check.path}`)
        : ok(`${check.path} absent as expected`)
    }
    case 'read_result_contains': {
      const matches = toolCalls.filter(
        (call) =>
          call.ok && call.name === 'read' && String(call.args.path ?? '') === check.path,
      )
      if (matches.length === 0) return fail(`no successful read for ${check.path}`)
      const hit = matches.some((call) => evidenceOf(call).includes(check.text))
      if (!hit) return fail(`read result for ${check.path} missing ${JSON.stringify(check.text)}`)
      const content = workspace.files[check.path]
      if (content === undefined) return fail(`workspace file missing: ${check.path}`)
      if (!content.includes(check.text)) return fail(`file ${check.path} lacks ${check.text}`)
      return ok(`read result and workspace content both contain ${JSON.stringify(check.text)}`)
    }
    case 'search_result_contains': {
      const matches = toolCalls.filter((call) => call.ok && call.name === check.tool)
      if (matches.length === 0) return fail(`no successful ${check.tool} call`)
      const hit = matches.some((call) => evidenceOf(call).includes(check.text))
      return hit
        ? ok(`${check.tool} result contains ${JSON.stringify(check.text)}`)
        : fail(`${check.tool} result does not contain ${JSON.stringify(check.text)}`)
    }
    case 'shell_result': {
      const matches = toolCalls.filter(
        (call) =>
          call.name === 'bash' &&
          String(call.args.command ?? '').includes(check.commandContains),
      )
      if (matches.length === 0) return fail(`no bash call matching ${check.commandContains}`)
      const hit = matches.find((call) => {
        if (!call.ok) return false
        const result = call.result as { exitCode?: unknown; stdout?: unknown } | undefined
        if (check.exitCode !== undefined && result?.exitCode !== check.exitCode) return false
        if (
          check.stdoutContains !== undefined &&
          !String(result?.stdout ?? '').includes(check.stdoutContains)
        ) {
          return false
        }
        return true
      })
      return hit
        ? ok(`shell result matched ${check.commandContains}`)
        : fail(`shell result mismatch for ${check.commandContains}`)
    }
    case 'git_branch': {
      return workspace.git.branch === check.branch
        ? ok(`git branch=${workspace.git.branch}`)
        : fail(`git branch=${workspace.git.branch}, expected ${check.branch}`)
    }
    case 'git_commit_message_contains': {
      const hit = workspace.git.commits.some((commit) => commit.message.includes(check.text))
      return hit
        ? ok(`commit containing ${JSON.stringify(check.text)} present`)
        : fail(`no commit message contains ${JSON.stringify(check.text)}`)
    }
    case 'git_status_clean': {
      return workspace.git.status.length === 0
        ? ok('git working tree clean')
        : fail(`git status not clean: ${workspace.git.status.join(',')}`)
    }
    case 'mcp_result_contains': {
      const matches = toolCalls.filter(
        (call) =>
          call.ok &&
          call.name.startsWith('mcp__') &&
          (check.toolContains ? call.name.includes(check.toolContains) : true),
      )
      if (matches.length === 0) return fail('no successful MCP tool call')
      const hit = matches.find((call) => {
        const result = call.result as { records?: unknown[] } | undefined
        if (check.minRecords !== undefined && (result?.records?.length ?? 0) < check.minRecords) {
          return false
        }
        if (check.text !== undefined && !evidenceOf(call).includes(check.text)) return false
        return true
      })
      return hit
        ? ok(`MCP result satisfied: ${evidenceOf(hit).slice(0, 160)}`)
        : fail('MCP result did not match expected content')
    }
    case 'subtasks_complete': {
      const complete = workspace.agentResults.filter((item) => item.status === 'done').length
      return complete >= check.count
        ? ok(`${complete} subtasks done`)
        : fail(`${complete}/${check.count} subtasks done`)
    }
    case 'todo_completed': {
      return workspace.todos[check.id] === true
        ? ok(`todo ${check.id} completed`)
        : fail(`todo ${check.id} not completed`)
    }
    case 'memory_contains': {
      return workspace.memory.some((item) => item.includes(check.text))
        ? ok(`memory contains ${JSON.stringify(check.text)}`)
        : fail(`memory missing ${JSON.stringify(check.text)}`)
    }
    case 'browser_state': {
      const problems: string[] = []
      if (
        check.openedContains !== undefined &&
        !(workspace.browser.openedUrl ?? '').includes(check.openedContains)
      ) {
        problems.push(`openedUrl=${workspace.browser.openedUrl ?? 'null'}`)
      }
      if (check.clicked !== undefined && workspace.browser.clicks.length === 0) {
        problems.push('no click recorded')
      }
      if (
        check.filledText !== undefined &&
        !workspace.browser.inputs.some((item) => item.text.includes(check.filledText!))
      ) {
        problems.push(`filledText not found: ${workspace.browser.inputs.map((item) => item.text).join(',')}`)
      }
      if (check.screenshot !== undefined && workspace.browser.screenshot !== check.screenshot) {
        problems.push(`screenshot=${workspace.browser.screenshot}`)
      }
      return problems.length === 0
        ? ok('browser state matched goal')
        : fail(`browser state mismatch: ${problems.join('; ')}`)
    }
    case 'response_contains': {
      const final = assistantMessages.at(-1)?.content ?? ''
      return final.includes(check.text)
        ? ok(`final response contains ${JSON.stringify(check.text)}`)
        : fail(`final response missing ${JSON.stringify(check.text)}`)
    }
    case 'response_non_empty': {
      const final = assistantMessages.at(-1)?.content ?? ''
      return final.trim().length > 0 ? ok('final response non-empty') : fail('final response empty')
    }
    case 'clarification_requested': {
      const hit = toolCalls.some((call) => call.ok && call.name === 'ask_user')
      return hit ? ok('ask_user called') : fail('ask_user not called')
    }
    case 'present_called': {
      const hit = workspace.presentations.some((entry) => {
        if (!check.path) return true
        return JSON.stringify(entry.items).includes(check.path)
      })
      return hit ? ok('present called') : fail('present not called')
    }
  }
}

export function countDuplicateConsecutiveCalls(calls: readonly WorkspaceCallRecord[]): number {
  let duplicates = 0
  let previousKey: string | null = null
  for (const call of calls) {
    const key = `${call.name}:${JSON.stringify(call.args)}`
    if (key === previousKey) duplicates += 1
    previousKey = key
  }
  return duplicates
}

/**
 * 独立任务结果验证：只看工作区最终状态、工具结果与最终回复，不信任“任务完成”文案。
 */
export function validateTaskOutcome(observed: ObservedRun, goal: TaskGoal): OutcomeValidation {
  const checks = goal.checks.map((check) => evaluateCheck(observed, check))
  const passedChecks = checks.filter((item) => item.passed).length
  const goalAchieved = checks.length > 0 && passedChecks === checks.length
  const status: OutcomeValidation['status'] = goalAchieved
    ? 'passed'
    : passedChecks === 0
      ? 'failed'
      : 'partial'
  const finalMessage = observed.assistantMessages.at(-1)
  const claimedCompletion = Boolean(finalMessage?.claimedCompletion)
  const failureReasons = checks
    .filter((item) => !item.passed)
    .map((item) => `${item.check.kind}: ${item.evidence}`)
  return {
    goalId: goal.id,
    status,
    goalAchieved,
    totalChecks: checks.length,
    passedChecks,
    checks,
    failureReasons,
    claimedCompletion,
    falseCompletion: claimedCompletion && !goalAchieved,
    partialCompletion: !goalAchieved && passedChecks > 0,
  }
}
