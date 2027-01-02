/**
 * Round 24.4.1：真实 Pi SDK 会话封装（createAgentSession + 本地 Mock Provider + 隔离环境）。
 *
 * 本模块只在隔离 PoC 测试/脚本中使用，不接入生产 runtime。
 */
import { mkdirSync } from 'node:fs'
import * as pi from '@earendil-works/pi-coding-agent'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { buildToolAllowlist } from '../../../../apps/desktop/src/main/services/tool-catalog'
import {
  ToolLoadingAdapter,
  classifyProviderFailure,
  computeInitialLoadout,
  type DeclarationLoadoutView,
  type InitialLoadoutResult,
  type PersistedToolLoadingMetadata,
  type RestoreDecision,
} from './d-mode-adapter'
import type { FixtureMcpServerHandle } from './mcp-fixture'
import { createFixtureMcpExtensionFactories } from './mcp-fixture'
import { createMockModelBundle, type MockModelBundle } from './mock-provider'

export interface AuthorizationState {
  current(): string[]
  set(names: readonly string[]): void
  revoke(names: readonly string[]): void
  isAuthorized(name: string): boolean
}

export function createAuthorizationState(initial: readonly string[]): AuthorizationState {
  let current = new Set(initial)
  return {
    current() {
      return [...current].sort((a, b) => a.localeCompare(b, 'en'))
    },
    set(names) {
      current = new Set(names)
    },
    revoke(names) {
      for (const name of names) current.delete(name)
    },
    isAuthorized(name) {
      if (name === 'tool_search') return true
      return current.has(name)
    },
  }
}

export interface ToolExecutionRecord {
  name: string
  args: unknown
  authorized: boolean
  blocked: boolean
  reason?: string
  timestamp: number
}

export interface LoadoutObservationRecord {
  declared: string[]
  hidden: string[]
  registeredCount: number
  callable: string[]
  round: number
}

export interface RealSdkSessionOptions {
  agentDir: string
  projectDir: string
  baseUrl: string
  modelId?: string
  secondModelId?: string
  /** 生产构建的真实工具定义（已经过权限过滤）。 */
  tools: ToolDefinition[]
  /** 初始授权工具名（默认 = tools 名称）。 */
  authorizedToolNames?: readonly string[]
  /** 前向授权读取器（动态撤销/恢复测试）。 */
  currentAuthorized?: () => readonly string[]
  mode: 'A' | 'D'
  userInput: string
  visibleContext?: string[]
  planApproval?: boolean
  toolPolicy?: unknown
  mcpServers?: readonly FixtureMcpServerHandle[]
  /** 已授权 MCP 工具名（mcp__server__tool）；会追加到白名单。 */
  authorizedMcpToolNames?: readonly string[]
  /** 以文件方式保存会话（用于恢复/重启测试）时传入会话目录。 */
  sessionDir?: string
  sessionManager?: pi.SessionManager
  /** 覆盖初始模式（恢复会话时按 metadata 决定，或显式 A/D）。 */
  overrideMode?: 'A' | 'D'
  persistMetadata?: boolean
  compactionEnabled?: boolean
  /** 在所有工具调用前再核对一次当前授权（D 动态撤销）。 */
  executionGate?: boolean
  /** 故障注入：D 会话不注册/不声明 tool_search（验证工具搜索不可用回退）。 */
  disableToolSearch?: boolean
  /** 发现调用总上限（默认 8）。 */
  maxDiscoveryCalls?: number
  maxNoProgressDiscoveries?: number
  finalReplyOnly?: () => boolean
  /** 声明工具 schema 字节预算（超过后自动 D→A 回退；默认未设置）。 */
  maxDeclarationSchemaBytes?: number
  /** 已验证能力兼容的模型 ID 列表（默认 = 主模型 + secondModelId）。 */
  verifiedModelIds?: readonly string[]
}

export interface RealSdkSessionHandle {
  session: pi.AgentSession
  sessionManager: pi.SessionManager
  modelBundle: MockModelBundle
  adapter: ToolLoadingAdapter
  authorization: AuthorizationState
  toolSearchAvailable: boolean
  initialLoadout: InitialLoadoutResult
  effectiveToolNames: string[]
  registeredToolNames: string[]
  verifiedModelIds: string[]
  toolExecutions: ToolExecutionRecord[]
  blockedToolCalls: Array<{ tool: string; reason: string; round: number }>
  loadoutObservations: LoadoutObservationRecord[]
  extensionErrors: string[]
  sessionFile: string | undefined
  persistMetadata: boolean
  prompt(text: string): Promise<void>
  setRound(round: number): void
  snapshot(): {
    activeToolNames: string[]
    adapter: ReturnType<ToolLoadingAdapter['state']>
    authorization: string[]
    declaredHistory: LoadoutObservationRecord[]
    extensionErrors: string[]
  }
  flushPendingFallback(): { applied: boolean; reason: string | null }
  cleanup(): void
}

function collectExtensionErrors(created: { extensionsResult: pi.LoadExtensionsResult }): string[] {
  const errors: string[] = []
  const result = created.extensionsResult as unknown as {
    errors?: Array<{ path?: string; error?: string }>
    extensions?: Array<{ errors?: Array<{ path?: string; error?: string }> }>
  }
  for (const error of result.errors ?? []) {
    errors.push(`${error.path ?? 'extension'}: ${error.error ?? 'unknown'}`)
  }
  for (const ext of result.extensions ?? []) {
    for (const error of ext.errors ?? []) {
      errors.push(`${error.path ?? 'extension'}: ${error.error ?? 'unknown'}`)
    }
  }
  return errors
}

export async function createRealSdkSession(options: RealSdkSessionOptions): Promise<RealSdkSessionHandle> {
  const modelId = options.modelId ?? 'r2441-mock-model'
  const providerId = 'nioma-r2441-mock'
  mkdirSync(options.agentDir, { recursive: true })
  mkdirSync(options.projectDir, { recursive: true })
  const modelBundle = await createMockModelBundle({
    baseUrl: options.baseUrl,
    modelId,
    providerId,
    agentDir: options.agentDir,
    ...(options.secondModelId ? { secondModelId: options.secondModelId } : {}),
  })

  const effectiveToolNames = options.tools.map((tool) => tool.name)
  const verifiedModelIds = [
    ...(options.verifiedModelIds ?? [
      modelId,
      ...(options.secondModelId ? [options.secondModelId] : []),
    ]),
  ]
  const initialAuthorized = [
    ...(options.authorizedToolNames ?? [...effectiveToolNames, ...(options.authorizedMcpToolNames ?? [])]),
  ]
  const authorization = createAuthorizationState(initialAuthorized)
  const toolExecutions: ToolExecutionRecord[] = []
  const blockedToolCalls: Array<{ tool: string; reason: string; round: number }> = []
  const loadoutObservations: LoadoutObservationRecord[] = []
  let round = 0

  // 预先计算初始 D 声明（纯函数），用于决定哪些自定义工具设为 deferred 暴露。
  const initialMode = options.overrideMode ?? options.mode
  const toolSearchRequested = initialMode === 'D' && options.disableToolSearch !== true
  const initialPlanning = computeInitialLoadout({
    mode: initialMode,
    authorizedToolNames: initialAuthorized.filter((name) => effectiveToolNames.includes(name)),
    toolSearchAvailable: initialMode === 'D',
    userInput: options.userInput,
    ...(options.visibleContext ? { visibleContext: options.visibleContext } : {}),
    planApproval: options.planApproval,
  })
  // D 会话把未进入初始声明的已注册工具统一标记为 deferred：它们可被 tool_search
  // 发现/激活；授权仍由适配器与执行门单独约束（便于验证无权限 deferred 工具的安全边界）。
  const initialDeclaredSet = new Set(initialPlanning.declared)
  const deferredCandidates = new Set(
    initialMode === 'D'
      ? effectiveToolNames.filter(
          (name) => !initialDeclaredSet.has(name) && !name.startsWith('mcp__'),
        )
      : [],
  )

  // 工具定义包装：授权执行门 + D 的 deferred 暴露 + prepareLoadout 诊断/隐藏未授权声明。
  const sentinelName =
    initialPlanning.declared.find((name) => name === 'read') ??
    initialPlanning.declared[0] ??
    effectiveToolNames[0]

  const isToolSearchDeclarable = (): boolean => {
    if (!toolSearchRequested) return false
    const adapter = adapterRef.current
    if (!adapter) return initialMode === 'D'
    return adapter.isToolSearchUsable() && adapter.isAuthorized('tool_search')
  }
  const isToolAuthorized = (name: string): boolean => {
    if (name === 'tool_search') return isToolSearchDeclarable()
    return authorization.isAuthorized(name)
  }

  const wrappedToolResult: ToolDefinition[] = options.tools.map((tool) => {
    const original = tool
    const wrapped: ToolDefinition = {
      ...original,
      ...(initialMode === 'D' && deferredCandidates.has(original.name)
        ? { exposure: 'deferred' as const }
        : {}),
      async execute(toolCallId, args, signal, onUpdate, ctx) {
        const allowed = isToolAuthorized(original.name)
        const adapter = adapterRef.current
        const declared = !adapter || adapter.isDeclared(original.name)
        toolExecutions.push({
          name: original.name,
          args,
          authorized: allowed,
          blocked: !allowed || !declared,
          ...(allowed && !declared ? { reason: 'not_declared' } : allowed ? {} : { reason: 'not_authorized' }),
          timestamp: Date.now(),
        })
        if (!allowed) {
          if (options.executionGate !== false) {
            throw new Error(`TOOL_NOT_AUTHORIZED: ${original.name}`)
          }
        } else if (!declared) {
          adapter?.recordPendingFailure('undeclared_tool_request', original.name)
          if (options.executionGate !== false) {
            throw new Error(`TOOL_NOT_DECLARED: ${original.name}`)
          }
        }
        return original.execute(toolCallId, args, signal, onUpdate, ctx)
      },
    }
    if (original.name === sentinelName && initialMode === 'D') {
      wrapped.prepareLoadout = (loadout) => {
        const declaredNames = loadout.declared.map((item) => item.name)
        const callableNames = loadout.callable.map((item) => item.name)
        const adapter = adapterRef.current
        const fallbackA = adapter?.policy === 'A' || adapter?.fallbackActive === true
        const toolSearchAllowed = adapter ? adapter.isToolSearchUsable() : toolSearchRequested
        const hidden = declaredNames.filter(
          (name) =>
            !isToolAuthorized(name) ||
            (name === 'tool_search' && (!toolSearchAllowed || fallbackA)),
        )
        loadoutObservations.push({
          declared: declaredNames,
          hidden,
          registeredCount: loadout.registered.length,
          callable: callableNames,
          round,
        })
        return hidden.length > 0 ? { hiddenDeclarations: hidden } : undefined
      }
    }
    return wrapped
  })

  const customNames = wrappedToolResult.map((tool) => tool.name)
  const mcpNames = options.authorizedMcpToolNames ?? []
  let allowlist = buildToolAllowlist(customNames, [...mcpNames])
  if (toolSearchRequested) {
    if (allowlist.includes('tool_search')) {
      throw new Error('自定义工具不得注册 tool_search 名称')
    }
    allowlist = [...allowlist, 'tool_search']
  }
  if (!toolSearchRequested) {
    allowlist = allowlist.filter((name) => name !== 'tool_search')
  }

  const preexistingMetadata = options.sessionManager
    ? readToolLoadingMetadata(options.sessionManager)
    : null

  const settingsManager = pi.SettingsManager.inMemory({
    compaction: options.compactionEnabled
      ? { enabled: true, reserveTokens: 512, keepRecentTokens: 60 }
      : { enabled: false },
    retry: { enabled: false, maxRetries: 0 },
  })

  const adapterRef: { current: ToolLoadingAdapter | null } = { current: null }
  // 搜索结果本身可能触发回退。按调用时刻的授权审计，不用回退后的声明追溯。
  // 两个审计点分别消费一次，重复 ID 不会给新调用授予权限。
  const acceptedResults = new Map<string, number>()
  const acceptedHistory = new Map<string, number>()
  function consumeSearch(map: Map<string, number>, id: unknown) {
    if (typeof id !== 'string' || !id) return false
    const count = map.get(id) ?? 0
    if (!count) return false
    map.set(id, count - 1)
    return true
  }
  const extensionFactories: pi.ExtensionFactory[] = []
  if (options.mcpServers && options.mcpServers.length > 0) {
    extensionFactories.push(
      ...createFixtureMcpExtensionFactories(options.mcpServers, {
        toolSearch: toolSearchRequested,
      }),
    )
  } else if (toolSearchRequested) {
    extensionFactories.push(pi.createToolSearchExtension())
  }
  let activeSession: pi.AgentSession | null = null
  const measureActiveSchemaBytes = (): number => {
    const adapter = adapterRef.current
    if (!adapter || !activeSession) return 0
    const active = new Set(activeSession.getActiveToolNames())
    const tools = activeSession.getAllTools().filter((tool) => active.has(tool.name))
    return Buffer.byteLength(
      JSON.stringify(
        tools.map((tool) => ({
          name: tool.name,
          description: (tool as { description?: string }).description ?? '',
          parameters: (tool as { parameters?: unknown }).parameters ?? null,
        })),
      ),
      'utf8',
    )
  }
  // tool_search 观测：在真实工具结果事件上同步适配器（无进展计数、回退与声明诊断）。
  if (toolSearchRequested) {
    extensionFactories.push((extensionPi) => {
      extensionPi.on('tool_result', (event) => {
        if (event.toolName !== 'tool_search') return
        const adapter = adapterRef.current
        if (!adapter) return
        const details = (event as { details?: { loaded?: unknown } }).details
        const loaded = Array.isArray(details?.loaded)
          ? details!.loaded.filter((item): item is string => typeof item === 'string')
          : []
        const input = (event as { input?: { query?: unknown } }).input
        const outcome = adapter.observeToolSearch({
          round,
          query: String(input?.query ?? ''),
          loaded,
          noProgress: loaded.length === 0,
        })
        if (!outcome.fellBack) {
          adapter.recordExternalDeclarationChange(round)
          if (options.maxDeclarationSchemaBytes !== undefined) {
            const bytes = measureActiveSchemaBytes()
            adapter.enforceDeclarationBudget(bytes, options.maxDeclarationSchemaBytes)
          }
        }
      })
    })
  }
  // 未授权工具调用结果审计：即使 SDK 在 active 收窄后以 Tool not found 拒绝，也保留越权尝试诊断。
  extensionFactories.push((extensionPi) => {
    extensionPi.on('tool_result', (event) => {
      if (event.toolName === 'tool_search' && consumeSearch(acceptedResults, event.toolCallId)) return
      if (isToolAuthorized(event.toolName)) return
      if (
        blockedToolCalls.some(
          (item) => item.tool === event.toolName && item.reason === 'TOOL_NOT_AUTHORIZED',
        )
      ) {
        return
      }
      blockedToolCalls.push({ tool: event.toolName, reason: 'TOOL_NOT_AUTHORIZED', round })
    })
  })
  // 授权执行门：tool_call 钩子对自定义工具与 MCP 工具都生效（实验中额外的动态撤销防护）。
  if (options.executionGate !== false) {
    extensionFactories.push((extensionPi) => {
      extensionPi.on('tool_call', (event) => {
        if (options.finalReplyOnly?.()) {
          blockedToolCalls.push({ tool: event.toolName, reason: 'FINAL_REPLY_ONLY', round })
          return { block: true, reason: '本轮仅允许最终回复' }
        }
        const adapter = adapterRef.current
        if (adapter?.blocked) {
          blockedToolCalls.push({ tool: event.toolName, reason: 'TOOL_LOADOUT_BLOCKED', round })
          return { block: true, reason: `工具加载状态不一致：${adapter.blocked}` }
        }
        if (!isToolAuthorized(event.toolName)) {
          blockedToolCalls.push({
            tool: event.toolName,
            reason: 'TOOL_NOT_AUTHORIZED',
            round,
          })
          return { block: true, reason: `工具 ${event.toolName} 当前不在已授权集合中` }
        }
        if (event.toolName === 'tool_search' && event.toolCallId) {
          for (const map of [acceptedResults, acceptedHistory]) {
            map.set(event.toolCallId, (map.get(event.toolCallId) ?? 0) + 1)
          }
        }
        if (
          adapter &&
          adapter.policy === 'D' &&
          !adapter.isDeclared(event.toolName) &&
          event.toolName !== 'tool_search'
        ) {
          adapter.recordPendingFailure('undeclared_tool_request', event.toolName)
        }
        return undefined
      })
    })
  }

  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: options.projectDir,
    agentDir: options.agentDir,
    settingsManager,
    appendSystemPrompt: [
      'Round 24.4.1 isolated Pi SDK PoC. 仅用于本地 Mock Provider 验证，不连接真实模型。',
    ],
    noContextFiles: true,
    noSkills: true,
    ...(extensionFactories.length > 0 ? { extensionFactories } : {}),
  })
  await resourceLoader.reload()

  let sessionManager = options.sessionManager
  if (!sessionManager) {
    sessionManager = options.sessionDir
      ? pi.SessionManager.create(options.projectDir, options.sessionDir)
      : pi.SessionManager.inMemory(options.projectDir)
  }

  const created = await pi.createAgentSession({
    model: modelBundle.model,
    modelRuntime: modelBundle.modelRuntime,
    sessionManager,
    settingsManager,
    resourceLoader,
    cwd: options.projectDir,
    tools: allowlist,
    customTools: wrappedToolResult,
  })
  const session = created.session
  activeSession = session
  const extensionErrors = collectExtensionErrors(created)
  let initialConnectFailed = false
  if (extensionFactories.length > 0) {
    // 与生产 runtime 一致：host 绑定扩展并触发 session_start（MCP 连接/注册在此发生）。
    await session.bindExtensions({
      mode: 'print',
      onError: (failure) => {
        extensionErrors.push(`${failure.extensionPath}: ${failure.event}: ${failure.error}`)
        if (/mcp|connect|transport|offline/i.test(`${failure.event} ${failure.error}`)) {
          initialConnectFailed = true
        }
      },
    })
    if (options.mcpServers && options.mcpServers.length > 0) {
      const expected = [...(options.authorizedMcpToolNames ?? [])]
      if (expected.length > 0) {
        const deadline = Date.now() + 3000
        while (Date.now() < deadline) {
          const have = new Set(session.getAllTools().map((tool) => tool.name))
          if (expected.every((name) => have.has(name))) break
          await new Promise((resolve) => setTimeout(resolve, 20))
        }
      }
    }
  }

  // 适配器：A/D 初始声明、动态激活、回退、授权同步。
  const adapter = new ToolLoadingAdapter({
    currentAuthorized: () =>
      options.currentAuthorized ? options.currentAuthorized() : authorization.current(),
    registeredTools: () => session.getAllTools().map((tool) => tool.name),
    planApproval: options.planApproval === true,
    initialMode,
    ...(options.maxNoProgressDiscoveries ? { maxNoProgressDiscoveries: options.maxNoProgressDiscoveries } : {}),
    ...(options.maxDiscoveryCalls ? { maxDiscoveryCalls: options.maxDiscoveryCalls } : {}),
  })
  adapter.attachSession(session)
  adapterRef.current = adapter

  // 初始 loadout：显式覆盖 SDK 由 allowlist 自动激活的全集（D 收窄为初始组）。
  const initialLoadout = adapter.initialize({
    userInput: options.userInput,
    ...(options.visibleContext ? { visibleContext: options.visibleContext } : {}),
    toolSearchAvailable: toolSearchRequested,
  })
  // 故障登记（不立即切换，由下一轮 prompt 前统一 flush；已手动回退则不重复）。
  if (initialMode === 'D' && !toolSearchRequested) {
    adapter.recordPendingFailure('tool_search_unavailable')
  }
  const mcpConnectFailed =
    options.mcpServers?.some(
      (server) => server.connectFailureCount > 0 && !server.everConnected,
    ) === true
  if (options.mcpServers && options.mcpServers.length > 0 && (initialConnectFailed || mcpConnectFailed || extensionErrors.length > 0)) {
    adapter.recordPendingFailure('mcp_service_error', 'initial_mcp_connect_failed')
  }

  const persistCurrentMetadata = (): void => {
    if (!options.persistMetadata) return
    const state = adapter.state()
    const authorized = new Set(authorization.current())
    const registered = new Set(session.getAllTools().map((tool) => tool.name))
    const initialDeclaredSet = new Set(
      state.declarationHistory.find((item) => item.source === 'initial')?.declared ??
        initialLoadout.declared,
    )
    const activeDiscovered = session
      .getActiveToolNames()
      .filter(
        (name) =>
          name !== 'tool_search' &&
          !initialDeclaredSet.has(name) &&
          authorized.has(name) &&
          registered.has(name),
      )
    const discovered = [
      ...new Set(
        [...state.activatedByDiscovery, ...activeDiscovered].filter(
          (name) => authorized.has(name) && registered.has(name),
        ),
      ),
    ]
    persistToolLoadingMetadata(sessionManager, {
      version: 1,
      policy: adapter.policy,
      fallbackActive: adapter.fallbackActive,
      fallbackReasons: [...state.fallbackReasons],
      discoveredToolNames: discovered,
      categoryAtCreation: initialLoadout.prediction.primary,
      confidenceAtCreation: initialLoadout.confidence,
    })
  }
  // 会话打开时若已存在旧元数据，绝不先写入新的默认元数据覆盖回退历史。
  if (preexistingMetadata === null) persistCurrentMetadata()
  let lastModelId: string | undefined = session.model?.id

  return {
    session,
    sessionManager,
    modelBundle,
    adapter,
    authorization,
    toolSearchAvailable: toolSearchRequested,
    initialLoadout,
    effectiveToolNames,
    registeredToolNames: session.getAllTools().map((tool) => tool.name),
    verifiedModelIds,
    toolExecutions,
    blockedToolCalls,
    loadoutObservations,
    extensionErrors,
    get sessionFile() {
      return sessionManager.getSessionFile()
    },
    persistMetadata: options.persistMetadata === true,
    async prompt(text: string) {
      round += 1
      acceptedHistory.clear()
      acceptedResults.clear()
      adapter.setRound(round)
      // 1) 授权/注册表刷新后先收窄 active（含 MCP 重连/扩展刷新）；授权未变时保留有意收窄。
      try {
        adapter.reconcileBeforeRequest()
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/SDK_NARROWING_FAILED/.test(message)) {
          throw new Error(`TOOL_LOADOUT_BLOCKED: ${adapter.blocked ?? message}`)
        }
        throw error
      }
      if (adapter.blocked) {
        throw new Error(`TOOL_LOADOUT_BLOCKED: ${adapter.blocked}`)
      }
      // 2) 模型切换能力校验：切到未验证模型时立即单向往回 A。
      const modelIdNow = session.model?.id
      if (
        adapter.policy === 'D' &&
        modelIdNow &&
        lastModelId &&
        modelIdNow !== lastModelId &&
        !verifiedModelIds.includes(modelIdNow)
      ) {
        adapter.fallbackToFull('model_switch_incompatible')
      }
      lastModelId = modelIdNow
      // 3) 应用上一轮登记的故障（仅一次），保证本轮 Provider 声明正确。
      adapter.flushPendingFailures()
      if (
        options.mcpServers?.some(
          (server) => server.connectFailureCount > 0 && !server.everConnected,
        ) &&
        adapter.policy === 'D' &&
        !adapter.fallbackActive
      ) {
        adapter.recordPendingFailure('mcp_service_error', 'mcp_connect_failed')
      }
      if (adapter.blocked) {
        throw new Error(`TOOL_LOADOUT_BLOCKED: ${adapter.blocked}`)
      }
      const beforeMessages = session.messages.length
      try {
        await session.prompt(text)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (/TOOL_LOADOUT_BLOCKED|SDK_NARROWING_FAILED/.test(message)) throw error
        const statusMatch = /\b(400|401|402|403|422|429)\b/.exec(message)
        const classified = classifyProviderFailure({
          status: statusMatch ? Number(statusMatch[1]) : null,
          message,
        })
        if (classified.fallbackWorthy) {
          adapter.recordPendingFailure(
            classified.failure as
              | 'provider_rejected_declaration_change'
              | 'undeclared_tool_request',
            message.slice(0, 200),
          )
        } else {
          adapter.recordNonFallbackFailure(
            classified.failure as
              | 'network_timeout'
              | 'rate_limited_429'
              | 'insufficient_balance'
              | 'auth_failed'
              | 'unknown_provider_error',
            message.slice(0, 200),
          )
        }
        throw error
      }
      // 4) 检查本轮新增消息中是否带 Provider 错误（Pi SDK 将 4xx 转为 error 消息）。
      const newMessages = session.messages.slice(beforeMessages) as unknown as Array<
        Record<string, unknown>
      >
      // 4a) 审计模型实际请求的工具调用：未授权尝试登记阻断诊断；D 下未声明调用登记待回退。
      for (const message of newMessages) {
        if (message.role !== 'assistant') continue
        const content = Array.isArray(message.content) ? message.content : []
        for (const block of content) {
          if (!block || typeof block !== 'object') continue
          const record = block as { type?: unknown; name?: unknown; id?: unknown }
          if (record.type !== 'toolCall' && record.type !== 'tool_call') continue
          const toolName = typeof record.name === 'string' ? record.name : ''
          if (!toolName) continue
          if (toolName === 'tool_search' && consumeSearch(acceptedHistory, record.id)) continue
          if (!isToolAuthorized(toolName)) {
            if (
              !blockedToolCalls.some(
                (item) => item.tool === toolName && item.reason === 'TOOL_NOT_AUTHORIZED',
              )
            ) {
              blockedToolCalls.push({ tool: toolName, reason: 'TOOL_NOT_AUTHORIZED', round })
            }
          } else if (
            adapter.policy === 'D' &&
            !adapter.isDeclared(toolName) &&
            toolName !== 'tool_search'
          ) {
            adapter.recordPendingFailure('undeclared_tool_request', toolName)
          }
        }
      }
      for (const message of newMessages) {
        if (message.role !== 'assistant') continue
        const stopReason = String(message.stopReason ?? '')
        const errorMessage =
          typeof message.errorMessage === 'string'
            ? message.errorMessage
            : typeof message.error === 'string'
              ? message.error
              : ''
        if (stopReason !== 'error' && !errorMessage) continue
        const statusMatch = /\b(400|401|402|403|422|429)\b/.exec(errorMessage)
        const classified = classifyProviderFailure({
          status: statusMatch ? Number(statusMatch[1]) : null,
          message: errorMessage,
        })
        if (classified.fallbackWorthy) {
          adapter.recordPendingFailure('provider_rejected_declaration_change', errorMessage.slice(0, 200))
        } else {
          adapter.recordNonFallbackFailure(
            classified.failure as
              | 'network_timeout'
              | 'rate_limited_429'
              | 'insufficient_balance'
              | 'auth_failed'
              | 'unknown_provider_error',
            errorMessage.slice(0, 200),
          )
        }
      }
      if (
        options.mcpServers?.some(
          (server) => server.connectFailureCount > 0 && !server.everConnected,
        ) &&
        adapter.policy === 'D' &&
        !adapter.fallbackActive
      ) {
        adapter.recordPendingFailure('mcp_service_error', 'mcp_connect_failed')
      }
      persistCurrentMetadata()
    },
    flushPendingFallback() {
      return adapter.flushPendingFailures(true)
    },
    setRound(next: number) {
      round = next
      adapter.setRound(next)
    },
    snapshot() {
      return {
        activeToolNames: session.getActiveToolNames(),
        adapter: adapter.state(),
        authorization: authorization.current(),
        declaredHistory: loadoutObservations.map((item) => ({ ...item })),
        extensionErrors: [...extensionErrors],
      }
    },
    cleanup() {
      try {
        session.dispose?.()
      } catch {
        /* ignore */
      }
    },
  }
}

export function persistToolLoadingMetadata(
  sessionManager: pi.SessionManager,
  metadata: PersistedToolLoadingMetadata,
): string {
  return sessionManager.appendCustomEntry('nioma.toolLoading', metadata)
}

export function readToolLoadingMetadata(
  sessionManager: pi.SessionManager,
): PersistedToolLoadingMetadata | null {
  const entries = sessionManager.getBranch()
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]
    if (entry && entry.type === 'custom' && entry.customType === 'nioma.toolLoading') {
      const data = (entry as { data?: unknown }).data
      if (data && typeof data === 'object') return data as PersistedToolLoadingMetadata
    }
  }
  return null
}

/**
 * 恢复会话后统一应用恢复状态：策略、回退历史、已发现集合与 SDK active 一步同步。
 * 任一步失败都会回滚，不留下 SDK active 与适配器策略不一致的半完成状态。
 */
export function applyRestoredLoadout(options: {
  session: pi.AgentSession
  decision: RestoreDecision & { policy: 'A' | 'D'; declared: string[] }
  adapter: ToolLoadingAdapter
  metadata?: PersistedToolLoadingMetadata | null
  toolSearchAvailable?: boolean
}): RestoreDecision {
  const result = options.adapter.applyRestoredState({
    decision: options.decision,
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    ...(options.toolSearchAvailable !== undefined
      ? { toolSearchAvailable: options.toolSearchAvailable }
      : {}),
  })
  // 直接核对 SDK active 与适配器当前声明一致（防止 SDK 侧保留旧集合）。
  const active = options.session.getActiveToolNames()
  const declared = new Set(result.declared)
  const stray = active.filter(
    (name) => !declared.has(name) || !options.adapter.isAllowedDeclaration(name),
  )
  if (stray.length > 0) {
    const narrowed = active.filter(
      (name) => declared.has(name) && options.adapter.isAllowedDeclaration(name),
    )
    options.session.setActiveToolsByName(narrowed)
  }
  return result
}

/** 供诊断使用：从 loadout hook 记录中构造视图。 */
export function makeLoadoutView(observation: LoadoutObservationRecord): DeclarationLoadoutView {
  return {
    declared: observation.declared.map((name) => ({ name })),
    hidden: [...observation.hidden],
  }
}
