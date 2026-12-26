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
import { createPlanTool } from './plan-tools'
import { createPresentTool } from './present-tools'
import { createBackgroundJobTools } from './background-job-tools'
import { createShellTools } from './persistent-shell-tools'
import { BackgroundJobs } from './background-jobs'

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

export interface RealToolCatalogOptions {
  scope?: SessionScope
  tools?: SessionToolMode
  toolPolicy?: AgentToolPolicy
  commandAllowlist?: string[]
  /** 工具关闭（chat / tools=off）时直接返回空集。 */
  mode?: 'agent' | 'chat'
}

export interface RealToolCatalogResult {
  registered: string[]
  effective: ToolDefinition[]
}

function dummyGrants(root: string) {
  return [{ root, mode: 'write' as const, source: 'project' as const, grantedAt: 0 }]
}

function buildBaseTools(scope: SessionScope): ToolDefinition[] {
  const root = '/tmp/nioma-context-eval-project'
  const grants = dummyGrants(root)
  const readGrants = dummyGrants(root).map((grant) => ({ ...grant, mode: 'read' as const }))
  const collector = new ChangeCollector(null, {})
  const emptyCall = async (): Promise<never> => {
    throw new Error('tool execute must not run during context measurement')
  }
  const general = scope === 'general'
  return [
    createGrantedReadTool(grants, pi),
    createGrantedGrepTool(grants, pi),
    createGrantedFindTool(grants, pi),
    createGrantedWriteTool(grants, collector, pi),
    createGrantedEditTool(grants, collector, pi),
    createGrantedBashTool(grants, pi),
    createAskUserTool(pi, Type, { ask: async () => ({ answers: [] }) }),
    createSkillTool([], () => undefined, pi, Type),
    createWebFetchTool(pi, Type),
    createWebSearchTool(pi, Type, async () => []),
    ...(general
      ? [
          createEnvQueryTool(pi, Type),
          createDirectoryAccessTool(pi, Type, { request: emptyCall }),
          createSystemOperationTool(pi, Type, { run: emptyCall }),
          createDependencyScanTool(pi, Type, { run: emptyCall }),
          createProjectHandoffTool(pi, Type, { run: emptyCall }),
        ]
      : []),
    ...createPageTools(pi, Type, {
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
    } as unknown as PageCaller),
    ...createMemoryTools(pi, Type, { call: emptyCall }),
    ...createTodoTools(pi, Type, { call: emptyCall }),
    ...createTaskTools(pi, Type, { call: emptyCall }),
    ...createDelegationTools(pi, Type, { delegate: async () => [] }),
    createPlanTool(pi, Type, {
      required: () => false,
      request: async () => ({ decision: 'reject', source: 'cancelled' }),
      onApproved: () => undefined,
    }),
    createPresentTool(pi, Type, { onPresent: () => [] }),
    // 后台作业与持久 shell 工具由 tool-set 按会话形态条件注册。
    ...([] as ToolDefinition[]),
  ]
}

export function buildRealToolCatalog(options: RealToolCatalogOptions = {}): RealToolCatalogResult {
  const scope = options.scope ?? 'project'
  const mode = options.mode ?? 'agent'
  const tools = options.tools ?? 'auto'
  const backgroundJobs = new BackgroundJobs()
  const result = buildSessionToolset<ToolDefinition>(
    {
      base: buildBaseTools(scope),
      background: () =>
        createBackgroundJobTools(pi, Type, {
          store: backgroundJobs,
          sessionId: 'context-eval',
          newId: () => 'job-context-eval',
          run: async () => undefined,
        }),
      shell: () =>
        createShellTools(pi, Type, {
          shell: () => {
            throw new Error('tool execute must not run during context measurement')
          },
          context: { shell: 'bash', sessionId: 'context-eval', runId: 'context-eval' },
          root: () => '/tmp/nioma-context-eval-project',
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
