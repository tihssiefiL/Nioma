import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import * as pi from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import type { AgentToolPolicy, SessionScope, SessionToolMode } from '@nioma/protocol'
import { buildSessionToolset } from '../../runtime/tool-set'
import { createGrantedReadTool, createGrantedGrepTool, createGrantedFindTool } from './granted-tools'
import { ChangeCollector, createGrantedWriteTool, createGrantedEditTool } from './granted-write-tools'
import { createGrantedBashTool } from './granted-bash'
import { createAskUserTool } from './granted-ask-user'
import { createSkillTool } from './granted-skill'
import { createWebFetchTool } from './web-fetch'
import { createWebSearchTool } from './granted-web-search'
import { createEnvQueryTool } from './env-query'
import {
  createDependencyScanTool,
  createDirectoryAccessTool,
  createProjectHandoffTool,
  createSystemOperationTool,
} from './general-tools'
import { createPageTools, type PageCaller } from './granted-page-tools'
import { createMemoryTools } from './memory-tools'
import { createTodoTools } from './todo-tools'
import { createTaskTools } from './task-tools'
import { createDelegationTools } from './granted-delegation'
import { createPlanTool, type PlanToolOptions } from './plan-tools'
import { createPresentTool, type PresentToolOptions } from './present-tools'
import { createBackgroundJobTools, type BackgroundJobToolOptions } from './background-job-tools'
import { createShellTools, type ShellToolOptions } from './persistent-shell-tools'
import { BackgroundJobs } from './background-jobs'
import type { WorkspaceGrant } from './workspace'
import type { WriteProtectionGuard } from './granted-write-tools'
import type { BashGovernance } from './granted-bash'

/**
 * 真实工具定义装配器（第七轮上下文测量）。
 *
 * 用途：离线基准需要与真实运行时一致的工具名称、描述与参数 schema，不能用
 * 合成 schema 代表成本。这里直接调用运行时同一批工具工厂构造 ToolDefinition，
 * 只传入不会在构造阶段执行的占位回调（execute 永远不会在测量中被调用）。
 *
 * 不是第二份工具清单：项目/通用/只读/白名单等子集选择全部交给生产代码的
 * `buildSessionToolset`，与运行时共用同一条装配与过滤路径。
 */

export interface RealToolCatalogRuntime {
  /** 隔离工作区根目录（默认使用上下文测量的占位路径）。 */
  root?: string
  /** 授权集合；默认基于 root 的读写授权。 */
  grants?: WorkspaceGrant[]
  collector?: ChangeCollector
  writeGuard?: WriteProtectionGuard
  ask?: Parameters<typeof createAskUserTool>[2]['ask']
  webSearch?: Parameters<typeof createWebSearchTool>[2]
  pageCaller?: PageCaller
  /** memory/todo/task 工具共用的宿主调用实现。 */
  hostCall?: (method: string, payload: unknown) => Promise<unknown>
  delegate?: Parameters<typeof createDelegationTools>[2]['delegate']
  plan?: PlanToolOptions
  present?: PresentToolOptions
  backgroundJobs?: BackgroundJobs
  backgroundRun?: BackgroundJobToolOptions['run']
  shell?: ShellToolOptions['shell']
  shellAuthorize?: ShellToolOptions['authorize']
  bashGovernance?: BashGovernance
  /** 仅传给 bash 工具的命令白名单（与 toolPolicy 白名单是两层）。 */
  bashCommandAllowlist?: readonly string[]
}

export interface RealToolCatalogOptions {
  scope?: SessionScope
  tools?: SessionToolMode
  toolPolicy?: AgentToolPolicy
  commandAllowlist?: string[]
  /** 工具关闭（chat / tools=off）时直接返回空集。 */
  mode?: 'agent' | 'chat'
  /** Round 24.4.1：隔离 PoC 的真实运行时注入；缺省时保持原有占位行为。 */
  runtime?: RealToolCatalogRuntime
}

export interface RealToolCatalogResult {
  registered: string[]
  effective: ToolDefinition[]
}

function dummyGrants(root: string) {
  return [{ root, mode: 'write' as const, source: 'project' as const, grantedAt: 0 }]
}

function buildBaseTools(scope: SessionScope, runtime: RealToolCatalogRuntime = {}): ToolDefinition[] {
  const root = runtime.root ?? '/tmp/nioma-context-eval-project'
  const grants = runtime.grants ?? dummyGrants(root)
  const collector = runtime.collector ?? new ChangeCollector(null, {})
  const emptyCall = async (): Promise<never> => {
    throw new Error('tool execute must not run during context measurement')
  }
  const hostCall = runtime.hostCall
    ? ((method: string, payload: unknown) => runtime.hostCall!(method, payload)) as never
    : emptyCall
  const general = scope === 'general'
  const pageCaller =
    runtime.pageCaller ??
    ({
      open: emptyCall,
      observe: emptyCall,
      act: emptyCall,
      extract: emptyCall,
      screenshot: emptyCall,
      find: emptyCall,
      waitFor: emptyCall,
      evaluate: emptyCall,
      close: emptyCall,
      tabs: emptyCall,
      selectTab: emptyCall,
      closeTab: emptyCall,
    } as unknown as PageCaller)
  return [
    createGrantedReadTool(grants, pi),
    createGrantedGrepTool(grants, pi),
    createGrantedFindTool(grants, pi),
    createGrantedWriteTool(grants, collector, pi, runtime.writeGuard),
    createGrantedEditTool(grants, collector, pi, runtime.writeGuard),
    createGrantedBashTool(grants, pi, runtime.bashGovernance, runtime.bashCommandAllowlist),
    createAskUserTool(pi, Type, { ask: runtime.ask ?? (async () => ({ answers: [] })) }),
    createSkillTool([], () => undefined, pi, Type),
    createWebFetchTool(pi, Type),
    createWebSearchTool(pi, Type, runtime.webSearch ?? (async () => [])),
    ...(general
      ? [
          createEnvQueryTool(pi, Type),
          createDirectoryAccessTool(pi, Type, { request: emptyCall }),
          createSystemOperationTool(pi, Type, { run: emptyCall }),
          createDependencyScanTool(pi, Type, { run: emptyCall }),
          createProjectHandoffTool(pi, Type, { run: emptyCall }),
        ]
      : []),
    ...createPageTools(pi, Type, pageCaller),
    ...createMemoryTools(pi, Type, { call: hostCall }),
    ...createTodoTools(pi, Type, { call: hostCall }),
    ...createTaskTools(pi, Type, { call: hostCall }),
    ...createDelegationTools(pi, Type, { delegate: runtime.delegate ?? (async () => []) }),
    createPlanTool(
      pi,
      Type,
      runtime.plan ?? {
        required: () => false,
        request: async () => ({ decision: 'reject', source: 'cancelled' }),
        onApproved: () => undefined,
      },
    ),
    createPresentTool(pi, Type, runtime.present ?? { onPresent: () => [] }),
    // 后台作业与持久 shell 工具由 tool-set 按会话形态条件注册。
    ...([] as ToolDefinition[]),
  ]
}

export function buildRealToolCatalog(options: RealToolCatalogOptions = {}): RealToolCatalogResult {
  const scope = options.scope ?? 'project'
  const mode = options.mode ?? 'agent'
  const tools = options.tools ?? 'auto'
  const runtime = options.runtime ?? {}
  const backgroundJobs = runtime.backgroundJobs ?? new BackgroundJobs()
  const root = runtime.root ?? '/tmp/nioma-context-eval-project'
  const result = buildSessionToolset<ToolDefinition>(
    {
      base: buildBaseTools(scope, runtime),
      background: () =>
        createBackgroundJobTools(pi, Type, {
          store: backgroundJobs,
          sessionId: 'context-eval',
          newId: () => 'job-context-eval',
          run: runtime.backgroundRun ?? (async () => undefined),
        }),
      shell: () =>
        createShellTools(pi, Type, {
          shell:
            runtime.shell ??
            (() => {
              throw new Error('tool execute must not run during context measurement')
            }),
          ...(runtime.shellAuthorize ? { authorize: runtime.shellAuthorize } : {}),
          context: { shell: 'bash', sessionId: 'context-eval', runId: 'context-eval' },
          root: () => root,
        }),
    },
    {
      mode,
      scope,
      tools,
      toolPolicy: options.toolPolicy,
      commandAllowlist: options.commandAllowlist,
    },
  )
  return {
    registered: result.registered.map((tool) => tool.name),
    effective: result.effective,
  }
}
