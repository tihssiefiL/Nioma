/**
 * Conservative, anchored inference of long-term memory candidates from a user
 * message. Only explicit remember/preference/correction statements qualify;
 * questions and ordinary task text never produce entries. Pure module: no IO,
 * no electron.
 *
 * 作用域不在这里决定：本模块只判断「这句话是不是一条可长期保存的事实」，
 * 归属哪个项目 / 会话 / 全局由 memory-scope 依据可信会话绑定推导。
 */

const MAX_TEXT_LENGTH = 120
const MIN_TEXT_LENGTH = 4

/** 单条用户消息最多保存的记忆条数（保留既有产品限制）。 */
export const MAX_INFERRED_PER_MESSAGE = 2

/** Subjects that make "我的X是Y" task-scoped chatter rather than a durable fact. */
const MINE_ZH_EXCLUDED = new Set([
  '意思',
  '想法',
  '建议',
  '问题',
  '需求',
  '担心',
  '顾虑',
  '目标',
  '计划',
  '任务',
])

function normalize(text: string): string {
  return text
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/[。.!！]+$/u, '')
    .toLowerCase()
}

function isQuestion(line: string): boolean {
  return (
    /[？?]/.test(line) ||
    /(吗|呢)\s*[。.!！]?$/u.test(line) ||
    /(多少|什么|怎么|为什么|是否|能否|可不可以)/.test(line)
  )
}

/**
 * 明确可识别的敏感凭据：API Key、访问令牌、密码、私钥、授权头、
 * 带口令的连接串、临时验证码。命中即不进入长期记忆，也不写日志。
 * 规则刻意保守：宁可漏存一条规则，也不把秘密留在磁盘上。
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  // 常见厂商前缀令牌
  /\b(?:sk|pk|rk)[-_](?:proj|ant|live|test)?[-_]?[A-Za-z0-9_-]{10,}/i,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bAIza[0-9A-Za-z_-]{20,}\b/,
  // 授权头与 Bearer 令牌
  /\bbearer\s+[A-Za-z0-9._~+/-]{12,}/i,
  /\bauthorization\s*[:=]/i,
  // PEM 私钥
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // key = value 形式的字段（password= / api_key: / token: / secret: 等）
  /(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)\s*[:=]\s*["']?[^\s"']{4,}/i,
  // 带口令的连接串：postgres://user:pass@host / mysql://...
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/i,
  // 中文语境的显式凭据词
  /(密码|口令|私钥|密钥|验证码|授权码|令牌)/u,
]

export function containsSensitiveSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text))
}

/**
 * 临时错误日志 / 工具输出的特征：堆栈帧、异常前缀。这类内容是一次性任务
 * 信息，不是长期事实。
 */
function looksLikeEphemeralLog(line: string): boolean {
  return (
    /\b(?:Traceback \(most recent call last\)|at\s+\S+\s+\(.+:\d+:\d+\)|at\s+\S+:\d+:\d+)/.test(line) ||
    /\b(?:TypeError|ReferenceError|SyntaxError|UnhandledPromiseRejection)\b/.test(line)
  )
}

interface Pattern {
  regex: RegExp
  /** When true the captured group is the memory text; otherwise the whole line. */
  capture: boolean
}

const PATTERNS: Pattern[] = [
  { regex: /^记住[：:，,\s]*(.+)$/u, capture: true },
  { regex: /^remember(?:\s+that)?[：:,\s]+(.+)$/iu, capture: true },
  { regex: /^(?:以后|今后|往后)(?:都|统一|一律|请|要)?.+$/u, capture: false },
  { regex: /^(?:始终|永远|一律|统一).+$/u, capture: false },
  { regex: /^我(?:们)?(?:主要|一直|总是|通常|习惯)?(?:用|使用).+$/u, capture: false },
  { regex: /^我的([^是]{1,16})是.+$/u, capture: false },
  { regex: /^i\s+(?:always\s+|usually\s+|prefer\s+to\s+)?(?:use|prefer)\b.+$/iu, capture: false },
  { regex: /^my\s+[a-z][a-z -]{0,23}\s+is\s+.+$/iu, capture: false },
]

/** 明确纠正旧规则的开头：「不对，…」「错了，…」「其实…」。 */
const CORRECTION_PREFIX = /^(?:不对|不是|错了|搞错了|纠正一下|更正一下|改一下|其实)[，,：:。\s]*(.+)$/u
/** 「X 改成 Y」「X 改为 Y」「X 改用 Y」「X 换成 Y」。 */
const CHANGED_TO = /^(.{2,}?)\s*(?:改成|改为|改用|换成)\s*([^，,。;；!！]+)/u
/** 没有纠正前缀时，只有这些开头才把「改成」类句子当作持久规则。 */
const DURABLE_STARTER = /^(?:以后|今后|往后|记住|始终|永远|统一|一律)/u

function candidateFor(line: string): string | null {
  for (const pattern of PATTERNS) {
    const match = pattern.regex.exec(line)
    if (!match) continue

    // "我的意思是…" / "我的需求是…" are task chatter, not durable facts.
    if (pattern.capture === false && line.startsWith('我的')) {
      const subject = /^我的([^是]{1,16})是/.exec(line)?.[1]
      if (subject && MINE_ZH_EXCLUDED.has(subject)) return null
    }

    const raw = pattern.capture ? (match[1] ?? '') : line
    const text = raw.trim().replace(/\s+/g, ' ').replace(/[。.!！]+$/u, '')
    if (text.length < MIN_TEXT_LENGTH || text.length > MAX_TEXT_LENGTH) return null
    return text
  }
  return null
}

/**
 * 用户纠正旧规则时产生的新规则文本。
 *
 * 只在两种情况下成立：句子以纠正词开头（「不对，…」），或以「以后/记住…」这类
 * 持久化开头并包含「改成/改为/改用/换成」。普通对话里的「把它改成红色」不会被
 * 当作记忆。
 */
function correctionCandidate(line: string): string | null {
  const prefixed = CORRECTION_PREFIX.exec(line)
  const body0 = prefixed ? (prefixed[1] ?? '').trim() : line
  if (!prefixed && !DURABLE_STARTER.test(line)) return null

  const changed = CHANGED_TO.exec(body0)
  let body = body0
  if (changed) {
    const [, subject = '', value = ''] = changed
    const cleanedValue = value.trim().replace(/^(?:使用|用)\s*/u, '')
    body = `${subject.trim()} 使用 ${cleanedValue.trim()}`
  } else if (prefixed) {
    // 没有「改成」结构时，只接受明确像规则或偏好的句子。
    if (!/(使用|用|采用|偏好|习惯|规则|约定|应该|不要再)/u.test(body0)) return null
  }

  const text = body.trim().replace(/\s+/g, ' ').replace(/[。.!！]+$/u, '')
  if (text.length < MIN_TEXT_LENGTH || text.length > MAX_TEXT_LENGTH) return null
  return text
}

const NEGATION_STOPWORDS = new Set(['了', '它', '这个', '那个', '这样', '那样', '这些', '那些'])
/** 否定词后紧跟这些字时，抓到的是句子成分（「不要再在这个项目里…」），不是被否定的取值。 */
const NEGATION_BAD_PREFIX = /^(?:在|把|这|那|它|该|此|一些|任何)/u
const NEGATION_PATTERN =
  /(?:不再|不要|别|不用|停止|取消)\s*(?:再)?\s*(?:使用|用|采用|选)?\s*([A-Za-z0-9][\w./+-]*|[\u4e00-\u9fa5]{2,8})/gu

/**
 * 把一条消息切成互相独立的语句（行、句号、分号、换行）。
 *
 * 作用域与纠正只能按语句分别判断：整段消息里出现一次「所有项目」，
 * 不能把同一条消息里的其他规则也变成全局记忆（P0-2），
 * 一句里的否定词也不能删掉另一句对应的记忆。
 */
export function splitMemoryStatements(input: string): string[] {
  return input
    .split(/[\r\n；;。]+/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

function negatedTermsInStatement(statement: string): string[] {
  const terms: string[] = []
  for (const match of statement.matchAll(NEGATION_PATTERN)) {
    const term = (match[1] ?? '').trim()
    if (term.length < 2 || NEGATION_STOPWORDS.has(term) || NEGATION_BAD_PREFIX.test(term)) continue
    if (containsSensitiveSecret(term)) continue
    terms.push(term)
  }
  return [...new Set(terms)]
}

/**
 * 用户在同一条消息里明确否定的旧取值，例如「不再用 Bun」「别用 pnpm」。
 * 只用于定位被纠正的旧条目，不参与候选生成。
 */
export function negatedTerms(input: string): string[] {
  const terms: string[] = []
  for (const statement of splitMemoryStatements(input)) {
    if (isQuestion(statement)) continue
    terms.push(...negatedTermsInStatement(statement))
  }
  return [...new Set(terms)]
}

/** 一句用户消息的结构化解析结果：候选文本、否定目标、是否为纠正、是否含敏感信息。 */
export interface ParsedMemoryStatement {
  /** 原始语句（行 / 分句）。 */
  raw: string
  /** 该句提取出的新规则文本；null 表示没有可保存的新规则。 */
  candidate: string | null
  /** 该句否定掉的旧取值（只来自本句）；含敏感信息时为空。 */
  negated: string[]
  /** 是否为显式纠正语句（纠正前缀或带持久化开头的「改成/改用」）。 */
  correction: boolean
  /** 整句是否含敏感凭据：含敏感内容的句子既不保存也不据此改动记忆。 */
  sensitive: boolean
}

/**
 * 逐句解析用户消息，作为自动推断的唯一入口。
 *
 * 每条语句分别保留自己的候选、否定目标与纠正语义，后续由 memory-scope
 * 逐条判断作用域、逐条去重、逐条纠正，避免一条候选的作用域/否定影响另一条。
 */
export function parseMemoryStatements(input: string): ParsedMemoryStatement[] {
  const statements: ParsedMemoryStatement[] = []
  for (const raw of splitMemoryStatements(input)) {
    if (isQuestion(raw) || looksLikeEphemeralLog(raw)) continue
    const correctionText = correctionCandidate(raw)
    const candidate = candidateFor(raw) ?? correctionText
    const negated = negatedTermsInStatement(raw)
    if (!candidate && negated.length === 0) continue
    const sensitive = containsSensitiveSecret(raw)
    statements.push({
      raw,
      candidate: sensitive ? null : candidate,
      negated: sensitive ? [] : negated,
      correction: correctionText !== null,
      sensitive,
    })
  }
  return statements
}

/**
 * Extract up to MAX_INFERRED_PER_MESSAGE durable-fact candidates from a user message,
 * deduplicated (normalized) against existing memory texts and each other.
 *
 * `existingTexts` 必须是**同一目标作用域**内已有的条目文本：另一个项目的
 * 同文记忆不能阻止当前项目保存自己的规则。
 */
export function inferMemories(input: string, existingTexts: readonly string[]): string[] {
  const seen = new Set(existingTexts.map(normalize))
  const accepted: string[] = []

  for (const statement of parseMemoryStatements(input)) {
    if (accepted.length >= MAX_INFERRED_PER_MESSAGE) break
    if (!statement.candidate) continue
    const key = normalize(statement.candidate)
    if (seen.has(key)) continue
    seen.add(key)
    accepted.push(statement.candidate)
  }

  return accepted
}
