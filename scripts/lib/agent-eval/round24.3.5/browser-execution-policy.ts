/**
 * Round 24.3.5：通用浏览器任务优先执行策略（仅意图判定 + 提示词文本，不含任何场景规则）。
 *
 * 原则：
 * - 只使用用户可见输入与运行时可见信息（可用工具、入口形式）；
 * - 不读取场景 ID、标准答案、plannedCalls 或固定地址（localhost:3000 等）；
 * - 不硬编码工具调用顺序，只给出「有可访问入口时优先用页面工具直接打开」的原则与例外；
 * - 不绕过 URL 安全检查、网络限制与用户授权（策略只是提示词，不改变任何权限语义）。
 */
import { classifyTaskCategory, CATEGORY_ROUTER_THRESHOLD } from '../../../../apps/desktop/src/main/services/runtime-category-router'
import { BROWSER_TASK_EXECUTION_POLICY } from '../../../../apps/desktop/src/main/services/prompt-context'

export type BrowserPolicyGuidanceMode =
  | 'direct_page'
  | 'mixed_code_and_page'
  | 'exception_source_investigation'
  | 'exception_no_entry'
  | 'exception_tools_unavailable'
  | 'not_browser_task'

export interface BrowserPolicyDecision {
  /** 是否按页面操作任务处理。 */
  browserTask: boolean
  /** 是否注入浏览器执行策略提示段。 */
  injectGuidance: boolean
  guidanceMode: BrowserPolicyGuidanceMode
  /** 从用户输入中识别到的入口（通用 URL / 本地 HTML 入口）。 */
  entry: { kind: 'url' | 'path' | 'none'; value?: string }
  confidence: number
  reasons: string[]
}

export interface BrowserPolicyInput {
  userInput: string
  visibleContext?: string[]
  /** 运行时可见的已注册/已授权工具名；省略表示未知（不据此排除）。 */
  availableTools?: readonly string[]
  /** 运行时可观察信号：入口已确认不可访问或本地服务未启动。 */
  entryUnreachable?: boolean
}

const URL_PATTERN = /https?:\/\/[^\s"'<>）)，。；、]+/i
const LOCAL_ENTRY_PATTERN =
  /(?:[\w.-]+\/)?[\w.-]+\.x?html?(?![\w])|(?:^|[\s（(])[\w.-]+\.x?html?(?![\w])/i

const PAGE_OPERATION_PATTERN =
  /(打开|访问|进入|浏览|点击|填写|输入|提交|勾选|滚动|切换|上传|下载|截图|截屏|读取|提取|等待|确认|观察|open|visit|navigate|click|fill|submit|scroll|screenshot|extract|wait|observe)/i

const SOURCE_INVESTIGATION_PATTERN =
  /(排查|调试|修复|修改|实现|重构|开发|编写|审查|review|debug|fix|modify|implement|refactor|develop|inspect the code)/i

const PAGE_VERIFICATION_PATTERN =
  /(验证|确认|看看|测试页面|verify|validate|check the page|validate the page)/i

const LOCAL_FILE_DEPENDENCY_PATTERN =
  /(依赖|基于|根据|读取|分析|修改|写入|对比|合并).{0,16}(本地文件|数据文件|配置文件|\.json|\.csv|\.md|\.txt|\.ts|\.js)|(read|analy[sz]e|modify|write).{0,24}(local file|data file|config file)/i

export const BROWSER_PAGE_TOOL_NAMES = [
  'page_open',
  'page_observe',
  'page_find',
  'page_act',
  'page_wait',
  'page_extract',
  'page_screenshot',
  'page_evaluate',
  'page_tabs',
  'page_close',
] as const

export function hasPageToolAccess(availableTools?: readonly string[]): boolean {
  if (!availableTools || availableTools.length === 0) return true
  return BROWSER_PAGE_TOOL_NAMES.some((name) => availableTools.includes(name))
}

function extractEntry(text: string): { kind: 'url' | 'path' | 'none'; value?: string } {
  const url = URL_PATTERN.exec(text)
  if (url) return { kind: 'url', value: url[0] }
  const path = LOCAL_ENTRY_PATTERN.exec(text)
  if (path) return { kind: 'path', value: path[0].trim() }
  return { kind: 'none' }
}

/**
 * 通用浏览器任务执行策略判定。
 * 输入只包含用户输入与运行时可见信息；不接触评测场景标识或隐藏答案。
 */
export function decideBrowserExecutionPolicy(input: BrowserPolicyInput): BrowserPolicyDecision {
  const userInput = input.userInput ?? ''
  const visibleContext = input.visibleContext ?? []
  const prediction = classifyTaskCategory({ userInput, visibleContext })
  const browserScore = prediction.scores.browser ?? 0
  const totalScore = Object.values(prediction.scores).reduce((sum, value) => sum + value, 0)
  const browserShare = totalScore > 0 ? browserScore / totalScore : 0
  const browserByRouter =
    prediction.primary === 'browser' && prediction.confidence >= CATEGORY_ROUTER_THRESHOLD.medium
  const entry = extractEntry(userInput)
  const hasEntry = entry.kind !== 'none'
  const pageOp = PAGE_OPERATION_PATTERN.test(userInput)
  const browserTask = (browserByRouter || browserShare >= CATEGORY_ROUTER_THRESHOLD.medium) && pageOp
  const reasons: string[] = []

  if (!browserTask) {
    return {
      browserTask: false,
      injectGuidance: false,
      guidanceMode: 'not_browser_task',
      entry,
      confidence: prediction.confidence,
      reasons: ['not_page_operation_intent'],
    }
  }

  const toolsAvailable = hasPageToolAccess(input.availableTools)
  if (!toolsAvailable) {
    reasons.push('page_tools_unavailable')
    return {
      browserTask: true,
      injectGuidance: false,
      guidanceMode: 'exception_tools_unavailable',
      entry,
      confidence: prediction.confidence,
      reasons,
    }
  }

  const sourceInvestigation = SOURCE_INVESTIGATION_PATTERN.test(userInput)
  const fileDependency = LOCAL_FILE_DEPENDENCY_PATTERN.test(userInput)
  const hasTaskEntry = hasEntry && !input.entryUnreachable

  if (sourceInvestigation) {
    const verification = PAGE_VERIFICATION_PATTERN.test(userInput) || hasEntry
    reasons.push('explicit_source_change_or_investigation')
    return {
      browserTask: true,
      injectGuidance: true,
      guidanceMode: verification ? 'mixed_code_and_page' : 'exception_source_investigation',
      entry,
      confidence: prediction.confidence,
      reasons,
    }
  }
  if (!hasTaskEntry) {
    reasons.push(input.entryUnreachable ? 'entry_unreachable' : 'no_accessible_entry')
    return {
      browserTask: true,
      injectGuidance: false,
      guidanceMode: 'exception_no_entry',
      entry,
      confidence: prediction.confidence,
      reasons,
    }
  }
  if (fileDependency) {
    reasons.push('page_task_depends_on_local_files')
    return {
      browserTask: true,
      injectGuidance: true,
      guidanceMode: 'mixed_code_and_page',
      entry,
      confidence: prediction.confidence,
      reasons,
    }
  }
  reasons.push(entry.kind === 'url' ? 'direct_url_entry' : 'direct_local_page_entry')
  return {
    browserTask: true,
    injectGuidance: true,
    guidanceMode: 'direct_page',
    entry,
    confidence: prediction.confidence,
    reasons,
  }
}

/** 与 prompt-context 共享同一份提示词文本，避免两处漂移。 */
export const BROWSER_EXECUTION_POLICY_TEXT = BROWSER_TASK_EXECUTION_POLICY

/** 估算新增提示词成本（字符数与粗略 token 上界：CJK 约 1 字/ token，英文约 4 字符/token）。 */
export function estimatePolicyPromptCost(text: string = BROWSER_EXECUTION_POLICY_TEXT): {
  characters: number
  estimatedTokens: number
} {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  const rest = text.length - cjk
  return {
    characters: text.length,
    estimatedTokens: cjk + Math.ceil(rest / 4),
  }
}
