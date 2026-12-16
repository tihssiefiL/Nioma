import {
  selectionQuoteSourceLabel,
  type SearchField,
  type SessionInfo,
  type SessionSearchHit,
  type SessionSearchResult,
  type TurnRecord,
} from '@nioma/protocol'
import type { ProjectSessionStore } from './project-session-store'
import type { SessionLog } from './session-log'

/**
 * 会话检索与导出。
 *
 * 两条硬约束，来自“不能让假结论看起来像真的”：
 * 1. 只读当前分支——回退掉的轮次不在 `readTurns` 的返回值里，搜索自然也不会
 *    把它们翻出来。检索不是审计，历史全量仍留在磁盘上。
 * 2. 不索引思维链、diff 正文、附件二进制与流式碎片。搜到“模型其实没说过”
 *    的东西，比搜不到更糟。
 */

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

export interface SessionSearchDeps {
  store: ProjectSessionStore
  log: SessionLog
}

/** 每个会话最多贡献几条命中：再多也是同一个结论反复出现。 */
const HITS_PER_SESSION = 5
const HITS_TOTAL_DEFAULT = 60
/** 片段两侧各保留的字符数。 */
const SNIPPET_RADIUS = 48
/** 工具输出只搜前这么多字符：一段 `ls` 或测试日志的尾部没有检索价值。 */
const TOOL_SCAN_CHARS = 4_000

/**
 * 在所有会话的当前分支里做大小写不敏感的子串检索。
 *
 * 刻意简单：逐文件读 JSONL、逐轮匹配。几十个会话量级完全够用；上千会话时
 * 再评估索引，而不是现在就引入一套需要同步维护的 FTS。
 */
export function searchSessions(
  deps: SessionSearchDeps,
  query: string,
  options: SessionSearchOptions = {},
): SessionSearchResult {
  const needle = query.trim().toLowerCase()
  const limit = options.limit ?? HITS_TOTAL_DEFAULT
  const perSessionLimit = options.perSessionLimit ?? HITS_PER_SESSION
  if (!needle) return { hits: [], scanned: 0, skipped: 0, truncated: false }

  const sessions = deps.store
    .listAllSessions()
    .filter((session) => !options.mode || session.mode === options.mode)
    .filter((session) => !options.projectId || session.projectId === options.projectId)
    .sort((a, b) => b.updatedAt - a.updatedAt)

  const hits: SessionSearchHit[] = []
  let scanned = 0
  let skipped = 0
  let truncated = false

  for (const session of sessions) {
    if (hits.length >= limit) {
      truncated = true
      break
    }

    let turns: TurnRecord[]
    try {
      turns = deps.log.readTurns(session.id)
    } catch {
      // 一份读不动的日志不该让整次搜索失败，但必须让它可见。
      skipped += 1
      continue
    }
    scanned += 1

    const found = searchTurns(session, turns, needle, perSessionLimit)
    if (found.truncated) truncated = true
    for (const hit of found.hits) {
      if (hits.length >= limit) {
        truncated = true
        break
      }
      hits.push(hit)
    }
  }

  return { hits, scanned, skipped, truncated }
}

/** 单会话匹配：用户输入、最终回答、工具输出的前若干字符。 */
function searchTurns(
  session: SessionInfo,
  turns: readonly TurnRecord[],
  needle: string,
  max: number,
): { hits: SessionSearchHit[]; truncated: boolean } {
  const hits: SessionSearchHit[] = []
  let truncated = false

  outer: for (const [index, turn] of turns.entries()) {
    const candidates: Array<{ field: SearchField; text: string }> = [
      { field: 'user', text: turn.input },
      { field: 'assistant', text: turn.text },
      ...turn.steps.flatMap((step) =>
        typeof step.output === 'string' && step.output
          ? [{ field: 'tool' as const, text: step.output.slice(0, TOOL_SCAN_CHARS) }]
          : [],
      ),
    ]

    for (const candidate of candidates) {
      const at = candidate.text.toLowerCase().indexOf(needle)
      if (at < 0) continue
      if (hits.length >= max) {
        // 已经达到单会话上限，且还有下一条命中：如实标记截断。
        truncated = true
        break outer
      }
      const { snippet, matchStart } = makeSnippet(candidate.text, at, needle.length)
      hits.push({
        sessionId: session.id,
        sessionTitle: session.title,
        projectId: session.projectId,
        mode: session.mode,
        turnId: turn.id,
        field: candidate.field,
        snippet,
        matchStart,
        matchLength: needle.length,
        turnNumber: index + 1,
      })
      // 一条轮次里用户和回答都命中时，先报用户那句：提问比回答更能定位话题。
      break
    }
  }

  return { hits, truncated }
}

/** 折叠空白后截取匹配点附近的上下文，并换算出片段内的高亮位置。 */
export function makeSnippet(
  text: string,
  index: number,
  length: number,
  radius = SNIPPET_RADIUS,
): { snippet: string; matchStart: number } {
  const flat = text.replace(/\s+/g, ' ')
  // 折叠空白会改变坐标，所以按折叠前的窗口重新定位：先取窗口再折叠。
  const start = Math.max(0, index - radius)
  const end = Math.min(text.length, index + length + radius)
  const raw = text.slice(start, end)
  const snippet = `${start > 0 ? '…' : ''}${raw.replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`

  // 窗口内部被折叠的空白会让位置前移，用原文前缀单独计算一次。
  const prefix = text.slice(start, index).replace(/\s+/g, ' ')
  const matchStart = (start > 0 ? 1 : 0) + prefix.length
  void flat
  return { snippet, matchStart }
}

/**
 * 导出为 Markdown。
 *
 * 明确写出范围：只含当前分支的对话与改动摘要，不含思维链、diff 全文与附件
 * 内容。用户拿到文件后应该能自己判断“这份导出缺什么”。
 */
export function exportSessionMarkdown(deps: SessionSearchDeps, sessionId: string): string {
  const session = deps.store.getSession(sessionId)
  if (!session) throw new Error('会话不存在，请刷新会话列表')
  const project = session.projectId ? deps.store.getProject(session.projectId) : undefined
  const turns = deps.log.readTurns(sessionId)

  const lines: string[] = [
    `# ${session.title || '未命名会话'}`,
    '',
    `- 导出时间：${new Date().toLocaleString('zh-CN')}`,
    `- 模式：${session.mode === 'agent' ? 'Agent（可读写项目）' : 'Chat（纯对话）'}`,
    ...(project ? [`- 项目：${project.name}（${project.root}）`] : []),
    `- 模型：${session.modelId || '未记录'}`,
    `- 轮次：${turns.length}`,
    '',
    '> 范围：当前分支的对话与改动摘要。不含思维链、diff 全文、附件内容；',
    '> 已回退或分叉出去的轮次不在其中。文件在本地生成，不会上传。',
    '',
  ]

  for (const [index, turn] of turns.entries()) {
    const at = new Date(turn.startedAt).toLocaleString('zh-CN')
    lines.push(`## 第 ${index + 1} 轮 · ${at} · ${statusLabel(turn.status)}`, '')
    lines.push('**你**', '')
    for (const [quoteIndex, quoted] of (turn.quotes ?? []).entries()) {
      lines.push(`> **引用 ${quoteIndex + 1} · ${selectionQuoteSourceLabel(quoted)}**`)
      lines.push(...quote(quoted.text))
      lines.push('')
    }
    lines.push(...quote(turn.input))
    lines.push('')
    lines.push('**Nioma**', '')
    lines.push(turn.text.trim() || '（这一轮没有产出文字）', '')

    if (turn.changes.length > 0) {
      lines.push(`**改动（${turn.changes.length} 个文件）**`, '')
      for (const change of turn.changes) {
        lines.push(
          `- \`${change.path}\` +${change.added}/-${change.removed}${change.reverted ? '（已撤销）' : ''}`,
        )
      }
      lines.push('')
    }

    if (turn.deliverables && turn.deliverables.length > 0) {
      lines.push('**交付**', '')
      for (const item of turn.deliverables) {
        lines.push(`- \`${item.path}\`${item.note ? `：${item.note}` : ''}`)
      }
      lines.push('')
    }

    if (turn.interactions && turn.interactions.length > 0) {
      lines.push('**交互**', '')
      for (const item of turn.interactions) {
        const what =
          item.kind === 'plan'
            ? `${item.verdict === 'approved' ? '批准' : '未批准'}方案${item.plan?.goal ? `：${item.plan.goal}` : ''}`
            : item.kind === 'approval'
              ? `${item.verdict === 'approved' ? '批准' : '拒绝'} · ${item.ruleTitle ?? item.tool ?? '命令'}`
              : item.verdict === 'answered'
                ? '回答问题'
                : '问题未答'
        lines.push(`- ${what}`)
        // 提问要把“问了什么、答了什么”一起带出去：只写“已回答”，导出里就
        // 看不到用户的选择，而复盘时恰恰要读这个。
        for (const answer of item.answers ?? []) {
          const picked = answer.picks.length > 0 ? answer.picks.join('、') : '（未选择）'
          lines.push(`  - 问：${answer.header || answer.question} → 答：${picked}`)
        }
      }
      lines.push('')
    }
  }

  lines.push('---', '', '导出自 Nioma · 本地生成，未上传。')
  return lines.join('\n')
}

function quote(text: string): string[] {
  const trimmed = text.trim()
  if (!trimmed) return ['>（空）']
  return trimmed.split('\n').map((line) => `> ${line}`)
}

function statusLabel(status: TurnRecord['status']): string {
  return status === 'done'
    ? '完成'
    : status === 'stopped'
      ? '已停止'
      : status === 'failed'
        ? '失败'
        : '中断'
}

/**
 * 导出为 JSON。
 *
 * 与 Markdown 不同，这里保留完整的 TurnRecord（含 diff 与交互快照），因为
 * JSON 的用途是备份或外部处理，截断字段会让它失去价值。体积由界面提示。
 */
export function exportSessionJson(deps: SessionSearchDeps, sessionId: string): string {
  const session = deps.store.getSession(sessionId)
  if (!session) throw new Error('会话不存在，请刷新会话列表')
  const turns = deps.log.readTurns(sessionId)
  return JSON.stringify(
    {
      formatVersion: 1,
      exportedAt: new Date().toISOString(),
      session: {
        id: session.id,
        title: session.title,
        mode: session.mode,
        projectId: session.projectId,
        modelId: session.modelId,
      },
      // 当前分支的完整轮次；已回退的轮次不在这里。
      turns,
    },
    null,
    2,
  )
}
