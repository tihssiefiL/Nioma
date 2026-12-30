/**
 * Round 24.2：独立 baseline / optimized 请求组装与测量。
 *
 * 关键修正（相对 Round 24.1）：
 * - baseline 与 optimized 是两条独立装配路径：baseline 使用冻结的
 *   round24-2-baseline-prompt.ts 与冻结的旧工具描述；optimized 使用当前生产
 *   prompt-context.ts / tool-model-copy.ts。
 * - baseline 不做「优化后总量 + 被删除字符」反推；两边都从相同输入场景、
 *   相同有效工具集合、相同消息历史/项目规则/模型配置独立组装出最终请求，
 *   再分别测量请求体与工具 Schema 的字符数、UTF-8 字节数、估算 Token。
 * - Token 一律标注为本地保守估算（置信度 conservative-estimate），精确分词
 *   （exact-tokenizer）与 Provider 实际 usage（provider-actual）标记 unavailable。
 * - 稳定前缀只描述长度/连续性，不把它等同于缓存命中率。
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { getJsonSchemaToolParameters } from '@earendil-works/pi-ai/api/constrained-sampling'
import type {
  AgentContext,
  RuntimeAttachment,
  SessionMode,
  SessionScope,
  SessionToolMode,
} from '@nioma/protocol'
import { buildSystemPreambleSections, buildTurnPromptParts } from './prompt-context'
import {
  buildBaselineSystemPreambleSections,
  buildBaselineTurnPromptParts,
} from './round24-2-baseline-prompt'
import { buildRealToolCatalog, type RealToolCatalogOptions } from './real-tool-definitions'
import { computeContextUsage, preambleSourceOf, type ContextUsageBreakdown } from './context-usage'
import type { PromptAssemblyBasis } from './execution-timeline-analysis'
import type { PromptSourcePart } from './prompt-context'

/** Round 24 优化前 (0470def^) 的 5 个工具描述，冻结保存，仅 baseline 路径使用。 */
export const BASELINE_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  memory_list:
    '读取当前会话可见的长期记忆（全局、本会话及适用的项目条目）。用户问“你记得什么”“我的偏好”“之前说过的约定”时必须先调用本工具再回答，不要凭猜测作答。',
  memory_update:
    '修改一条已有记忆的文本。先用 memory_list 取得 id；用户纠正了旧结论时改写原条目，不要新增相互冲突的记忆。',
  todo_list: '读取当前项目待办清单。用户问「有什么待办」「还剩什么没做」时必须先调用，不要猜测。',
  todo_add:
    '往当前项目待办加一条。用户说“记个待办”“提醒我后面做 X”“把这几步列一下”时使用；一条待办只描述一件事，完成后同步用 todo_toggle 勾选。',
  task_plan:
    '建立当前对话步骤计划（覆盖旧计划）。3 个以上可独立验证步骤用；单步/问答不建。首步自动进行中。',
}

export interface AssemblyToolItem {
  name: string
  schemaJson: string
  serializedJson: string
  descriptionCharacters: number
  parameterCount: number
  requiredFields: string[]
}

export interface SizeMeasurement {
  /** Unicode 码点字符数。 */
  characters: number
  /** JavaScript UTF-16 code unit 数（仅作边界说明）。 */
  utf16CodeUnits: number
  utf8Bytes: number
  /** 本地保守估算：ceil(characters / 4)。 */
  estimatedTokens: number
  tokenEstimationMethod: 'chars/4 conservative local estimate'
  tokenConfidence: 'conservative-estimate'
  exactTokenizer: 'unavailable'
  providerActual: 'unavailable'
}

function measureText(text: string): SizeMeasurement {
  const characters = Array.from(text).length
  return {
    characters,
    utf16CodeUnits: text.length,
    utf8Bytes: Buffer.byteLength(text, 'utf8'),
    estimatedTokens: Math.ceil(characters / 4),
    tokenEstimationMethod: 'chars/4 conservative local estimate',
    tokenConfidence: 'conservative-estimate',
    exactTokenizer: 'unavailable',
    providerActual: 'unavailable',
  }
}

function parameterSummary(parameters: unknown): { parameterCount: number; requiredFields: string[] } {
  if (!parameters || typeof parameters !== 'object') return { parameterCount: 0, requiredFields: [] }
  const record = parameters as { properties?: Record<string, unknown>; required?: unknown }
  return {
    parameterCount: record.properties ? Object.keys(record.properties).length : 0,
    requiredFields: Array.isArray(record.required)
      ? record.required.filter((item): item is string => typeof item === 'string')
      : [],
  }
}

/** 与 Pi openai-completions convertTools 对齐的请求侧工具序列化。 */
export function serializeToolDefinition(tool: ToolDefinition): AssemblyToolItem {
  const parameters = getJsonSchemaToolParameters(tool, false)
  const requestObject = {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters,
    },
  }
  const summary = parameterSummary(parameters)
  return {
    name: tool.name,
    schemaJson: JSON.stringify(parameters),
    serializedJson: JSON.stringify(requestObject),
    descriptionCharacters: tool.description.length,
    parameterCount: summary.parameterCount,
    requiredFields: summary.requiredFields,
  }
}

/** baseline 路径：独立地只把冻结的旧描述套回工具定义副本（不改 optimized 定义）。 */
function applyBaselineToolCopy(tool: ToolDefinition): ToolDefinition {
  const old = BASELINE_TOOL_DESCRIPTIONS[tool.name]
  if (old === undefined) return { ...tool }
  return { ...tool, description: old }
}

export interface RequestAssemblyInput {
  context?: AgentContext
  mode?: SessionMode
  planApproval?: boolean
  rolePrompt?: string
  userInput: string
  history: Array<Record<string, unknown>>
  attachments?: RuntimeAttachment[]
  generatedRoot?: string
  toolOptions?: RealToolCatalogOptions
  extraTools?: AssemblyToolItem[]
  contextFiles?: Array<{ path: string; content: string }>
  agentRole?: 'main' | 'child'
  modelConfig?: Record<string, unknown>
  skillNames?: string[]
}

export interface AssembledRequestCapture {
  path: 'baseline' | 'optimized'
  request: Record<string, unknown>
  serializedRequest: string
  tools: AssemblyToolItem[]
  toolNames: string[]
  measurements: {
    request: SizeMeasurement
    toolSchema: SizeMeasurement
    system: SizeMeasurement
    messages: SizeMeasurement
    preamble: SizeMeasurement
    turnPrompt: SizeMeasurement
  }
  stablePrefix: {
    characters: number
    estimatedTokens: number
    sourceIds: string[]
    preambleCharacters: number
    preambleEstimatedTokens: number
    preambleSourceIds: string[]
  }
  usage: ContextUsageBreakdown
  basis: {
    preambleParts: PromptSourcePart[]
    turnParts: ReturnType<typeof buildTurnPromptParts>
    contextFiles: Array<{ path: string; content: string }>
  }
}

function buildToolsForPath(
  path: 'baseline' | 'optimized',
  options: RealToolCatalogOptions = {},
): AssemblyToolItem[] {
  const catalog = buildRealToolCatalog(options)
  const definitions =
    path === 'baseline'
      ? catalog.effective.map((tool) => applyBaselineToolCopy(tool))
      : catalog.effective
  return definitions.map(serializeToolDefinition)
}

function buildSystemText(
  preamble: string,
  contextFiles: Array<{ path: string; content: string }>,
): string {
  return [
    'You are a coding assistant running inside pi.',
    '<tools>\n- read: Read file\n</tools>',
    '<rules>\n- Be concise\n</rules>',
    '<docs>\nPi docs path\n</docs>',
    `<addendum>\n${preamble}\n</addendum>`,
    ...contextFiles.map(
      (file) =>
        `<project_context>\n<project_instructions path="${file.path}">\n${file.content}\n</project_instructions>\n</project_context>`,
    ),
    '<model>\nmodel-offline-estimate\n</model>',
    '<cwd>\n/proj\n</cwd>',
  ].join('\n')
}

/**
 * 独立组装一条请求路径。调用方不得用 optimized 结果反推 baseline：两条路径
 * 各自从 input 组装、各自测量。
 */
export function assembleRequestPath(
  path: 'baseline' | 'optimized',
  input: RequestAssemblyInput,
): AssembledRequestCapture {
  const mode = input.mode ?? 'agent'
  const context = input.context
  const toolItems = buildToolsForPath(path, input.toolOptions ?? {})
  const tools = input.extraTools?.length ? [...toolItems, ...input.extraTools] : toolItems
  const toolNames = tools.map((tool) => tool.name)
  const scope: SessionScope = input.toolOptions?.scope ?? 'project'
  const promptOptions = {
    scope,
    tools: input.toolOptions?.tools ?? ('auto' as SessionToolMode),
    ...(input.agentRole === 'child' ? { profile: 'child' as const } : {}),
    toolNames: new Set(toolNames),
  }
  const sections =
    path === 'baseline'
      ? buildBaselineSystemPreambleSections(
          context,
          mode,
          input.planApproval === true,
          input.rolePrompt,
          promptOptions,
        )
      : buildSystemPreambleSections(
          context,
          mode,
          input.planApproval === true,
          input.rolePrompt,
          promptOptions,
        )
  const preamble = sections.map((section) => section.text).join('\n\n')
  const turnParts =
    path === 'baseline'
      ? buildBaselineTurnPromptParts(
          context,
          input.userInput,
          mode,
          input.attachments ?? [],
          input.generatedRoot,
        )
      : buildTurnPromptParts(
          context,
          input.userInput,
          mode,
          input.attachments ?? [],
          input.generatedRoot,
        )
  const contextFiles = input.contextFiles ?? []
  const system = buildSystemText(preamble, contextFiles)
  const messages = [...input.history, { role: 'user', content: turnParts.full }]
  const request = {
    modelConfig: { model: 'mock-offline', stream: false, ...(input.modelConfig ?? {}) },
    system,
    tools: tools.map((tool) => JSON.parse(tool.serializedJson)),
    messages,
  }
  const serializedRequest = JSON.stringify(request)
  const serializedToolSchema = JSON.stringify(request.tools)
  const basis: PromptAssemblyBasis = {
    preambleParts: sections as PromptSourcePart[],
    turnParts,
    piSystemKnown: true,
    agentRole: input.agentRole ?? 'main',
    contextFiles,
    skillNames: input.skillNames ?? [],
  }
  const usage = computeContextUsage(request, basis, { requestId: 1 })
  const stableEntries = usage.entries.filter((entry) => entry.stablePrefix)
  let preambleStableCharacters = 0
  const preambleStableSourceIds: string[] = []
  for (const section of sections) {
    const meta = preambleSourceOf(section as PromptSourcePart)
    if (!meta.stablePrefix) break
    preambleStableCharacters += section.text.length
    preambleStableSourceIds.push(meta.sourceId)
  }
  const preambleMeasurement = measureText(preamble)
  const turnMeasurement = measureText(turnParts.full)
  return {
    path,
    request,
    serializedRequest,
    tools,
    toolNames,
    measurements: {
      request: measureText(serializedRequest),
      toolSchema: measureText(serializedToolSchema),
      system: measureText(system),
      messages: measureText(JSON.stringify(messages)),
      preamble: preambleMeasurement,
      turnPrompt: turnMeasurement,
    },
    stablePrefix: {
      characters: stableEntries.reduce((sum, entry) => sum + entry.characters, 0),
      estimatedTokens: stableEntries.reduce((sum, entry) => sum + entry.estimatedTokens, 0),
      sourceIds: stableEntries.map((entry) => entry.sourceId),
      preambleCharacters: preambleStableCharacters,
      preambleEstimatedTokens: Math.ceil(preambleStableCharacters / 4),
      preambleSourceIds: preambleStableSourceIds,
    },
    usage,
    basis: {
      preambleParts: sections as PromptSourcePart[],
      turnParts,
      contextFiles,
    },
  }
}

export interface ComparisonMeasurement {
  baseline: SizeMeasurement
  optimized: SizeMeasurement
  delta: { characters: number; utf8Bytes: number; estimatedTokens: number }
  saved: { characters: number; utf8Bytes: number; estimatedTokens: number }
  savedPercent: { characters: number; utf8Bytes: number; estimatedTokens: number }
}

function compareSize(baseline: SizeMeasurement, optimized: SizeMeasurement): ComparisonMeasurement {
  const delta = {
    characters: optimized.characters - baseline.characters,
    utf8Bytes: optimized.utf8Bytes - baseline.utf8Bytes,
    estimatedTokens: optimized.estimatedTokens - baseline.estimatedTokens,
  }
  const saved = {
    characters: baseline.characters - optimized.characters,
    utf8Bytes: baseline.utf8Bytes - optimized.utf8Bytes,
    estimatedTokens: baseline.estimatedTokens - optimized.estimatedTokens,
  }
  const percent = (value: number, base: number) => (base === 0 ? 0 : Number(((value / base) * 100).toFixed(2)))
  return {
    baseline,
    optimized,
    delta,
    saved,
    savedPercent: {
      characters: percent(saved.characters, baseline.characters),
      utf8Bytes: percent(saved.utf8Bytes, baseline.utf8Bytes),
      estimatedTokens: percent(saved.estimatedTokens, baseline.estimatedTokens),
    },
  }
}

export interface RequestComparison {
  baseline: AssembledRequestCapture
  optimized: AssembledRequestCapture
  comparison: {
    request: ComparisonMeasurement
    toolSchema: ComparisonMeasurement
    system: ComparisonMeasurement
    preamble: ComparisonMeasurement
    toolCount: { baseline: number; optimized: number }
    changedToolDescriptions: string[]
    stablePrefix: {
      baselineCharacters: number
      optimizedCharacters: number
      baselinePreambleStableCharacters: number
      optimizedPreambleStableCharacters: number
      preambleSavingsCharacters: number
      baselineDeltaClaim: 'not-a-cache-hit-rate'
      cacheHitRate: { measurement: 'unavailable'; note: string }
    }
  }
  methodology: {
    pathsIndependent: true
    sharedInputs: string[]
    localEstimateOnly: true
    exactTokenizer: 'unavailable'
    providerActual: 'unavailable'
    note: string
  }
}

/** 独立组装两条路径并比较；baseline 永远从自身路径产出，不引用 optimized 数值。 */
export function compareBaselineAndOptimized(input: RequestAssemblyInput): RequestComparison {
  const baseline = assembleRequestPath('baseline', input)
  const optimized = assembleRequestPath('optimized', input)
  const baselineDescriptions = new Map(
    baseline.tools.map((tool) => [
      tool.name,
      (JSON.parse(tool.serializedJson) as { function?: { description?: string } }).function?.description ?? '',
    ]),
  )
  const changedToolDescriptions = optimized.tools
    .filter((tool) => {
      const optimizedDescription = (
        JSON.parse(tool.serializedJson) as { function?: { description?: string } }
      ).function?.description
      return baselineDescriptions.has(tool.name) && baselineDescriptions.get(tool.name) !== optimizedDescription
    })
    .map((tool) => tool.name)
  return {
    baseline,
    optimized,
    comparison: {
      request: compareSize(baseline.measurements.request, optimized.measurements.request),
      toolSchema: compareSize(baseline.measurements.toolSchema, optimized.measurements.toolSchema),
      system: compareSize(baseline.measurements.system, optimized.measurements.system),
      preamble: compareSize(baseline.measurements.preamble, optimized.measurements.preamble),
      toolCount: { baseline: baseline.tools.length, optimized: optimized.tools.length },
      changedToolDescriptions,
      stablePrefix: {
        baselineCharacters: baseline.stablePrefix.characters,
        optimizedCharacters: optimized.stablePrefix.characters,
        baselinePreambleStableCharacters: baseline.stablePrefix.preambleCharacters,
        optimizedPreambleStableCharacters: optimized.stablePrefix.preambleCharacters,
        preambleSavingsCharacters:
          optimized.stablePrefix.preambleCharacters - baseline.stablePrefix.preambleCharacters,
        baselineDeltaClaim: 'not-a-cache-hit-rate',
        cacheHitRate: {
          measurement: 'unavailable',
          note: '稳定前缀长度/连续性不是缓存命中率；缓存命中必须由 Provider 实际 usage.cacheRead/cacheWrite 验证。',
        },
      },
    },
    methodology: {
      pathsIndependent: true,
      sharedInputs: [
        'scenario/context',
        'effective tool set (same names/parameters)',
        'message history',
        'project rules/context files',
        'model config',
      ],
      localEstimateOnly: true,
      exactTokenizer: 'unavailable',
      providerActual: 'unavailable',
      note: 'baseline 与 optimized 各自独立组装并测量；未通过优化后结果反推 baseline；未调用真实模型。',
    },
  }
}
