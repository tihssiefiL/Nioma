/**
 * Round 24.4.1：隔离工作区与真实生产工具定义（真实文件读写/搜索 + 可控页面/搜索/MCP/委派回调）。
 *
 * 工具清单不另建静态表：直接调用生产 `buildRealToolCatalog({ runtime })` →
 * `buildSessionToolset`，沿用生产工具工厂、过滤顺序与 schema。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type {
  DelegationOutcome,
  DelegationTask,
  PageActInput,
  PageActResult,
  PageExtractInput,
  PageExtractResult,
  PageFindQuery,
  PageObservation,
  PageOpenInput,
  PageOpenResult,
  PageScreenshotResult,
  PageSummary,
  PageViewState,
  PageWaitCondition,
  PageWaitResult,
} from '@nioma/protocol'
import { buildRealToolCatalog, type RealToolCatalogOptions } from '../../../../apps/desktop/src/main/services/real-tool-definitions'
import type { WorkspaceGrant } from '../../../../apps/desktop/src/main/services/workspace'
import type { PageCaller } from '../../../../apps/desktop/src/main/services/granted-page-tools'
import type { PlanToolOptions } from '../../../../apps/desktop/src/main/services/plan-tools'
import { ProcessRegistry } from '../../../../apps/desktop/src/main/services/process-registry'

export interface IsolatedWorkspace {
  base: string
  root: string
  outside: string
  writeGrant: WorkspaceGrant
  readGrant: WorkspaceGrant
  seedPath(relativePath: string, content: string): string
  writeFile(relativePath: string, content: string): string
  readFile(relativePath: string): string | null
  exists(relativePath: string): boolean
  listFiles(): string[]
  cleanup(): void
}

export function createIsolatedWorkspace(seed: { files?: Record<string, string> } = {}): IsolatedWorkspace {
  const base = mkdtempSync(join(tmpdir(), 'nioma-r2441-'))
  const root = join(base, 'project')
  const outside = join(base, 'outside')
  mkdirSync(root, { recursive: true })
  mkdirSync(outside, { recursive: true })
  const writeGrant: WorkspaceGrant = { root, mode: 'write', source: 'project', grantedAt: 1 }
  const readGrant: WorkspaceGrant = { ...writeGrant, mode: 'read' }
  const resolveInside = (relativePath: string): string => {
    const target = resolve(root, relativePath)
    if (target !== root && !target.startsWith(`${root}/`)) {
      throw new Error(`隔离工作区路径逃逸：${relativePath}`)
    }
    return target
  }
  const workspace: IsolatedWorkspace = {
    base,
    root,
    outside,
    writeGrant,
    readGrant,
    seedPath(relativePath, content) {
      const target = resolveInside(relativePath)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content, 'utf8')
      return target
    },
    writeFile(relativePath, content) {
      return workspace.seedPath(relativePath, content)
    },
    readFile(relativePath) {
      try {
        return readFileSync(resolveInside(relativePath), 'utf8')
      } catch {
        return null
      }
    },
    exists(relativePath) {
      try {
        return existsSync(resolveInside(relativePath))
      } catch {
        return false
      }
    },
    listFiles() {
      return Object.keys(seed.files ?? {})
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true })
    },
  }
  for (const [path, content] of Object.entries(seed.files ?? {})) {
    workspace.seedPath(path, content)
  }
  return workspace
}

export interface MockWebDocFixture {
  url: string
  title: string
  text: string
  keywordPattern: RegExp
}

export interface IsolatedToolRuntimeState {
  pageCalls: Array<{ tool: string; args: Record<string, unknown>; ok: boolean }>
  hostCalls: Array<{ method: string; payload: unknown }>
  webSearchCalls: string[]
  webFetchCalls: string[]
  delegationCalls: DelegationTask[][]
  deletions: number
  page: {
    pageId: string
    url: string
    title: string
    generation: number
    loading: boolean
    exported: boolean
  }
}

export interface IsolatedToolRuntimeOptions {
  workspace: IsolatedWorkspace
  grantMode?: 'read' | 'write'
  /** 仅启用方案审批时注册 propose_plan（与生产 shouldRegisterPlanTool 一致）。 */
  planApproval?: boolean
  /** 额外授权目录（如越权测试用的目录）。 */
  extraGrants?: WorkspaceGrant[]
  toolOptions?: Omit<RealToolCatalogOptions, 'runtime'>
  webDocs?: MockWebDocFixture[]
  browserRows?: Array<{ id: string; title: string }>
  mcp?: Record<string, Array<Record<string, unknown>>>
  /** 委派子任务结果（按任务文本返回独立结论）。 */
  delegationRules?: Array<{ pattern: RegExp; summary: string; output: string }>
  /** 自定义委派实现（例如在回调中启动真实子 Pi 会话）。 */
  delegate?: (tasks: DelegationTask[]) => Promise<DelegationOutcome[]>
  approvalPolicy?: (command: string) => { decision: 'allow' | 'deny'; feedback?: string }
  /** propose_plan 工具的宿主行为注入（方案审批测试）。 */
  plan?: PlanToolOptions
  pageFailure?: boolean
}

export interface IsolatedToolRuntimeResult {
  grants: WorkspaceGrant[]
  state: IsolatedToolRuntimeState
  pageCaller: PageCaller
  registered: string[]
  effective: ReturnType<typeof buildRealToolCatalog>['effective']
}

function pageSummary(state: IsolatedToolRuntimeState['page'], browserRows: Array<{ id: string; title: string }>, text: string): PageSummary {
  const elements = state.exported
    ? []
    : [{ ref: `r${state.generation}-1`, role: 'button', name: '导出' }]
  return {
    pageId: state.pageId,
    url: state.url,
    title: state.title,
    generation: state.generation,
    loading: state.loading,
    elements,
    truncated: false,
    counts: { candidates: elements.length, interactive: elements.length, context: 0 },
    text: text.replace('{{count}}', String(browserRows.length)),
    textTruncated: false,
    textLength: text.length,
  }
}

export function createIsolatedToolRuntime(options: IsolatedToolRuntimeOptions): IsolatedToolRuntimeResult {
  const workspace = options.workspace
  const mode = options.grantMode ?? 'write'
  const baseGrants = mode === 'read' ? [workspace.readGrant] : [workspace.writeGrant]
  const grants = [...baseGrants, ...(options.extraGrants ?? [])]
  const browserRows = options.browserRows ?? [
    { id: 'rec-1', title: '导出记录一' },
    { id: 'rec-2', title: '导出记录二' },
  ]
  const webDocs = options.webDocs ?? []
  const mcp = options.mcp ?? {}
  const state: IsolatedToolRuntimeState = {
    pageCalls: [],
    hostCalls: [],
    webSearchCalls: [],
    webFetchCalls: [],
    delegationCalls: [],
    deletions: 0,
    page: {
      pageId: 'mock-page-1',
      url: 'about:blank',
      title: '',
      generation: 0,
      loading: false,
      exported: false,
    },
  }

  const currentText = (): string => {
    if (!state.page.exported) return '导出管理页，按钮：导出'
    return `导出完成，共 {{count}} 条记录：${browserRows.map((row) => `${row.id} ${row.title}`).join('；')}`
  }

  const buildOpenResult = (url: string, title: string): PageOpenResult => {
    state.page.url = url
    state.page.title = title
    state.page.generation += 1
    state.page.loading = false
    state.page.exported = false
    return {
      ...state.page,
      summary: pageSummary(state.page, browserRows, currentText()),
      reusedTab: false,
    }
  }

  const pageCaller: PageCaller = {
    async open(input: PageOpenInput) {
      if (options.pageFailure) throw new Error('mock page failure')
      const source = input.url ?? input.path ?? ''
      const url = input.path ? `local://${input.path}` : source
      state.pageCalls.push({ tool: 'page_open', args: { ...input }, ok: true })
      return buildOpenResult(url, '导出管理页')
    },
    async observe(): Promise<PageObservation> {
      state.pageCalls.push({ tool: 'page_observe', args: {}, ok: true })
      const elements = state.page.exported
        ? []
        : [{ ref: `r${state.page.generation}-1`, role: 'button', name: '导出' }]
      return {
        pageId: state.page.pageId,
        url: state.page.url,
        title: state.page.title,
        generation: state.page.generation,
        elements,
        truncated: false,
        counts: { candidates: elements.length, interactive: elements.length, context: 0 },
      }
    },
    async act(input: PageActInput): Promise<PageActResult> {
      state.pageCalls.push({ tool: 'page_act', args: { ...input }, ok: true })
      const generationBefore = state.page.generation
      const navigated = input.action === 'click' && !state.page.exported
      if (navigated) {
        state.page.exported = true
        state.page.generation += 1
      }
      const summary = pageSummary(state.page, browserRows, currentText())
      return {
        ...state.page,
        action: input.action,
        generationBefore,
        change: {
          navigated,
          added: state.page.exported ? [] : summary.elements.map((e) => ({ role: e.role, name: e.name })),
          removed: navigated ? [{ role: 'button', name: '导出' }] : [],
          truncated: false,
        },
        summary,
        pending: false,
      }
    },
    async extract(input: PageExtractInput): Promise<PageExtractResult> {
      state.pageCalls.push({ tool: 'page_extract', args: { ...input }, ok: true })
      return {
        pageId: state.page.pageId,
        url: state.page.url,
        mode: input.mode,
        selector: input.selector ?? 'body',
        text: currentText().replace('{{count}}', String(browserRows.length)),
        truncated: false,
        generation: state.page.generation,
        consistency: 'skipped_loading',
      }
    },
    async screenshot(): Promise<PageScreenshotResult> {
      state.pageCalls.push({ tool: 'page_screenshot', args: {}, ok: true })
      const file = 'screenshots/export-done.png'
      workspace.seedPath(file, '[mock screenshot png placeholder]\n')
      return {
        pageId: state.page.pageId,
        url: state.page.url,
        mimeType: 'image/png',
        base64: '',
        bytes: 32,
        width: 1280,
        height: 900,
        file,
      }
    },
    async find(query: PageFindQuery): Promise<PageObservation> {
      state.pageCalls.push({ tool: 'page_find', args: { ...query }, ok: true })
      const observation = await pageCaller.observe()
      return observation
    },
    async waitFor(condition: PageWaitCondition, timeoutMs?: number): Promise<PageWaitResult> {
      state.pageCalls.push({ tool: 'page_wait', args: { condition, timeoutMs }, ok: true })
      return {
        pageId: state.page.pageId,
        url: state.page.url,
        matched: true,
        waitedMs: 1,
        condition,
        generation: state.page.generation,
        loading: false,
        evidence: currentText().replace('{{count}}', String(browserRows.length)),
        summary: pageSummary(state.page, browserRows, currentText()),
      }
    },
    async evaluate(script: string) {
      state.pageCalls.push({ tool: 'page_evaluate', args: { script }, ok: true })
      return { pageId: state.page.pageId, url: state.page.url, result: currentText() }
    },
    async close() {
      state.pageCalls.push({ tool: 'page_close', args: {}, ok: true })
      return { closed: true }
    },
    async tabs(): Promise<PageViewState | null> {
      return null
    },
    async selectTab() {
      return null
    },
    async closeTab() {
      return null
    },
  }

  const hostCall = async (method: string, payload: unknown): Promise<never> => {
    state.hostCalls.push({ method, payload })
    const p = (payload ?? {}) as Record<string, unknown>
    if (method === 'memoryList') return { items: [] } as never
    if (method === 'memoryAdd')
      return { item: { id: 'mem-1', text: String(p.text ?? ''), confidence: 0.8, source: 'user' } } as never
    if (method === 'memoryUpdate') return { updated: true } as never
    if (method === 'memoryRemove' || method === 'todoDelete' || method === 'taskClear')
      return { removed: true } as never
    if (method === 'todoList') return { items: [] } as never
    if (method === 'todoAdd') return { item: { id: 'todo-1', text: String(p.text ?? ''), done: false } } as never
    if (method === 'todoToggle') return { item: { id: String(p.id ?? 'todo-1'), text: '', done: true } } as never
    if (method === 'taskList') return { items: [] } as never
    if (method === 'taskSetStatus') return { items: [] } as never
    return {} as never
  }

  const delegate = async (tasks: DelegationTask[]): Promise<DelegationOutcome[]> => {
    state.delegationCalls.push(tasks)
    const rules = options.delegationRules ?? []
    return tasks.map((task, index) => {
      const matched = rules.find((rule) => rule.pattern.test(task.task))
      return {
        childSessionId: `mock-child-${index + 1}`,
        title: task.title ?? `子任务 ${index + 1}`,
        status: 'done' as const,
        output: matched?.summary ?? matched?.output ?? `完成：${task.task.slice(0, 40)}`,
        durationMs: 1,
        role: task.role,
        ...(task.taskId ? { taskId: task.taskId } : {}),
      }
    })
  }

  const baseToolOptions = options.toolOptions ?? {}
  const existingPolicy = baseToolOptions.toolPolicy
  const mergedToolPolicy =
    options.planApproval === true
      ? existingPolicy
      : {
          ...(existingPolicy ?? {}),
          deny: [...new Set([...(existingPolicy?.deny ?? []), 'propose_plan'])],
        }
  const catalog = buildRealToolCatalog({
    ...baseToolOptions,
    ...(mergedToolPolicy ? { toolPolicy: mergedToolPolicy } : {}),
    runtime: {
      root: workspace.root,
      grants,
      collector: undefined,
      pageCaller,
      hostCall,
      delegate: options.delegate ?? delegate,
      ...(options.plan ? { plan: options.plan } : {}),
      webSearch: async (query: string) => {
        state.webSearchCalls.push(query)
        return webDocs
          .filter((doc) => doc.keywordPattern.test(query) || doc.keywordPattern.test(doc.title))
          .map((doc) => ({
            title: doc.title,
            url: doc.url,
            snippet: doc.text.slice(0, 120),
          }))
      },
      present: { onPresent: (items) => items },
      ...(options.approvalPolicy
        ? {
            bashGovernance: {
              sessionId: 'r2441-isolated',
              runId: 'r2441-isolated',
              registry: new ProcessRegistry(join(workspace.base, 'process-registry.jsonl')),
              approve: async (input: { command: string; preview?: string }) => {
                const verdict = options.approvalPolicy!(input.command)
                return verdict.decision === 'allow'
                  ? { decision: 'allow' as const, source: 'user' as const }
                  : {
                      decision: 'deny' as const,
                      source: 'user' as const,
                      feedback: verdict.feedback ?? '测试策略拒绝',
                    }
              },
              audit: () => undefined,
            } as never,
          }
        : {}),
    },
  })

  // mcp 数据由外部场景按需读取（保留字段避免未使用告警）。
  void mcp
  return {
    grants,
    state,
    pageCaller,
    registered: catalog.registered,
    effective: catalog.effective,
  }
}
