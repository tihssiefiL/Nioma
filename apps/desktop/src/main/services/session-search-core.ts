import type {
  SearchField,
  SessionInfo,
  SessionMode,
  SessionSearchHit,
  SessionSearchResult,
  TurnRecord,
} from '@nioma/protocol'

/**
 * 会话检索的共享纯函数（扫描路径与索引路径共用）。
 *
 * 语义约束：当前分支、只搜 `input` / `text` / `steps[].output` 截断 4000、
 * 每轮最多一条命中（按候选顺序取首字段）、单会话与总命中上限与截断判定、
 * 片段与高亮位置。索引路径只负责产出候选，命中组装与截断循环必须走这里，
 * 否则差分测试迟早会漂。
 */

export const HITS_PER_SESSION = 5
export const HITS_TOTAL_DEFAULT = 60
/** 片段两侧各保留的字符数。 */
export const SNIPPET_RADIUS = 48
/** 工具输出只搜前这么多字符：一段 `ls` 或测试日志的尾部没有检索价值。 */
export const TOOL_SCAN_CHARS = 4_000

export interface SessionSearchOptions {
  /** 只搜这个项目；不传表示全部。 */
  projectId?: string
  /** 只搜这个模式；不传表示两者都搜。 */
  mode?: 'agent' | 'chat'
  /** 总命中上限，默认 60。 */
  limit?: number
  /** 每个会话的命中上限，默认 5。 */
  perSessionLimit?: number
}

/** 查询时由主进程快照传入的会话身份；索引不缓存标题等项目元数据。 */
export interface SessionDescriptor {
  id: string
  title: string
  projectId: string
  mode: SessionMode
}

export interface TurnCandidate {
  field: SearchField
  /** 候选在轮次内的顺序：0=user，1=assistant，2+stepIndex=tool。 */
  fieldRank: number
  text: string
}

/** 一轮的可检索候选，顺序与扫描实现完全一致。 */
export function extractTurnCandidates(turn: TurnRecord): TurnCandidate[] {
  return [
    { field: 'user', fieldRank: 0, text: turn.input },
    { field: 'assistant', fieldRank: 1, text: turn.text },
    ...turn.steps.flatMap((step, stepIndex) =>
      typeof step.output === 'string' && step.output
        ? [
            {
              field: 'tool' as const,
              fieldRank: 2 + stepIndex,
              text: step.output.slice(0, TOOL_SCAN_CHARS),
            },
          ]
        : [],
    ),
  ]
}

/** 折叠空白后截取匹配点附近的上下文，并换算出片段内的高亮位置。 */
export function makeSnippet(
  text: string,
  index: number,
  length: number,
  radius = SNIPPET_RADIUS,
): { snippet: string; matchStart: number } {
  // 折叠空白会改变坐标，所以按折叠前的窗口重新定位：先取窗口再折叠。
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + length + radius)
  const raw = text.slice(start, end)
  const snippet = `${start > 0 ? '…' : ''}${raw.replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`

  // 窗口内部被折叠的空白会让位置前移，用原文前缀单独计算一次。
  const prefix = text.slice(start, index).replace(/\s+/g, ' ')
  const matchStart = (start > 0 ? 1 : 0) + prefix.length
  return { snippet, matchStart }
}

export interface SearchHitInput {
  session: SessionDescriptor
  turnId: string
  turnNumber: number
  field: SearchField
  snippet: string
  matchStart: number
  matchLength: number
}

/** 命中条目组装：元数据始终来自查询时的会话快照，不来自索引。 */
export function buildSearchHit(input: SearchHitInput): SessionSearchHit {
  return {
    sessionId: input.session.id,
    sessionTitle: input.session.title,
    projectId: input.session.projectId,
    mode: input.session.mode,
    turnId: input.turnId,
    field: input.field,
    snippet: input.snippet,
    matchStart: input.matchStart,
    matchLength: input.matchLength,
    turnNumber: input.turnNumber,
  }
}

export interface SessionTurnsSearchResult {
  hits: SessionSearchHit[]
  truncated: boolean
}

/**
 * 单会话直接扫描：用户输入、最终回答、工具输出的前若干字符。
 *
 * 每轮最多一条命中：按候选顺序（user → assistant → 各 step 输出）找到第一
 * 个包含 needle 的候选；已有 `max` 条命中且还有下一条时标记截断。
 */
export function searchTurnsFromSource(
  session: SessionDescriptor,
  turns: readonly TurnRecord[],
  needle: string,
  max: number,
): SessionTurnsSearchResult {
  const hits: SessionSearchHit[] = []
  let truncated = false

  outer: for (const [index, turn] of turns.entries()) {
    for (const candidate of extractTurnCandidates(turn)) {
      const at = candidate.text.toLowerCase().indexOf(needle)
      if (at < 0) continue
      if (hits.length >= max) {
        // 已经达到单会话上限，且还有下一条命中：如实标记截断。
        truncated = true
        break outer
      }
      const { snippet, matchStart } = makeSnippet(candidate.text, at, needle.length)
      hits.push(
        buildSearchHit({
          session,
          turnId: turn.id,
          turnNumber: index + 1,
          field: candidate.field,
          snippet,
          matchStart,
          matchLength: needle.length,
        }),
      )
      // 一条轮次里用户和回答都命中时，先报用户那句：提问比回答更能定位话题。
      break
    }
  }

  return { hits, truncated }
}

export type SessionSearchOutcome =
  | { kind: 'skipped' }
  | { kind: 'ok'; hits: SessionSearchHit[]; truncated: boolean }

/**
 * 结果拼装：精确复刻 `searchSessions` 的外层循环（会话顺序、scanned / skipped、
 * 总上限与截断传播）。scan 与 index 两种 provider 共用这一份循环，保证同一
 * 会话集合下 `SessionSearchResult` 逐字段一致。
 */
export function assembleSearchResult<T>(
  sessions: readonly T[],
  getOutcome: (session: T) => SessionSearchOutcome,
  options: { limit?: number } = {},
): SessionSearchResult {
  const limit = options.limit ?? HITS_TOTAL_DEFAULT
  const hits: SessionSearchHit[] = []
  let scanned = 0
  let skipped = 0
  let truncated = false

  for (const session of sessions) {
    if (hits.length >= limit) {
      truncated = true
      break
    }

    const outcome = getOutcome(session)
    if (outcome.kind === 'skipped') {
      // 一份读不动的日志不该让整次搜索失败，但必须让它可见。
      skipped += 1
      continue
    }
    scanned += 1

    if (outcome.truncated) truncated = true
    for (const hit of outcome.hits) {
      if (hits.length >= limit) {
        truncated = true
        break
      }
      hits.push(hit)
    }
  }

  return { hits, scanned, skipped, truncated }
}

/** 与 `searchSessions` 完全一致的会话过滤与排序（稳定排序，沿用 `updatedAt` 降序）。 */
export function selectSearchSessions(
  sessions: readonly SessionInfo[],
  options: Pick<SessionSearchOptions, 'projectId' | 'mode'> = {},
): SessionInfo[] {
  return sessions
    .filter((session) => !options.mode || session.mode === options.mode)
    .filter((session) => !options.projectId || session.projectId === options.projectId)
    .sort((a, b) => b.updatedAt - a.updatedAt)
}
