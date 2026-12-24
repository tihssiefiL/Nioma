import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtom, useAtomValue, useSetAtom } from 'jotai'
import type { SessionSearchHit, SessionSearchResult } from '@nioma/protocol'
import { activeSessionIdAtom, modeAtom } from '../atoms/session-atoms'
import { activeProjectIdAtom } from '../atoms/project-atoms'
import { focusTurnAtom, searchOpenAtom, searchQuerySeedAtom } from '../atoms/ui-atoms'
import { Input, Modal } from '../ui'

const FIELD_LABEL: Record<SessionSearchHit['field'], string> = {
  user: '你的提问',
  assistant: '回复',
  tool: '工具输出',
}

/** 输入停顿后再查：每次按键都扫一遍全部会话没有必要。 */
const SEARCH_DEBOUNCE_MS = 180

/**
 * 会话检索弹层。
 *
 * 只展示有界片段，点开才读完整轮次：搜索结果的作用是“找到并跳过去”，不是把
 * 历史整段搬进当前上下文。检索范围（当前分支、不含思维链与 diff）写在页脚，
 * 免得用户以为“搜不到就是没说过”。
 */
export function SearchDialog(): React.JSX.Element | null {
  const [open, setOpen] = useAtom(searchOpenAtom)
  const searchSeed = useAtomValue(searchQuerySeedAtom)
  const setSearchSeed = useSetAtom(searchQuerySeedAtom)
  const setActiveId = useSetAtom(activeSessionIdAtom)
  const setMode = useSetAtom(modeAtom)
  const setActiveProject = useSetAtom(activeProjectIdAtom)
  const setFocusTurn = useSetAtom(focusTurnAtom)
  const [moreRounds, setMoreRounds] = useState(0)
  const [query, setQuery] = useState('')
  const [result, setResult] = useState<SessionSearchResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [active, setActive] = useState(0)
  const inputRef = useRef<HTMLInputElement | null>(null)
  // 用 ref 读取种子：清空种子会触发重渲染，不应让打开弹层的初始化 effect 再跑一遍。
  const seedRef = useRef(searchSeed)
  seedRef.current = searchSeed

  useEffect(() => {
    if (!open) return
    const seed = seedRef.current ?? ''
    setQuery(seed)
    setResult(null)
    setActive(0)
    setMoreRounds(0)
    if (seedRef.current !== null) setSearchSeed(null)
    // 弹层出现后直接可输入，不用再点一下输入框。
    const timer = window.setTimeout(() => inputRef.current?.focus(), 30)
    return () => window.clearTimeout(timer)
  }, [open, setSearchSeed])

  useEffect(() => {
    const needle = query.trim()
    if (!needle) {
      setResult(null)
      return
    }

    let cancelled = false
    setBusy(true)
    const timer = window.setTimeout(() => {
      void window.nioma.session
        .search({
          query: needle,
          limit: 60 + moreRounds * 60,
          perSessionLimit: 5 + moreRounds * 5,
        })
        .then((found) => {
          if (cancelled) return
          setResult(found)
          setActive(0)
        })
        .catch(() => {
          if (!cancelled) setResult({ hits: [], scanned: 0, skipped: 0, truncated: false })
        })
        .finally(() => {
          if (!cancelled) setBusy(false)
        })
    }, SEARCH_DEBOUNCE_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
      setBusy(false)
    }
  }, [query, moreRounds])

  const hits = result?.hits ?? []

  function pick(hit: SessionSearchHit): void {
    // 同步切换标签、项目与会话：只改 activeId 会被 SessionList 的作用域兜底
    // 立即拉回原项目，跨项目结果点了又跳回原会话。
    // A3 起标签由会话范围决定：general 在 Chat 标签，项目会话在 Agent 标签。
    const general = (hit.scope ?? (hit.mode === 'chat' ? 'general' : 'project')) === 'general'
    setMode(general ? 'chat' : 'agent')
    // 通用会话不绑定项目：切到它不把 Agent 标签选中的项目搅掉。
    if (!general && hit.projectId) setActiveProject(hit.projectId)
    setActiveId(hit.sessionId)
    setFocusTurn(hit.turnId)
    setOpen(false)
  }

  const footer = useMemo(() => {
    if (!result) return '输入关键词开始搜索：范围是当前分支的提问、回复与工具输出。'
    const parts = [`命中 ${hits.length} 条`, `扫描 ${result.scanned} 个会话`]
    if (result.skipped > 0) parts.push(`${result.skipped} 个会话读不动已跳过`)
    if (result.truncated) parts.push('还有更多结果未显示')
    return parts.join(' · ')
  }, [hits.length, result])

  return (
    <Modal
      open={open}
      onClose={() => setOpen(false)}
      title="搜索对话"
      description="只搜当前分支；不含思维链、diff 全文与附件内容。"
      size="lg"
      footer={
        <span className="muted search-footer">
          {footer}
          {result?.truncated ? (
            <button
              type="button"
              className="ghost search-more"
              onClick={() => setMoreRounds((round) => round + 1)}
            >
              显示更多
            </button>
          ) : null}
        </span>
      }
    >
      <div className="search-dialog">
        <Input
          ref={inputRef}
          value={query}
          placeholder="搜点什么：报错信息、文件名、某次结论…"
          aria-label="搜索关键词"
          onChange={(value) => setQuery(value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' && hits.length > 0) {
              event.preventDefault()
              setActive((current) => Math.min(hits.length - 1, current + 1))
            } else if (event.key === 'ArrowUp' && hits.length > 0) {
              event.preventDefault()
              setActive((current) => Math.max(0, current - 1))
            } else if (event.key === 'Enter' && hits[active]) {
              event.preventDefault()
              pick(hits[active]!)
            }
          }}
        />

        {busy && hits.length === 0 ? <p className="muted">正在搜索…</p> : null}
        {!busy && query.trim() && hits.length === 0 ? (
          <p className="muted">没有匹配。可以换个说法，或确认那段内容没有被回退掉。</p>
        ) : null}

        {hits.length > 0 ? (
          <ul className="search-results">
            {hits.map((hit, index) => (
              <li key={`${hit.sessionId}-${hit.turnId}-${hit.field}-${index}`}>
                <button
                  type="button"
                  className={`search-hit${index === active ? ' active' : ''}`}
                  onClick={() => pick(hit)}
                  onMouseEnter={() => setActive(index)}
                >
                  <span className="search-hit-head">
                    <span className="search-hit-title">{hit.sessionTitle || '未命名会话'}</span>
                    <span className="muted">
                      第 {hit.turnNumber} 轮 · {FIELD_LABEL[hit.field]}
                    </span>
                  </span>
                  <span className="search-hit-snippet">
                    {hit.snippet.slice(0, hit.matchStart)}
                    <mark>{hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength)}</mark>
                    {hit.snippet.slice(hit.matchStart + hit.matchLength)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Modal>
  )
}
