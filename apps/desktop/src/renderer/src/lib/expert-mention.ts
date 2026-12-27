/**
 * `#专家` 单轮引用。
 *
 * 与文件的 `@` 引用分开：`@` 只表示路径，`#` 只表示「这一轮请这位专家给建议」。
 * 匹配按当前专家名做，取正文里**最早出现**的那个 `#`；同位置优先更长的名字，
 * 避免「前端专家」抢走「前端与交互专家」。
 *
 * 匹配不到（专家被删或改名）时返回 null：调用方按普通消息发送，不言失败。
 */
export interface ExpertLike {
  id: string
  name: string
}

export interface ResolvedExpertMention {
  id: string
  name: string
}

export function resolveExpertMention(
  text: string,
  experts: readonly ExpertLike[],
): ResolvedExpertMention | null {
  if (!text || experts.length === 0) return null
  const candidates = experts
    .filter((expert) => expert.name.trim().length > 0)
    .map((expert) => ({ expert, token: `#${expert.name}` }))
    .sort((a, b) => b.token.length - a.token.length)

  let best: { index: number; expert: ExpertLike } | null = null
  for (const { expert, token } of candidates) {
    const index = text.indexOf(token)
    if (index < 0) continue
    if (!best || index < best.index) best = { index, expert }
  }
  return best ? { id: best.expert.id, name: best.expert.name } : null
}


/**
 * 光标前是否正处于一个 `#` token。
 *
 * 只在行首或空白后触发，避免把 `a#b`、URL 里的 `#` 当成引用；
 * `at` 是 `#` 在正文里的下标，供替换使用。
 */
const EXPERT_SCAN_WINDOW = 256

export function activeExpertQuery(
  text: string,
  caret: number,
): { query: string; at: number } | null {
  if (caret <= 0 || caret > text.length) return null
  const windowStart = Math.max(0, caret - EXPERT_SCAN_WINDOW)
  const before = text.slice(windowStart, caret)
  const match = /(?:^|\s)#([^\s#]*)$/.exec(before)
  if (!match) return null
  const query = match[1] ?? ''
  if (query.length >= EXPERT_SCAN_WINDOW) return null
  return { query, at: caret - query.length - 1 }
}
