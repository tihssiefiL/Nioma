/**
 * 真实运行时上下文观测（第七轮 P1）。
 *
 * 链路：隔离 home + 临时项目 → 真实 Electron 应用 → 真实 Agent Runtime →
 * 真实 Pi SDK + 真实工具注册 → 本地 openai-compatible mock Provider 收到最终请求。
 *
 * 安全边界：
 * - 只使用合成项目/合成消息/合成记忆与技能，不读用户真实项目或会话；
 * - 只保存请求体大小、角色分布、工具名称与 schema 大小、标记出现次数；
 * - 不保存完整请求正文、不保存凭据、不关闭 TLS、不访问真实模型渠道；
 * - 不记录真实模型 usage；该口径由本地 mock（无 usage）标记 not-observed。
 *
 * 用法：bun run scripts/eval-context-runtime.ts [--out <dir>] [--only CT1,CT2]
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import type { Page } from 'playwright'
import type { EvalFixtureSpec } from './lib/agent-eval/types'
import { applyMockChannel, prepareEvalHarness, readChannels } from './lib/agent-eval/fixtures'
import { createMockModel, type MockModelServer } from './lib/agent-eval/mock-model'
import { computeBuildDigest, readGitSnapshot } from './lib/agent-eval/version-info'
import { parseOutDir } from './lib/cli-out'
import { buildRealToolSet } from './lib/real-tools'
import { readonlyChildToolPolicy } from '../apps/desktop/src/main/services/child-session-policy'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round8'
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC'
const MCP_SERVER_PATH = resolve('scripts/fixtures/mcp-eval-server.ts')
const HISTORY_WAIT_MS = 45_000

interface MarkerCounts {
  system: number
  user: number
  tool: number
  assistant: number
  tools: number
  total: number
}

interface RequestSummary {
  index: number
  requestBodyCharacters: number
  requestBodyBytes: number
  systemMessages: number
  systemCharacters: number
  developerMessages: number
  userMessages: number
  assistantMessages: number
  toolResultMessages: number
  userContentCharacters: number
  assistantContentCharacters: number
  toolResultContentCharacters: number
  assistantToolCallArgumentsCharacters: number
  imageParts: number
  contentParts: number
  duplicateToolResultEntries: number
  duplicateToolResultCharacters: number
  shadowDedupSavingTokens: number
  spillAwareDuplicateToolResultEntries: number
  spillAwareDuplicateToolResultCharacters: number
  spillAwareShadowDedupSavingTokens: number
  toolsCount: number
  toolsFieldPresent: boolean
  toolsCharacters: number
  toolsBytes: number
  toolsEstimatedTokens: number
  messagesCharacters: number
  requestProtocolOverheadCharacters: number
  semanticCharacters: number
  semanticEstimatedTokens: number
  markers: Record<string, MarkerCounts>
  tagCounts: { system: Record<string, number>; user: Record<string, number> }
  systemSegments: { piBaseCharacters: number; niomaPreambleCharacters: number; totalSystemMessages: number }
  duplicateToolNames: number
  roles: Record<string, number>
}

interface ToolSchemaEntry {
  name: string
  toolType: string
  descriptionCharacters: number
  parameterCount: number
  requiredFields: string[]
  schemaBytes: number
  serializedCharacters: number
  serializedBytes: number
  estimatedTokens: number
  scene: string
  safetyRelevant: boolean
}

interface RuntimeScenarioResult {
  id: string
  title: string
  status: 'completed' | 'failed'
  error?: string
  config: {
    mode: 'chat' | 'agent'
    scope: 'project' | 'general'
    toolsEnabled: boolean
    fixtureSummary: string
    mcp: string
    userInput: string
  }
  mockModel: { provider: string; model: string; baseUrlHost: string }
  measurementLevel: string
  sampleRequests: number
  toolDefinitionsObserved: ToolSchemaEntry[]
  toolCount: number
  sessionPrompts?: Record<string, number>
  notes: string[]
  contextWindow: number
  notObserved: string[]
}

interface ScenarioDef {
  id: string
  title: string
  mode: 'chat' | 'agent'
  scope: 'project' | 'general'
  fixture: EvalFixtureSpec
  userInput: string
  markers: Record<string, string>
  mcp?: boolean
  /** 禁用内置插件（最小基线用；默认安装不设置）。 */
  disableDefaultPlugins?: boolean
  /** 返回 mock 步骤脚本（按请求序号）。 */
  script: (index: number) => { type: 'text'; text: string } | { type: 'tool_calls'; calls: Array<{ name: string; arguments: Record<string, unknown> }> }
  /** 驱动每轮发送；默认单轮用户输入。 */
  turns?: number
  attachments?: boolean
  references?: string[]
  notes?: string[]
}

const MEMORY_GLOBAL = '全局记忆：用户偏好中文回复与简洁汇报（合成样本，CT1b/CT2b 标记 GLOBAL_MEM_CT_R7）。'
const MEMORY_PROJECT = '项目记忆：本仓库测试用 Bun，不要用 npm（合成样本，PROJECT_MEM_CT_R7）。'
const NIOMA_MARKER = 'NIOMA_CT3_MARKER：项目约定用 Bun 跑测试，不要用 npm。'
const AGENTS_MARKER = 'AGENTS_CT3_MARKER：目录与验证约定遵循 AGENTS.md。'
const SKILL_MARKERS = ['automation-design', 'style-check', 'software-management', 'page-audit', 'server-distro-commands'] as const
const BUILTIN_PLUGIN_IDS = [
  'com.nioma.browser-assistant',
  'com.nioma.code-review',
  'com.nioma.database',
  'com.nioma.doc-assistant',
  'com.nioma.github',
  'com.nioma.plugin-creator',
  'com.nioma.scheduler',
  'com.nioma.spreadsheet-assistant',
  'com.nioma.web-research',
  'com.nioma.weekly-report',
] as const
const FILE_REF_MARKER = 'SPEC_CT12_MARKER：引用文件的合成内容应只出现一次。'
const ATTACH_MARKER = 'ATTACH_CT12_MARKER：本轮附件文本合成内容。'
const LARGE_FILE_MARKER = 'LARGE_CT9_MARKER：重复读取的大文件内容。'

function memoryItems(count: number, projectScoped: boolean): Array<Record<string, unknown>> {
  return Array.from({ length: count }, (_, index) => ({
    id: `mem-${projectScoped ? 'p' : 'g'}-${index}`,
    text:
      index === 0
        ? projectScoped
          ? MEMORY_PROJECT
          : MEMORY_GLOBAL
        : `记忆条目 ${index}：用户与项目的稳定偏好（合成样本，供上下文测量使用）。`,
    source: 'user',
    confidence: 1,
    ...(projectScoped ? { projectId: 'eval-project' } : {}),
    createdAt: 0,
    updatedAt: 0,
    version: 1,
  }))
}

function fixtureProject(files: Record<string, string> = {}): EvalFixtureSpec {
  return {
    projectId: 'eval-project',
    projectFiles: {
      'README.md': '# 合成测试项目\n\n本项目仅用于上下文测量。\n',
      ...files,
    },
  }
}

const SCENARIOS: ScenarioDef[] = [
  {
    id: 'CT1',
    title: '全新普通 Chat（最小基线：无记忆/无技能/无 MCP，禁用内置插件），输入“你好”',
    mode: 'chat',
    scope: 'general',
    fixture: fixtureProject(),
    userInput: '你好',
    markers: {},
    disableDefaultPlugins: true,
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['最小基线：无记忆、无额外技能、无 MCP、内置插件关闭'],
  },
  {
    id: 'CT1b',
    title: '全新普通 Chat（默认安装配置：内置插件默认启用、无用户记忆），输入“你好”',
    mode: 'chat',
    scope: 'general',
    fixture: fixtureProject(),
    userInput: '你好',
    markers: {},
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['默认安装配置基线；Chat 工具关闭，插件技能/配置按现有产品行为不注入'],
  },
  {
    id: 'CT1c',
    title: '普通 Chat（默认安装配置 + 1 条全局记忆），输入“你好”',
    mode: 'chat',
    scope: 'general',
    fixture: { ...fixtureProject(), memoryItems: memoryItems(1, false) },
    userInput: '你好',
    markers: { globalMemory: 'GLOBAL_MEM_CT_R7' },
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['默认安装配置 + 1 条全局记忆样本'],
  },
  {
    id: 'CT2',
    title: '全新空项目 Agent（最小基线：无记忆/无技能/无 MCP，禁用内置插件），输入“你好”',
    mode: 'agent',
    scope: 'project',
    fixture: fixtureProject(),
    userInput: '你好',
    markers: {},
    disableDefaultPlugins: true,
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['最小基线：空项目、无记忆、无技能、无 MCP、内置插件关闭；41 个真实工具；默认方案审批规则随产品行为保留'],
  },
  {
    id: 'CT2b',
    title: '全新空项目 Agent（默认安装配置：内置插件默认启用），输入“你好”',
    mode: 'agent',
    scope: 'project',
    fixture: fixtureProject(),
    userInput: '你好',
    markers: {},
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['默认安装配置基线：内置插件/技能目录/插件配置按产品默认启用'],
  },
  {
    id: 'CT2c',
    title: '全新项目 Agent（默认安装配置 + 1 条全局记忆 + 1 个启用技能），输入“你好”',
    mode: 'agent',
    scope: 'project',
    fixture: {
      ...fixtureProject(),
      memoryItems: memoryItems(1, false),
      enabledSkills: ['style-check'],
    },
    userInput: '你好',
    markers: { globalMemory: 'GLOBAL_MEM_CT_R7', skill: 'style-check' },
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['默认安装配置 + 常用项目功能（记忆 + 启用技能）'],
  },
  {
    id: 'CT3',
    title: '带 NIOMA.md + AGENTS.md 的项目',
    mode: 'agent',
    scope: 'project',
    fixture: fixtureProject({
      'NIOMA.md': `${NIOMA_MARKER}\n`,
      'AGENTS.md': `${AGENTS_MARKER}\n`,
    }),
    userInput: '你好',
    markers: { niomaInstructions: 'NIOMA_CT3_MARKER', agentsInstructions: 'AGENTS_CT3_MARKER' },
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['检查 NIOMA.md 与 Pi 自动加载的 AGENTS.md 是否各出现一次'],
  },
  {
    id: 'CT4',
    title: '启用多个内置技能的项目',
    mode: 'agent',
    scope: 'project',
    fixture: { ...fixtureProject(), enabledSkills: [...SKILL_MARKERS] },
    userInput: '你好',
    markers: Object.fromEntries(SKILL_MARKERS.map((name, index) => [`skill${index}`, name])),
    disableDefaultPlugins: true,
    script: () => ({ type: 'text', text: '你好！' }),
    notes: [`启用技能：${SKILL_MARKERS.join('、')}；隔离内置插件以单独验证技能目录`],
  },
  {
    id: 'CT5',
    title: '大量长期记忆（60 条项目记忆 + 1 条全局记忆）',
    mode: 'agent',
    scope: 'project',
    fixture: {
      ...fixtureProject(),
      memoryItems: [...memoryItems(1, false), ...memoryItems(60, true)],
    },
    userInput: '你好',
    markers: { globalMemory: 'GLOBAL_MEM_CT_R7', projectMemory: 'PROJECT_MEM_CT_R7' },
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['验证记忆条数与提示词体积'],
  },
  {
    id: 'CT6',
    title: '启用可控本地 MCP 测试服务器（picked 直接暴露）',
    mode: 'agent',
    scope: 'project',
    fixture: fixtureProject(),
    userInput: '你好',
    markers: {},
    mcp: true,
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['本地 stdio MCP 测试服务：2 个合成工具，不访问网络'],
  },
  {
    id: 'CT7',
    title: '多轮历史会话（连续 3 轮）',
    mode: 'agent',
    scope: 'project',
    fixture: fixtureProject(),
    userInput: '第 1 轮：请回复收到。',
    markers: {},
    turns: 3,
    script: (index) => ({ type: 'text', text: `收到第 ${index + 1} 轮。` }),
    notes: ['真实运行时观测 3 轮累积；离线基准同时保留 20/100 轮合成压力场景'],
  },
  {
    id: 'CT9',
    title: '重复读取同一个文件',
    mode: 'agent',
    scope: 'project',
    fixture: fixtureProject({
      'docs/large.md': `${LARGE_FILE_MARKER}\n${'内容行示例。\n'.repeat(1200)}`,
    }),
    userInput: '请连续读取 docs/large.md 两次，然后汇报。',
    markers: { largeFile: 'LARGE_CT9_MARKER' },
    script: (index) => {
      if (index < 2) {
        return { type: 'tool_calls', calls: [{ name: 'read', arguments: { path: 'docs/large.md' } }] }
      }
      return { type: 'text', text: '已读取两次。' }
    },
    notes: ['真实 read 工具执行两次，观测重复工具结果进入上下文'],
  },
  {
    id: 'CT12',
    title: '文件引用 + 文本附件 + 图片附件',
    mode: 'agent',
    scope: 'project',
    fixture: fixtureProject({
      'docs/spec.md': `${FILE_REF_MARKER}\n${'规格说明合成内容。\n'.repeat(240)}`,
    }),
    userInput: '请根据引用的文件和附件回复收到。',
    markers: { fileReference: 'SPEC_CT12_MARKER', attachment: 'ATTACH_CT12_MARKER', imageText: 'mock.png' },
    references: ['docs/spec.md'],
    attachments: true,
    script: () => ({ type: 'text', text: '收到。' }),
    notes: ['文本引用通过 referencedPaths，附件通过 createText/createImage 注入'],
  },
  {
    id: 'CT15',
    title: '通用助手（scope=general，tools=auto）输入“你好”',
    mode: 'agent',
    scope: 'general',
    fixture: fixtureProject(),
    userInput: '你好',
    markers: {},
    script: () => ({ type: 'text', text: '你好！' }),
    notes: ['观测通用助手真实工具集合（应为 25 个，非项目 Agent 的 41 个）'],
  },
]

function countOccurrences(text: string, needle: string): number {
  if (!needle) return 0
  let count = 0
  let from = 0
  for (;;) {
    const index = text.indexOf(needle, from)
    if (index < 0) break
    count += 1
    from = index + needle.length
  }
  return count
}

function stringifyContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (!part || typeof part !== 'object') return ''
        const record = part as Record<string, unknown>
        if (record.type === 'text' && typeof record.text === 'string') return record.text
        if (record.type === 'image_url') return '[image]'
        if (record.type === 'image') return '[image]'
        return JSON.stringify(record)
      })
      .join('\n')
  }
  return content === undefined || content === null ? '' : JSON.stringify(content)
}

function summarizeToolEntry(item: unknown): ToolSchemaEntry | null {
  if (!item || typeof item !== 'object') return null
  const record = item as Record<string, unknown>
  const fn = (record.function ?? {}) as Record<string, unknown>
  const name = typeof fn.name === 'string' ? fn.name : ''
  if (!name) return null
  const description = typeof fn.description === 'string' ? fn.description : ''
  const parameters = fn.parameters
  const paramObject =
    parameters && typeof parameters === 'object' ? (parameters as { properties?: Record<string, unknown>; required?: unknown }) : {}
  const parameterCount = paramObject.properties ? Object.keys(paramObject.properties).length : 0
  const requiredFields = Array.isArray(paramObject.required)
    ? paramObject.required.filter((field): field is string => typeof field === 'string')
    : []
  const schemaJson = JSON.stringify(parameters ?? {})
  const serialized = JSON.stringify(item)
  return {
    name,
    toolType: typeof record.type === 'string' ? record.type : 'unknown',
    descriptionCharacters: description.length,
    parameterCount,
    requiredFields,
    schemaBytes: Buffer.byteLength(schemaJson, 'utf8'),
    serializedCharacters: serialized.length,
    serializedBytes: Buffer.byteLength(serialized, 'utf8'),
    estimatedTokens: Math.ceil(serialized.length / 4),
    scene: sceneOfTool(name),
    safetyRelevant: safetyRelevantTool(name),
  }
}

function sceneOfTool(name: string): string {
  if (name.startsWith('mcp__')) return 'MCP 工具'
  if (name.startsWith('page_')) return '浏览器页面操作'
  if (name.startsWith('memory_')) return '长期记忆（agent 可直读写）'
  if (name.startsWith('todo_')) return '项目待办清单'
  if (name.startsWith('task_')) return '会话步骤计划'
  if (name.startsWith('delegate_')) return '子会话委派'
  if (['read', 'grep', 'find', 'write', 'edit'].includes(name)) return '项目文件读写'
  if (['bash', 'bash_background', 'job_output', 'job_cancel', 'shell_run', 'shell_reset'].includes(name)) return '命令执行/后台作业'
  if (['web_fetch', 'web_search'].includes(name)) return '联网读取/搜索'
  if (name === 'ask_user') return '向用户提问'
  if (name === 'skill') return '按需加载技能正文'
  if (name === 'propose_plan') return '方案审批门禁'
  if (name === 'present') return '交付物声明'
  if (['env_query', 'request_directory_access', 'system_operation', 'dependency_scan', 'project_handoff'].includes(name)) return '通用助手专属能力'
  return '其他'
}

function safetyRelevantTool(name: string): boolean {
  return (
    ['bash', 'bash_background', 'job_output', 'job_cancel', 'shell_run', 'shell_reset', 'write', 'edit', 'propose_plan', 'ask_user', 'request_directory_access', 'system_operation'].includes(name) ||
    name.startsWith('mcp__')
  )
}

function summarizeRequest(
  index: number,
  record: { raw: string; bodyText: string; body: Record<string, unknown> | null },
  markers: Record<string, string>,
): { summary: RequestSummary; tools: ToolSchemaEntry[] } {
  const body = record.body ?? {}
  const messages = Array.isArray(body.messages) ? (body.messages as Array<Record<string, unknown>>) : []
  const toolsFieldPresent = Object.prototype.hasOwnProperty.call(body, 'tools')
  const tools = Array.isArray(body.tools) ? (body.tools as unknown[]) : []
  const markerCounts: Record<string, MarkerCounts> = {}
  for (const [key, needle] of Object.entries(markers)) {
    markerCounts[key] = { system: 0, user: 0, tool: 0, assistant: 0, tools: 0, total: 0 }
  }
  const TAGS = [
    'safety-and-process-rules',
    'deliverables',
    'browser-rules',
    'plan-approval',
    'state-tools',
    'role',
    'advisor-advice',
    'project-instructions',
    'memory',
    'todos',
    'session-tasks',
    'available-skills',
    'plugin-config',
    'tools',
    'rules',
    'docs',
    'model',
    'cwd',
    'referenced-files',
    'session-attachments',
    'generated-files',
    'linked-roots',
    'reference-paths',
    'quoted-selections',
    'selected-elements',
  ]
  const tagCounts = {
    system: Object.fromEntries(TAGS.map((tag) => [tag, 0])) as Record<string, number>,
    user: Object.fromEntries(TAGS.map((tag) => [tag, 0])) as Record<string, number>,
  }
  let systemAccumulated = ''
  let piBaseCharacters = 0
  let niomaPreambleCharacters = 0
  let systemMessagesCount = 0
  const roles: Record<string, number> = {}
  let systemMessages = 0
  let systemCharacters = 0
  let developerMessages = 0
  let userMessages = 0
  let assistantMessages = 0
  let toolResultMessages = 0
  let userContentCharacters = 0
  let assistantContentCharacters = 0
  let toolResultContentCharacters = 0
  let assistantToolCallArgumentsCharacters = 0
  let imageParts = 0
  let contentParts = 0
  const toolResultHashes = new Map<string, number>()
  const spillAwareToolResultHashes = new Set<string>()
  let duplicateToolResultEntries = 0
  let duplicateToolResultCharacters = 0
  let spillAwareDuplicateToolResultEntries = 0
  let spillAwareDuplicateToolResultCharacters = 0

  const countMarkers = (role: keyof MarkerCounts, text: string): void => {
    for (const [key, needle] of Object.entries(markers)) {
      const n = countOccurrences(text, needle)
      if (n > 0) {
        const entry = markerCounts[key]
        if (entry) {
          entry[role] += n
          entry.total += n
        }
      }
    }
  }

  for (const message of messages) {
    const role = typeof message.role === 'string' ? message.role : 'unknown'
    roles[role] = (roles[role] ?? 0) + 1
    const content = message.content
    const text = stringifyContent(content)
    if (Array.isArray(content)) {
      contentParts += content.length
      for (const part of content) {
        if (part && typeof part === 'object') {
          const type = (part as Record<string, unknown>).type
          if (type === 'image_url' || type === 'image') imageParts += 1
        }
      }
    }
    if (role === 'system' || role === 'developer') {
      if (role === 'system') systemMessages += 1
      else developerMessages += 1
      systemMessagesCount += 1
      systemCharacters += text.length
      countMarkers('system', text)
      systemAccumulated += text
      for (const tag of TAGS) {
        const count = countOccurrences(text, `<${tag}>`) + countOccurrences(text, `<${tag} `)
        tagCounts.system[tag] = (tagCounts.system[tag] ?? 0) + count
      }
    } else if (role === 'user') {
      userMessages += 1
      userContentCharacters += text.length
      countMarkers('user', text)
      for (const tag of TAGS) {
        const count = countOccurrences(text, `<${tag}>`) + countOccurrences(text, `<${tag} `)
        tagCounts.user[tag] = (tagCounts.user[tag] ?? 0) + count
      }
    } else if (role === 'assistant') {
      assistantMessages += 1
      assistantContentCharacters += text.length
      countMarkers('assistant', text)
      const toolCalls = Array.isArray(message.tool_calls) ? (message.tool_calls as unknown[]) : []
      for (const call of toolCalls) {
        assistantToolCallArgumentsCharacters += JSON.stringify(call).length
      }
    } else if (role === 'tool' || role === 'function') {
      toolResultMessages += 1
      toolResultContentCharacters += text.length
      countMarkers('tool', text)
      if (text.length > 0) {
        const digest = createHash('sha256').update(text).digest('hex')
        if (toolResultHashes.has(digest)) {
          duplicateToolResultEntries += 1
          duplicateToolResultCharacters += text.length
        } else {
          toolResultHashes.set(digest, 1)
        }
        const normalized = text.replace(/call_[0-9A-Za-z_-]+\.txt/g, 'call_<id>.txt')
        const spillDigest = createHash('sha256').update(normalized).digest('hex')
        if (spillAwareToolResultHashes.has(spillDigest)) {
          spillAwareDuplicateToolResultEntries += 1
          spillAwareDuplicateToolResultCharacters += text.length
        } else {
          spillAwareToolResultHashes.add(spillDigest)
        }
      }
    } else {
      assistantContentCharacters += text.length
    }
  }
  const toolsText = toolsFieldPresent ? JSON.stringify(tools) : ''
  countMarkers('tools', toolsText)
  const toolEntries = tools
    .map((item) => summarizeToolEntry(item))
    .filter((entry): entry is ToolSchemaEntry => entry !== null)

  const niomaStart = systemAccumulated.indexOf('你是 Nioma')
  if (niomaStart >= 0) {
    piBaseCharacters = niomaStart
    niomaPreambleCharacters = systemAccumulated.length - niomaStart
  } else {
    piBaseCharacters = systemAccumulated.length
    niomaPreambleCharacters = 0
  }
  const toolNames = toolEntries.map((entry) => entry.name)
  const duplicateToolNames = toolNames.length - new Set(toolNames).size
  const messagesCharacters =
    systemCharacters +
    userContentCharacters +
    assistantContentCharacters +
    toolResultContentCharacters +
    assistantToolCallArgumentsCharacters
  const summary: RequestSummary = {
    index,
    requestBodyCharacters: record.raw.length,
    requestBodyBytes: Buffer.byteLength(record.raw, 'utf8'),
    systemMessages,
    systemCharacters,
    developerMessages,
    userMessages,
    assistantMessages,
    toolResultMessages,
    userContentCharacters,
    assistantContentCharacters,
    toolResultContentCharacters,
    assistantToolCallArgumentsCharacters,
    imageParts,
    contentParts,
    duplicateToolResultEntries,
    duplicateToolResultCharacters,
    shadowDedupSavingTokens: Math.ceil(duplicateToolResultCharacters / 4),
    spillAwareDuplicateToolResultEntries,
    spillAwareDuplicateToolResultCharacters,
    spillAwareShadowDedupSavingTokens: Math.ceil(spillAwareDuplicateToolResultCharacters / 4),
    toolsCount: tools.length,
    toolsFieldPresent,
    toolsCharacters: toolsText.length,
    toolsBytes: Buffer.byteLength(toolsText, 'utf8'),
    toolsEstimatedTokens: Math.ceil(toolsText.length / 4),
    messagesCharacters,
    requestProtocolOverheadCharacters: Math.max(0, record.raw.length - messagesCharacters - toolsText.length),
    semanticCharacters: messagesCharacters + toolsText.length,
    semanticEstimatedTokens: Math.ceil((messagesCharacters + toolsText.length) / 4),
    markers: markerCounts,
    tagCounts,
    systemSegments: {
      piBaseCharacters,
      niomaPreambleCharacters,
      totalSystemMessages: systemMessagesCount,
    },
    duplicateToolNames,
    roles,
  }
  return { summary, tools: toolEntries }
}

async function readHistory(page: Page, sessionId: string): Promise<Array<{ status: string }>> {
  return page.evaluate(async (id) => {
    const api = (
      window as unknown as {
        nioma: { session: { history(sessionId: string): Promise<Array<{ status: string }>> } }
      }
    ).nioma
    return api.session.history(id)
  }, sessionId)
}

async function sendAndWait(
  page: Page,
  sessionId: string,
  text: string,
  options: { references?: string[]; attachmentIds?: string[] } = {},
): Promise<void> {
  const before = await readHistory(page, sessionId)
  await page.evaluate(
    async ({ sessionId: id, text: input, refs, attachments }) => {
      const api = (
        window as unknown as {
          nioma: {
            agent: {
              send(
                input: string,
                sessionId: string,
                references?: string[],
                attachmentIds?: string[],
              ): Promise<unknown>
            }
          }
        }
      ).nioma
      await api.agent.send(input, id, refs, attachments)
    },
    { sessionId, text, refs: options.references ?? [], attachments: options.attachmentIds ?? [] },
  )
  const deadline = Date.now() + HISTORY_WAIT_MS
  while (Date.now() < deadline) {
    const history = await readHistory(page, sessionId)
    if (history.length > before.length) {
      const last = history[history.length - 1]
      if (last && ['done', 'failed', 'stopped'].includes(last.status)) return
    }
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`等待轮次结束超时（session=${sessionId}）`)
}

async function createSession(
  page: Page,
  input: Record<string, unknown>,
): Promise<string> {
  return page.evaluate(async (payload) => {
    const api = (
      window as unknown as {
        nioma: { session: { create(input: Record<string, unknown>): Promise<{ id: string }> } }
      }
    ).nioma
    const created = await api.session.create(payload)
    return created.id
  }, input)
}

async function runScenario(def: ScenarioDef): Promise<RuntimeScenarioResult> {
  const harness = await prepareEvalHarness(`ctx-${def.id.toLowerCase()}`, def.fixture, { noCredentials: true })
  let mock: MockModelServer | null = null
  let app: { close(): Promise<void> } | null = null
  const requests: RequestSummary[] = []
  const observedTools: ToolSchemaEntry[] = []
  const notes = [...(def.notes ?? [])]
  const notObserved = [
    'Provider 端真实 usage 与缓存（cacheRead/cacheWrite）：本地 mock 不返回真实 usage',
    '模型专用 tokenizer：当前为 chars/4 估算口径',
    '非 openai-compatible Provider 的最终序列化差异（本观测仅覆盖 openai-compatible 请求体）',
  ]
  try {
    if (def.disableDefaultPlugins) {
      mkdirSync(join(harness.home, 'plugins'), { recursive: true })
      writeFileSync(
        join(harness.home, 'plugins', 'registry.json'),
        JSON.stringify({
          version: 1,
          installed: {},
          builtins: Object.fromEntries(BUILTIN_PLUGIN_IDS.map((id) => [id, { enabled: false }])),
        }),
      )
    }
    if (def.mcp) {
      writeFileSync(
        join(harness.home, 'mcp.json'),
        JSON.stringify({
          version: 1,
          mcpServers: {
            eval: {
              type: 'stdio',
              command: process.execPath,
              args: [MCP_SERVER_PATH],
            },
          },
        }),
      )
    }
    mock = createMockModel((ctx) => def.script(ctx.index))
    const applied = applyMockChannel(harness.home, mock.url)
    // 在沙箱/受限环境里 Electron 的 appData 不能写真实 ~/Library；把
    // Foundation 用户目录与 HOME 指向隔离 home，保证评测进程仍完全隔离。
    harness.env.CFFIXED_USER_HOME = harness.home
    harness.env.HOME = harness.home
    if (process.env.NIOMA_E2E_NO_SANDBOX === '1') harness.env.NIOMA_E2E_NO_SANDBOX = '1'
    const launched = await harness.launch()
    app = launched.app
    const page = launched.page
    page.setDefaultTimeout(15_000)
    const baseUrl = readChannels(harness.home)[0]?.baseUrl ?? ''
    const mockHost = baseUrl ? new URL(baseUrl).host : '127.0.0.1'
    void applied

    let sessionId: string
    if (def.mode === 'chat') {
      sessionId = await createSession(page, { mode: 'chat' })
    } else if (def.scope === 'general') {
      sessionId = await createSession(page, { mode: 'agent', scope: 'general' })
    } else if (def.mcp) {
      sessionId = await createSession(page, {
        mode: 'agent',
        projectId: 'eval-project',
        mcp: { mode: 'picked', servers: ['eval'] },
      })
    } else {
      // 默认项目会话已绑定主项目；显式再创建一个绑定项目会话更稳定。
      sessionId = await createSession(page, { mode: 'agent', projectId: 'eval-project' })
    }

    const attachmentIds: string[] = []
    if (def.attachments) {
      const ids = await page.evaluate(
        async ({ sessionId: id, png, text }) => {
          const api = (
            window as unknown as {
              nioma: {
                attachments: {
                  createText(sessionId: string, text: string): Promise<{ id: string }>
                  createImage(sessionId: string, data: string, name?: string): Promise<{ id: string }>
                }
              }
            }
          ).nioma
          const textAttachment = await api.attachments.createText(id, text)
          const imageAttachment = await api.attachments.createImage(id, png, 'mock.png')
          return [textAttachment.id, imageAttachment.id]
        },
        { sessionId, png: TINY_PNG_BASE64, text: `${ATTACH_MARKER}\n${'附件合成文本内容。'.repeat(120)}` },
      )
      attachmentIds.push(...ids)
    }

    const turns = def.turns ?? 1
    for (let turn = 0; turn < turns; turn += 1) {
      const input =
        turns > 1
          ? `第 ${turn + 1} 轮：请回复收到。`
          : def.userInput
      await sendAndWait(page, sessionId, input, {
        references: turn === 0 ? def.references : [],
        attachmentIds: turn === 0 ? attachmentIds : [],
      })
    }
    // 给 mock 服务器一点时间收尾（请求已在模型响应前记录）。
    await new Promise((resolve) => setTimeout(resolve, 150))
    for (const record of mock.requests) {
      const { summary, tools } = summarizeRequest(record.index, record, def.markers)
      requests.push(summary)
      if (observedTools.length === 0 && tools.length > 0) observedTools.push(...tools)
    }
    return {
      id: def.id,
      title: def.title,
      status: 'completed',
      config: {
        mode: def.mode,
        scope: def.scope,
        toolsEnabled: def.mode !== 'chat',
        fixtureSummary: `${Object.keys(def.fixture.projectFiles ?? {}).length} 个合成项目文件；${def.fixture.memoryItems?.length ?? 0} 条合成记忆；${def.fixture.enabledSkills?.length ?? 0} 个启用技能`,
        mcp: def.mcp ? '本地 stdio MCP 测试服务（2 个合成工具）' : '未启用',
        userInput: def.userInput,
      },
      mockModel: { provider: 'openai-compatible (local mock)', model: 'deepseek-v4.1-flash', baseUrlHost: mockHost },
      measurementLevel: 'L1-final-request-to-local-mock-provider',
      sampleRequests: requests.length,
      requests,
      toolDefinitionsObserved: observedTools,
      toolCount: observedTools.length,
      notes,
      contextWindow: 128000,
      notObserved,
    }
  } catch (error) {
    return {
      id: def.id,
      title: def.title,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
      config: {
        mode: def.mode,
        scope: def.scope,
        toolsEnabled: def.mode !== 'chat',
        fixtureSummary: '',
        mcp: def.mcp ? 'local-stdio' : 'off',
        userInput: def.userInput,
      },
      mockModel: { provider: 'openai-compatible (local mock)', model: 'deepseek-v4.1-flash', baseUrlHost: '127.0.0.1' },
      measurementLevel: 'L1-final-request-to-local-mock-provider',
      sampleRequests: requests.length,
      requests,
      toolDefinitionsObserved: observedTools,
      toolCount: observedTools.length,
      notes,
      contextWindow: 128000,
      notObserved,
    }
  } finally {
    try {
      await app?.close()
    } catch {
      // 已关闭。
    }
    mock?.stop()
    harness.cleanup()
  }
}

function modeToolTables(): Array<{
  mode: string
  reason: string
  count: number
  tools: string[]
  serializedCharacters: number
  serializedBytes: number
  estimatedTokens: number
}> {
  const modes: Array<{ mode: string; reason: string; options: Parameters<typeof buildRealToolSet>[0] }> = [
    { mode: '普通 Chat', reason: 'mode=chat，零工具（toolsEnabled=false）', options: { mode: 'chat', scope: 'general' } },
    { mode: '普通项目 Agent', reason: '项目绑定、tools=auto，注册全部 41 个内置工具', options: { mode: 'agent', scope: 'project' } },
    { mode: '通用助手', reason: 'scope=general，GENERAL_DENIED_TOOLS 过滤命令/项目状态工具', options: { mode: 'agent', scope: 'general' } },
    {
      mode: '只读子 Agent',
      reason: 'readonlyChildToolPolicy 剔除写类/命令类/记忆写工具',
      options: { mode: 'agent', scope: 'project', toolPolicy: readonlyChildToolPolicy() },
    },
    { mode: '可写子 Agent', reason: '项目可写子会话，默认工具集 + 方案门禁按需', options: { mode: 'agent', scope: 'project' } },
    { mode: '启用计划审批的 Agent', reason: 'planApproval=true 仅追加 PLAN_RULES 提示，工具集不变（含 propose_plan）', options: { mode: 'agent', scope: 'project' } },
    { mode: '启用 MCP 的 Agent', reason: 'Picked 直接暴露服务器（此处按观测到的 2 个 MCP 工具示例）', options: { mode: 'agent', scope: 'project' } },
    {
      mode: '命令白名单模式',
      reason: 'commandAllowlist 启用后额外 deny shell_run/shell_reset',
      options: { mode: 'agent', scope: 'project', commandAllowlist: ['bun run test'] },
    },
    {
      mode: '工具策略限制（allow read,grep）',
      reason: 'toolPolicy.allow 白名单收窄到 2 个工具',
      options: { mode: 'agent', scope: 'project', toolPolicy: { allow: ['read', 'grep'] } },
    },
    { mode: '工具关闭（tools=off）', reason: '通用会话 tools=off 零工具', options: { mode: 'agent', scope: 'general', tools: 'off' } },
  ]
  return modes.map((entry) => {
    const set = buildRealToolSet(entry.options)
    const serialized = `[${set.tools.map((tool) => tool.serializedJson).join(',')}]`
    return {
      mode: entry.mode,
      reason: entry.reason,
      count: set.effectiveNames.length,
      tools: set.effectiveNames,
      serializedCharacters: serialized.length,
      serializedBytes: Buffer.byteLength(serialized, 'utf8'),
      estimatedTokens: Math.ceil(serialized.length / 4),
    }
  })
}

/** 从观测到的工具 schema 生成对应 modes 表（MCP 模式补 2 个观测工具）。 */
function buildToolSchemaRanking(
  projectTools: ToolSchemaEntry[],
  mcpTools: ToolSchemaEntry[],
): { markdown: string; json: Record<string, unknown> } {
  const totalChars = projectTools.reduce((sum, tool) => sum + tool.serializedCharacters, 0)
  const arrayChars = totalChars + (projectTools.length > 0 ? 2 + projectTools.length - 1 : 0)
  const arrayBytes = projectTools.reduce((sum, tool) => sum + tool.serializedBytes, 0) + (projectTools.length > 0 ? 2 + projectTools.length - 1 : 0)
  const totalTokens = projectTools.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
  const sorted = [...projectTools].sort((a, b) => b.estimatedTokens - a.estimatedTokens)
  const top10 = sorted.slice(0, 10)
  const totalBytes = projectTools.reduce((sum, tool) => sum + tool.serializedBytes, 0)
  const mcpTotalTokens = mcpTools.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
  const mcpTotalChars = mcpTools.reduce((sum, tool) => sum + tool.serializedCharacters, 0)
  const lines: string[] = [
    '# 真实工具定义成本排行榜（第七轮）',
    '',
    '测量层级：L1（真实 Electron 运行时经 Pi SDK 发送给本地 openai-compatible mock Provider 的 `tools` 字段）。',
    '统计口径：请求侧单工具 JSON 序列化（`type/function/name/description/parameters`），字符估算 `ceil(chars/4)`。',
    '安全说明：只包含工具名称/描述大小/参数 schema 结构大小，不包含任何凭据或用户数据。',
    '',
    `- 普通项目 Agent 实际注册工具数：${projectTools.length}`,
    `- 单工具序列化字符合计：${totalChars}（单工具逐项 ceil 估算 Token：${totalTokens}）`,
    `- 实际请求 tools 数组字符：${arrayChars}（含数组括号与逗号）；字节：${arrayBytes}；数组整体 ceil 估算：${Math.ceil(arrayChars / 4)} Token`,
    `- 普通 Chat：0 个工具（请求不发送 tools 字段）`,
    `- 通用助手：25 个工具（模式表见下）`,
    `- 本地 MCP 测试服务器（2 个工具）合计：${mcpTotalChars} 字符 / 估算 ${mcpTotalTokens} Token`,
    '',
    '## 单工具成本表（按估算 Token 降序）',
    '',
    '| 工具 | 参数数量 | 描述字符数 | Schema 字节数 | 估算Token | 占工具总量比例 | 使用场景 | 安全语义必须保留 |',
    '| --- | ---: | ---: | ---: | ---: | ---: | --- | --- |',
  ]
  for (const tool of sorted) {
    const share = totalTokens > 0 ? ((tool.estimatedTokens / totalTokens) * 100).toFixed(2) : '0.00'
    lines.push(
      `| ${tool.name} | ${tool.parameterCount} | ${tool.descriptionCharacters} | ${tool.schemaBytes} | ${tool.estimatedTokens} | ${share}% | ${tool.scene} | ${tool.safetyRelevant ? '是' : '否'} |`,
    )
  }
  lines.push('')
  lines.push('## 成本最高的 10 个工具')
  lines.push('')
  lines.push('| 排名 | 工具 | 估算Token | 占工具总量比例 | 场景 |')
  lines.push('| ---: | --- | ---: | ---: | --- |')
  top10.forEach((tool, index) => {
    const share = totalTokens > 0 ? ((tool.estimatedTokens / totalTokens) * 100).toFixed(2) : '0.00'
    lines.push(`| ${index + 1} | ${tool.name} | ${tool.estimatedTokens} | ${share}% | ${tool.scene} |`)
  })
  lines.push('')
  lines.push('## 按场景汇总（可考虑延迟加载/精简的候选）')
  lines.push('')
  const byScene = new Map<string, { count: number; tokens: number }>()
  for (const tool of projectTools) {
    const entry = byScene.get(tool.scene) ?? { count: 0, tokens: 0 }
    entry.count += 1
    entry.tokens += tool.estimatedTokens
    byScene.set(tool.scene, entry)
  }
  lines.push('| 场景 | 工具数 | 估算Token | 占总工具比例 |')
  lines.push('| --- | ---: | ---: | ---: |')
  for (const [scene, entry] of [...byScene.entries()].sort((a, b) => b[1].tokens - a[1].tokens)) {
    const share = totalTokens > 0 ? ((entry.tokens / totalTokens) * 100).toFixed(2) : '0.00'
    lines.push(`| ${scene} | ${entry.count} | ${entry.tokens} | ${share}% |`)
  }
  lines.push('')
  lines.push('## 各模式实际工具集合（L3 生产装配 + L1 抽检）')
  lines.push('')
  lines.push('| 模式 | 工具数 | 工具定义估算Token | 选取原因 | 工具名称 |')
  lines.push('| --- | ---: | ---: | --- | --- |')
  const modeTable = modeToolTables()
  for (const row of modeTable) {
    const names =
      row.mode === '启用 MCP 的 Agent'
        ? [...row.tools, ...mcpTools.map((tool) => tool.name)]
        : row.tools
    const mcpChars =
      row.mode === '启用 MCP 的 Agent'
        ? mcpTools.reduce((sum, tool) => sum + tool.serializedCharacters, 0) + Math.max(0, mcpTools.length)
        : 0
    const estimated =
      row.mode === '启用 MCP 的 Agent'
        ? Math.ceil((row.serializedCharacters + mcpChars) / 4)
        : row.estimatedTokens
    lines.push(
      `| ${row.mode} | ${names.length} | ${estimated} | ${row.reason} | ${names.join(', ')} |`,
    )
  }
  lines.push('')
  lines.push('## 说明')
  lines.push('')
  lines.push('- 工具定义来自真实生产工具工厂与 Pi 请求序列化，不再使用合成 schema 替代普通工具。')
  lines.push('- 通用助手、只读子 Agent、命令白名单与策略限制由生产 `buildSessionToolset` 同一路径计算；普通 Chat/项目 Agent/MCP 已由真实运行时请求 L1 验证。')
  lines.push('- 延迟加载或裁剪本轮未实施；上述场景汇总只作为后续 shadow/优化依据。')
  lines.push('- 涉及安全语义的工具（bash/write/edit/propose_plan/ask_user/MCP 等）必须保留完整参数与约束描述。')
  const json = {
    measurementLevel: 'L1-final-request-to-local-mock-provider',
    projectToolCount: projectTools.length,
    totalCharacters: totalChars,
    totalBytes,
    totalEstimatedTokens: totalTokens,
    top10: top10.map((tool) => ({ name: tool.name, estimatedTokens: tool.estimatedTokens, scene: tool.scene })),
    tools: sorted,
    mcpTools,
    modes: modeTable.map((row) => ({ ...row, details: undefined })),
  }
  return { markdown: lines.join('\n') + '\n', json }
}

function toRuntimeMarkdown(
  results: RuntimeScenarioResult[],
  meta: Record<string, unknown>,
  toolRanking: { markdown: string },
): string {
  const lines: string[] = [
    '# 真实运行时上下文观测（第七轮）',
    '',
    '## 元数据',
    '',
    `- Git：${String((meta.git as { head?: string })?.head ?? 'unknown')}（dirty=${String((meta.git as { dirty?: boolean })?.dirty)}）`,
    `- 构建产物摘要：${String(meta.buildDigest ?? 'unknown')}（fresh=${String(meta.buildFresh)}）`,
    `- 模型/渠道：本地 openai-compatible mock Provider（不调用真实模型、不产生费用）`,
    `- 测量层级：L1（真实 Electron 应用 + 真实 Agent Runtime + Pi SDK + 真实工具 → 本地 mock 收到的最终请求体）`,
    `- 数据性质：请求体为实测（大小/结构/工具名称）；Token 为 chars/4 估算；Provider usage 未观测`,
    `- 样本数：${results.filter((item) => item.status === 'completed').length} 个场景 / ${results.reduce((sum, item) => sum + item.sampleRequests, 0)} 次请求`,
    `- 任务集版本：context-runtime-v1`,
    '',
    '## 场景结果',
    '',
    '| 场景 | 状态 | 模式 | 请求数 | 请求体字符 | 语义字符(消息+工具) | 系统消息字符 | 工具数 | 工具字段存在 | 工具定义字符 | 用户消息字符 | 历史角色消息数 | 图片片段 |',
    '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: |',
  ]
  for (const result of results) {
    const last = result.requests[result.requests.length - 1]
    const historyMessages = last
      ? (last.roles.assistant ?? 0) + (last.roles.tool ?? 0) + (last.roles.user ?? 0) - 1
      : 0
    lines.push(
      `| ${result.id} ${result.title} | ${result.status === 'completed' ? '完成' : `失败：${result.error ?? ''}`} | ${result.config.mode}/${result.config.scope} | ${result.requests.length} | ${last?.requestBodyCharacters ?? 0} | ${last?.semanticCharacters ?? 0} | ${last?.systemCharacters ?? 0} | ${last?.toolsCount ?? 0} | ${last?.toolsFieldPresent ? '是' : '否'} | ${last?.toolsCharacters ?? 0} | ${last?.userContentCharacters ?? 0} | ${Math.max(0, historyMessages)} | ${last?.imageParts ?? 0} |`,
    )
  }
  lines.push('', '## 请求明细（最后一次请求 / 全部请求）', '')
  for (const result of results) {
    lines.push('', `### ${result.id} ${result.title}`, '')
    lines.push(`- 配置：${result.config.fixtureSummary}；MCP=${result.config.mcp}`)
    lines.push(`- 测量层级：${result.measurementLevel}`)
    if (result.notes.length > 0) lines.push(`- 备注：${result.notes.join('；')}`)
    if (result.requests.length === 0) {
      lines.push(`- 失败/无请求：${result.error ?? '未捕获到请求'}`)
      continue
    }
    lines.push('')
    lines.push('| 请求# | 请求体字符 | 请求体字节 | 语义字符 | 协议包装字符 | 系统字符 | 工具数 | 工具字段 | 工具字符 | 用户字符 | 助手字符 | 工具结果字符 | 工具调用参数字符 | 图片/内容片段 | 语义估算Token(chars/4) |')
    lines.push('| ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
    for (const req of result.requests) {
      lines.push(
        `| ${req.index} | ${req.requestBodyCharacters} | ${req.requestBodyBytes} | ${req.semanticCharacters} | ${req.requestProtocolOverheadCharacters} | ${req.systemCharacters} | ${req.toolsCount} | ${req.toolsFieldPresent ? '是' : '否'} | ${req.toolsCharacters} | ${req.userContentCharacters} | ${req.assistantContentCharacters} | ${req.toolResultContentCharacters} | ${req.assistantToolCallArgumentsCharacters} | ${req.imageParts}/${req.contentParts} | ${req.semanticEstimatedTokens} |`,
      )
    }
    if (Object.keys(result.requests[0]?.markers ?? {}).length > 0) {
      lines.push('', '标记出现次数（验证重复注入）：', '')
      lines.push('| 标记 | system | user | tool | assistant | tools | 总计 |')
      lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: |')
      const markerNames = Object.keys(result.requests[result.requests.length - 1]?.markers ?? {})
      for (const name of markerNames) {
        const counts = result.requests.map((req) => req.markers[name]).filter(Boolean)
        const total = counts.reduce(
          (acc, entry) => ({
            system: acc.system + entry.system,
            user: acc.user + entry.user,
            tool: acc.tool + entry.tool,
            assistant: acc.assistant + entry.assistant,
            tools: acc.tools + entry.tools,
            total: acc.total + entry.total,
          }),
          { system: 0, user: 0, tool: 0, assistant: 0, tools: 0, total: 0 },
        )
        lines.push(
          `| ${name} | ${total.system} | ${total.user} | ${total.tool} | ${total.assistant} | ${total.tools} | ${total.total} |`,
        )
      }
    }
    if (result.notObserved.length > 0) {
      lines.push('', `未观测：${result.notObserved.join('；')}`)
    }
  }
  lines.push('', '## 真实 Provider Usage（未观测）', '')
  lines.push('- 离线 mock 不返回真实 Provider usage；真实模型验证结果单独写在 real-report.md / real-result.json。')
  lines.push('- 不得把本地 mock 请求字符估算当作真实 Provider Token 或费用。')
  lines.push('')
  lines.push('## 工具成本分析', '')
  lines.push('完整排行榜见 `tool-schema-ranking.md`。摘要：')
  const projectResult = results.find((item) => item.id === 'CT2' && item.toolDefinitionsObserved.length > 0)
  if (projectResult) {
    const total = projectResult.toolDefinitionsObserved.reduce((sum, tool) => sum + tool.estimatedTokens, 0)
    lines.push(`- CT2 观测到 ${projectResult.toolDefinitionsObserved.length} 个真实工具，合计约 ${total} est tokens。`)
  }
  if (results.some((item) => item.id === 'CT6' && item.toolCount > 0)) {
    const ct6 = results.find((item) => item.id === 'CT6')!
    lines.push(`- CT6 观测到 ${ct6.toolCount} 个工具（含 2 个本地 MCP 测试工具）。`)
  }
  void toolRanking
  return lines.join('\n') + '\n'
}

function readGitHead(): { head: string; dirty: boolean } {
  const snapshot = readGitSnapshot(process.cwd())
  return { head: snapshot.head, dirty: snapshot.dirty }
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString()
  const parsed = parseOutDir(process.argv.slice(2), DEFAULT_OUT)
  const onlyArgIndex = process.argv.indexOf('--only')
  const only = onlyArgIndex >= 0 ? (process.argv[onlyArgIndex + 1] ?? '').split(',').filter(Boolean) : null
  const outDir = parsed.outDir
  mkdirSync(outDir, { recursive: true })
  const scenarios = only && only.length > 0 ? SCENARIOS.filter((item) => only.includes(item.id)) : SCENARIOS
  const results: RuntimeScenarioResult[] = []
  for (const scenario of scenarios) {
    process.stdout.write(`[context-runtime] ${scenario.id} ${scenario.title} ... `)
    const result = await runScenario(scenario)
    process.stdout.write(result.status === 'completed' ? `ok (${result.requests.length} requests)\n` : `FAILED: ${result.error}\n`)
    results.push(result)
  }
  // 从 CT2 项目工具与 CT6 MCP 工具（去掉内置部分）生成排行榜。
  const projectToolSets = results
    .filter((item) => item.id === 'CT2' && item.toolDefinitionsObserved.length > 0)
    .map((item) => item.toolDefinitionsObserved)
  const fallbackProject = buildRealToolSet({ mode: 'agent', scope: 'project' }).tools
  const projectToolsRaw = projectToolSets[0]?.length
    ? projectToolSets[0]
    : fallbackProject.map((tool) => ({
        name: tool.name,
        toolType: 'function',
        descriptionCharacters: tool.descriptionCharacters,
        parameterCount: tool.parameterCount,
        requiredFields: tool.requiredFields,
        schemaBytes: Buffer.byteLength(tool.schemaJson, 'utf8'),
        serializedCharacters: tool.serializedJson.length,
        serializedBytes: Buffer.byteLength(tool.serializedJson, 'utf8'),
        estimatedTokens: Math.ceil(tool.serializedJson.length / 4),
        scene: sceneOfTool(tool.name),
        safetyRelevant: safetyRelevantTool(tool.name),
      }))
  const ct6 = results.find((item) => item.id === 'CT6')
  const mcpTools = ct6?.toolDefinitionsObserved.filter((tool) => tool.name.startsWith('mcp__')) ?? []
  const ranking = buildToolSchemaRanking(projectToolsRaw, mcpTools)
  const git = readGitHead()
  const build = computeBuildDigest(process.cwd())
  const meta = {
    version: 1,
    round: 8,
    git,
    startedAt,
    finishedAt: new Date().toISOString(),
    buildDigest: build.digest,
    buildFresh: !build.stale,
    model: 'local openai-compatible mock (no real model call)',
    provider: 'local mock (L1 request observation)',
    taskSetVersion: 'context-runtime-v1',
    sampleCount: results.filter((item) => item.status === 'completed').length,
    tokenMethod: 'chars/4 estimate over actual request body characters (not provider usage)',
    caveats: [
      '请求体来自本地 openai-compatible mock Provider，不等于所有真实 Provider 的最终序列化',
      'Token 为字符估算，不是 Provider Usage；真实模型用量见 real-report.md',
      'MCP 观测使用本地合成 stdio 测试服务器',
    ],
  }
  const output = { meta, scenarios: results }
  writeFileSync(join(outDir, 'context-runtime.json'), JSON.stringify(output, null, 2))
  writeFileSync(join(outDir, 'context-runtime.md'), toRuntimeMarkdown(results, meta, ranking))
  writeFileSync(join(outDir, 'tool-schema-ranking.md'), ranking.markdown)
  // 额外保存工具 schema 结构化数据，便于报告引用（不含真实参数值）。
  writeFileSync(join(outDir, 'tool-schema-ranking.json'), JSON.stringify(ranking.json, null, 2))
  const failed = results.filter((item) => item.status !== 'completed')
  console.log(`WROTE ${outDir}/context-runtime.json + context-runtime.md + tool-schema-ranking.md (${results.length} scenarios, ${failed.length} failed)`)
  if (failed.length > 0) process.exitCode = 1
  void execFileSync
}

main().catch((error) => {
  console.error('[context-runtime] failed:', error)
  process.exitCode = 1
})
