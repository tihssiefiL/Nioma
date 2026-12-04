/**
 * Conservative, anchored inference of long-term memory candidates from a user
 * message. Only explicit remember/preference statements qualify; questions and
 * ordinary task text never produce entries. Pure module: no IO, no electron.
 */

const MAX_PER_MESSAGE = 2
const MAX_TEXT_LENGTH = 120
const MIN_TEXT_LENGTH = 4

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
 * Extract up to MAX_PER_MESSAGE durable-fact candidates from a user message,
 * deduplicated (normalized) against existing memory texts and each other.
 */
export function inferMemories(input: string, existingTexts: readonly string[]): string[] {
  const seen = new Set(existingTexts.map(normalize))
  const accepted: string[] = []

  for (const rawLine of input.split(/\r?\n/)) {
    if (accepted.length >= MAX_PER_MESSAGE) break
    const line = rawLine.trim()
    if (!line || isQuestion(line)) continue

    const candidate = candidateFor(line)
    if (!candidate) continue

    const key = normalize(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    accepted.push(candidate)
  }

  return accepted
}