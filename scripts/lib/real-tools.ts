/**
 * 真实工具定义 → 模型请求侧序列化（L2/L3 测量）。
 *
 * 直接取生产运行时装配出的 ToolDefinition，再按 Pi openai-completions 的
 * `convertTools` 形状构造请求侧工具对象（name/description/parameters），不包含
 * execute 函数、本地元数据或二次 JSON 转义。L1（最终 HTTP 请求体）由真实运行时
 * mock Provider 观测脚本另行核对。
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { getJsonSchemaToolParameters } from '@earendil-works/pi-ai/api/constrained-sampling'
import type { AgentToolPolicy, SessionScope, SessionToolMode } from '@nioma/protocol'
import { buildRealToolCatalog } from '../../apps/desktop/src/main/services/real-tool-definitions'
import type { ContextToolDefinitionInput } from '../../apps/desktop/src/main/services/context-analysis'

export interface RequestToolItem {
  name: string
  /** 请求侧单个工具对象的 JSON 文本（最终序列化口径）。 */
  serializedJson: string
  /** 仅参数 schema JSON 文本（兼容旧字段名）。 */
  schemaJson: string
  descriptionCharacters: number
  parameterCount: number
  requiredFields: string[]
}

export interface RealToolSet {
  registered: string[]
  effectiveNames: string[]
  tools: RequestToolItem[]
}

function parameterSummary(parameters: unknown): { parameterCount: number; requiredFields: string[] } {
  if (!parameters || typeof parameters !== 'object') return { parameterCount: 0, requiredFields: [] }
  const record = parameters as { properties?: Record<string, unknown>; required?: unknown }
  const parameterCount = record.properties ? Object.keys(record.properties).length : 0
  const requiredFields = Array.isArray(record.required)
    ? record.required.filter((item): item is string => typeof item === 'string')
    : []
  return { parameterCount, requiredFields }
}

/** 与 Pi openai-completions convertTools 兼容的请求侧对象（openai-compatible 口径）。 */
export function requestToolFromDefinition(tool: ToolDefinition): RequestToolItem {
  const parameters = getJsonSchemaToolParameters(tool, false)
  const requestObject = {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters,
    },
  }
  const serializedJson = JSON.stringify(requestObject)
  const summary = parameterSummary(parameters)
  return {
    name: tool.name,
    serializedJson,
    schemaJson: JSON.stringify(parameters),
    descriptionCharacters: tool.description.length,
    parameterCount: summary.parameterCount,
    requiredFields: summary.requiredFields,
  }
}

export interface BuildRealToolSetOptions {
  scope?: SessionScope
  tools?: SessionToolMode
  toolPolicy?: AgentToolPolicy
  commandAllowlist?: string[]
  mode?: 'agent' | 'chat'
}

export function buildRealToolSet(options: BuildRealToolSetOptions = {}): RealToolSet {
  const catalog = buildRealToolCatalog(options)
  const tools = catalog.effective.map(requestToolFromDefinition)
  return {
    registered: catalog.registered,
    effectiveNames: catalog.effective.map((tool) => tool.name),
    tools,
  }
}

export function toAnalysisToolDefinitions(tools: RequestToolItem[]): ContextToolDefinitionInput[] {
  return tools.map((tool) => ({
    name: tool.name,
    schemaJson: tool.schemaJson,
    serializedJson: tool.serializedJson,
    descriptionCharacters: tool.descriptionCharacters,
    parameterCount: tool.parameterCount,
    requiredFields: tool.requiredFields,
  }))
}

/**
 * 合成 MCP 测试工具（只用于离线压力场景 CT6；不冒充真实 MCP 服务）。
 * 正式运行时 MCP 证据由隔离本地 MCP 测试服务单独采集并明确标注。
 */
export function syntheticMcpTools(count: number, serverCount = 3): RequestToolItem[] {
  const tools: RequestToolItem[] = []
  for (let index = 0; index < count; index += 1) {
    const server = Math.floor(index / Math.max(1, Math.ceil(count / serverCount)))
    const name = `mcp__server${server}__tool_${index}`
    const parameters = {
      type: 'object',
      properties: {
        query: { type: 'string', description: '查询关键词或过滤条件（合成 MCP 测试工具）' },
        limit: { type: 'number', description: '最多返回条数，默认 10' },
      },
      required: ['query'],
    }
    const requestObject = {
      type: 'function',
      function: {
        name,
        description: `本地 MCP 测试工具 ${index}：读取受控测试服务器的合成记录，返回结构化结果。`,
        parameters,
      },
    }
    const serializedJson = JSON.stringify(requestObject)
    tools.push({
      name,
      serializedJson,
      schemaJson: JSON.stringify(parameters),
      descriptionCharacters: requestObject.function.description.length,
      parameterCount: 2,
      requiredFields: ['query'],
    })
  }
  return tools
}
