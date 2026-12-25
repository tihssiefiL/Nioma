import { selectionQuoteSourceLabel, type SessionSearchResult, type TurnRecord } from '@nioma/protocol'
import type { ProjectSessionStore } from './project-session-store'
import type { SessionLog } from './session-log'
import {
  HITS_PER_SESSION,
  HITS_TOTAL_DEFAULT,
  assembleSearchResult,
  makeSnippet,
  searchTurnsFromSource,
  selectSearchSessions,
  type SessionDescriptor,
  type SessionSearchOptions,
} from './session-search-core'

export { makeSnippet }
export type { SessionSearchOptions }

/**
 * 会话检索与导出。
 *
 * 两条硬约束，来自“不能让假结论看起来像真的”：
 * 1. 只读当前分支——回退掉的轮次不在 `readTurns` 的返回值里，搜索自然也不会
 *    把它们翻出来。检索不是审计，历史全量仍留在磁盘上。
 * 2. 不索引思维链、diff 正文、附件二进制与流式碎片。搜到“模型其实没说过”
 *    的东西，比搜不到更糟。
 */

export interface SessionSearchDeps {
  store: ProjectSessionStore
  log: SessionLog
}

/** 搜索索引的最小能力面（`SearchIndexService` 结构上满足；测试可注入假实现）。 */
export interface SessionSearchIndex {
  search(input: {
    query: string
    options: SessionSearchOptions
    sessions: readonly SessionDescriptor[]
  }): Promise<SessionSearchResult | null>
  /** 日志/轮次变化（分叉等直接写盘后调用）；不传则不通知。 */
  touch?(sessionId: string): void
  /** 会话被删除：清索引行并更新成员集；不传则跳过。 */
  remove?(sessionIds: readonly string[]): void
}

export interface SessionSearchWithIndexDeps extends SessionSearchDeps {
  index?: SessionSearchIndex
}

/**
 * 搜索入口：索引可用时优先走索引，任何失败（未启用、短查询、超时、报错、
 * 返回 null）都回退到直接扫描，返回结果与 {@link searchSessions} 逐字段一致。
 *
 * 会话快照与扫描路径用同一个 `selectSearchSessions`（过滤 + updatedAt 降序），
 * 传给索引的只有元数据，不缓存标题等项目信息。
 */
export async function searchSessionsWithIndex(
  deps: SessionSearchWithIndexDeps,
  query: string,
  options: SessionSearchOptions = {},
): Promise<SessionSearchResult> {
  if (deps.index) {
    try {
      const sessions = selectSearchSessions(deps.store.listAllSessions(), options).map((session) => ({
        id: session.id,
        title: session.title,
        projectId: session.projectId,
        mode: session.mode,
      }))
      const result = await deps.index.search({ query, options, sessions })
      if (result) return result
    } catch {
      // 索引失败不影响功能：回退现有扫描。
    }
  }
  return searchSessions(deps, query, options)
}

/**
 * 在所有会话的当前分支里做大小写不敏感的子串检索。
 *
 * 刻意简单：逐文件读 JSONL、逐轮匹配。几十个会话量级完全够用；上千会话时
 * 由 P1 加密索引（SearchIndexService）提供候选，但截断、排序与片段仍共用
 * `session-search-core.ts` 的同一套纯函数，保证两条路径逐字段一致。
 */
export function searchSessions(
  deps: SessionSearchDeps,
  query: string,
  options: SessionSearchOptions = {},
): SessionSearchResult {
  const needle = query.trim().toLowerCase()
  if (!needle) return { hits: [], scanned: 0, skipped: 0, truncated: false }

  const limit = options.limit ?? HITS_TOTAL_DEFAULT
  const perSessionLimit = options.perSessionLimit ?? HITS_PER_SESSION
  const sessions = selectSearchSessions(deps.store.listAllSessions(), options)

  return assembleSearchResult(
    sessions,
    (session) => {
      let turns
      try {
        turns = deps.log.readTurns(session.id)
      } catch {
        // 一份读不动的日志不该让整次搜索失败，但必须让它可见。
        return { kind: 'skipped' as const }
      }
      const found = searchTurnsFromSource(session, turns, needle, perSessionLimit)
      return { kind: 'ok' as const, hits: found.hits, truncated: found.truncated }
    },
    { limit },
  )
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
