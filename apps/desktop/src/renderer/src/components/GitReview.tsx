import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { GitFileDiff, GitHunkInput } from '@nioma/protocol'
import { Button } from '../ui'
import { detectLanguage, highlightSyntax } from '../lib/syntax-highlight'

interface Line {
  kind: 'add' | 'del' | 'context' | 'meta'
  text: string
  range?: [number, number]
  hunk?: number
  before?: number
  after?: number
}

export function reviewRows(patch: string, split: boolean): Line[][] {
  const rows: Line[][] = []
  let hunk = 0
  let before = 0
  let after = 0
  let inHunk = false
  let removed: Line[] = []
  let added: Line[] = []
  function flush(): void {
    for (let i = 0; i < Math.min(removed.length, added.length); i++) {
      const a = removed[i]!
      const b = added[i]!
      let start = 0
      let end = 0
      const limit = Math.min(a.text.length, b.text.length)
      while (start < limit && a.text[start] === b.text[start]) start++
      while (end < limit - start && a.text.at(-1 - end) === b.text.at(-1 - end)) end++
      if (start || end) {
        a.range = [start, a.text.length - end]
        b.range = [start, b.text.length - end]
      }
    }
    if (!split) {
      for (const line of removed) rows.push([line])
      for (const line of added) rows.push([line])
    } else for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      rows.push([removed[i] ?? blank, added[i] ?? blank])
    }
    removed = []
    added = []
  }
  const blank: Line = { kind: 'context', text: '' }
  for (const raw of patch.split('\n')) {
    if (!raw) continue
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (header) {
      before = Number(header[1])
      after = Number(header[2])
      inHunk = true
    }
    if (raw.startsWith('diff --git ')) inHunk = false
    const text = raw.slice(1)
    if (inHunk && raw.startsWith('-')) {
      const line: Line = { kind: 'del', text, before: before++ }
      if (added.length) flush()
      removed.push(line)
    } else if (inHunk && raw.startsWith('+')) {
      const line: Line = { kind: 'add', text, after: after++ }
      added.push(line)
    } else {
      flush()
      if (inHunk && raw.startsWith(' ')) {
        const line: Line = { kind: 'context', text, before: before++, after: after++ }
        rows.push(split ? [line, line] : [line])
      } else rows.push([{ kind: 'meta', text: raw, hunk: header ? hunk++ : undefined }])
    }
  }
  flush()
  return rows
}

/** 审阅区最多渲染的行数；热力条只覆盖实际渲染出来的这部分。 */
const MAX_REVIEW_ROWS = 2000

export interface HeatCell {
  /** 起点与高度按总行数归一化到 0–1，竖条里直接换算成百分比定位。 */
  top: number
  height: number
  kind: 'add' | 'del' | 'both'
}

/**
 * 把审阅行压成热力条上的色块：只留新增/删除，连续同类的行合并成一块。
 * 左右对比时同一行常同时有删和增，记为 both 用双色表示。
 */
export function reviewHeatCells(rows: readonly (readonly Line[])[]): HeatCell[] {
  const total = rows.length
  if (!total) return []
  const kindOf = (row: readonly Line[]): HeatCell['kind'] | null => {
    let add = false
    let del = false
    for (const line of row) {
      if (line.kind === 'add') add = true
      else if (line.kind === 'del') del = true
    }
    return add && del ? 'both' : add ? 'add' : del ? 'del' : null
  }
  const cells: HeatCell[] = []
  let start = 0
  let kind = kindOf(rows[0]!)
  for (let index = 1; index <= total; index++) {
    const next = index < total ? kindOf(rows[index]!) : null
    if (next === kind) continue
    if (kind) cells.push({ top: start / total, height: (index - start) / total, kind })
    start = index
    kind = next
  }
  return cells
}

const HeatCells = memo(function HeatCells({ cells }: { cells: readonly HeatCell[] }): React.JSX.Element {
  return <>{cells.map((cell, index) => (
    <span key={index} aria-hidden="true" className={`review-heat-cell is-${cell.kind}`}
      style={{ top: `${cell.top * 100}%`, height: `${cell.height * 100}%` }} />
  ))}</>
})

interface HeatBarProps {
  cells: readonly HeatCell[]
  /** 当前审阅行数；它变化时重新量一次滚动区高度。 */
  rows: number
  scrollerRef: RefObject<HTMLDivElement | null>
}

/**
 * 改动位置热力条：按行占比标出新增（绿）/删除（红）色块，并叠一层当前可视区窗口。
 * 指针按下或拖动跳转到对应位置；键盘方向键、PageUp/PageDown、Home/End 也可滚动审阅区。
 * 滚动监听留在本组件内，滚动时只重绘这个窄条，不带着上千行审阅行一起重渲染。
 */
function ReviewHeatBar({ cells, rows, scrollerRef }: HeatBarProps): React.JSX.Element {
  const [view, setView] = useState({ top: 0, height: 0, percent: 0 })
  const dragging = useRef(false)

  const measure = useCallback((): void => {
    const el = scrollerRef.current
    if (!el || el.scrollHeight <= 0) return
    const max = Math.max(0, el.scrollHeight - el.clientHeight)
    const height = Math.min(1, el.clientHeight / el.scrollHeight)
    const top = Math.max(0, Math.min(1 - height, el.scrollTop / el.scrollHeight))
    const percent = max > 0 ? Math.round(Math.max(0, Math.min(1, el.scrollTop / max)) * 100) : 0
    setView((prev) => (prev.top === top && prev.height === height && prev.percent === percent
      ? prev : { top, height, percent }))
  }, [scrollerRef])

  useEffect(() => {
    const el = scrollerRef.current
    if (!el) return
    measure()
    el.addEventListener('scroll', measure, { passive: true })
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    observer?.observe(el)
    return () => {
      el.removeEventListener('scroll', measure)
      observer?.disconnect()
    }
  }, [measure, rows, scrollerRef])

  function reveal(ratio: number): void {
    const el = scrollerRef.current
    if (!el) return
    const max = Math.max(0, el.scrollHeight - el.clientHeight)
    // 让指针落点居中进入视口：小视窗也能看到落点前后的上下文。
    const target = ratio * el.scrollHeight - el.clientHeight / 2
    el.scrollTop = Math.max(0, Math.min(max, Math.round(target)))
    measure()
  }

  function jump(clientY: number, bar: HTMLElement): void {
    const rect = bar.getBoundingClientRect()
    if (rect.height <= 0) return
    reveal(Math.max(0, Math.min(1, (clientY - rect.top) / rect.height)))
  }

  function onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return
    event.preventDefault()
    dragging.current = true
    event.currentTarget.focus()
    const bar = event.currentTarget
    if (event.pointerId !== undefined && typeof bar.setPointerCapture === 'function') {
      bar.setPointerCapture(event.pointerId)
    }
    jump(event.clientY, bar)
  }

  function onPointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (dragging.current) jump(event.clientY, event.currentTarget)
  }

  function onPointerEnd(event: ReactPointerEvent<HTMLDivElement>): void {
    dragging.current = false
    const bar = event.currentTarget
    if (typeof bar.hasPointerCapture === 'function' && bar.hasPointerCapture(event.pointerId)) {
      bar.releasePointerCapture(event.pointerId)
    }
  }

  function onKeyDown(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const el = scrollerRef.current
    if (!el) return
    const page = Math.max(el.clientHeight, 40)
    const line = Math.max(Math.round(page * 0.12), 24)
    const targets: Record<string, number> = {
      ArrowUp: el.scrollTop - line,
      ArrowDown: el.scrollTop + line,
      PageUp: el.scrollTop - page,
      PageDown: el.scrollTop + page,
      Home: 0,
      End: el.scrollHeight,
    }
    const target = targets[event.key]
    if (target === undefined) return
    event.preventDefault()
    const max = Math.max(0, el.scrollHeight - el.clientHeight)
    el.scrollTop = Math.max(0, Math.min(max, Math.round(target)))
    measure()
  }

  return (
    <div
      className="review-heatbar"
      role="scrollbar"
      aria-label="改动位置概览"
      aria-orientation="vertical"
      aria-controls="review-code"
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={view.percent}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerEnd}
      onPointerCancel={onPointerEnd}
      onKeyDown={onKeyDown}
    >
      <HeatCells cells={cells} />
      {view.height > 0 && view.height < 0.999 && (
        <span className="review-heat-view" aria-hidden="true"
          style={{ top: `${view.top * 100}%`, height: `${view.height * 100}%` }} />
      )}
    </div>
  )
}

const ReviewText = memo(function ReviewText({ text, path, range }: { text: string; path: string; range?: [number, number] }) {
  if (text.length > 2000) return <span>{text}</span>
  let offset = 0
  return <span>{highlightSyntax(text, detectLanguage(path)).map((token, i) => {
    const start = range ? Math.max(0, range[0] - offset) : 0
    const end = range ? Math.min(token.text.length, range[1] - offset) : 0
    offset += token.text.length
    return <span key={i} className={`tok tok-${token.kind}`}>{end > start ? <>
      {token.text.slice(0, start)}<mark>{token.text.slice(start, end)}</mark>{token.text.slice(end)}
    </> : token.text}</span>
  })}</span>
})

interface ReviewProps {
  /** 当前审阅的文件；文件切换时立即更新，不等补丁返回。 */
  path: string
  staged: boolean
  /** 与 path/staged 匹配的补丁；还在加载时传上一份或 null。 */
  diff: GitFileDiff | null
  split: boolean
  onSplitChange: (split: boolean) => void
  previous?: () => void
  next?: () => void
  disabled: boolean
  apply: (action: GitHunkInput['action'], index: number) => void
  close: () => void
}

export function GitReview({ path, staged, diff, split, onSplitChange, previous, next, close, disabled, apply }: ReviewProps): React.ReactPortal | null {
  const host = document.getElementById('git-review-host')
  const current = diff && diff.path === path && diff.staged === staged ? diff : null
  const rows = useMemo(() => (current ? reviewRows(current.patch, split) : []), [current, split])
  const visibleRows = useMemo(() => rows.slice(0, MAX_REVIEW_ROWS), [rows])
  const cells = useMemo(() => reviewHeatCells(visibleRows), [visibleRows])
  const codeRef = useRef<HTMLDivElement>(null)
  // 切文件只重置滚动位置，不重建整块 DOM，避免先空白再重绘的闪烁。
  useEffect(() => {
    if (codeRef.current) codeRef.current.scrollTop = 0
  }, [path, staged])
  const body = current && (<>
      {visibleRows.map((row, index) => (
        <div key={index} className="review-row">
          {row.map((line, side) => {
            const meta = line.kind === 'meta'
            return (
              <div key={side} className={`git-diff-line is-${line.kind}`}>
                {!meta && <>
                  {(!split || side === 0) && <span className="review-number">{line.before}</span>}
                  {(!split || side === 1) && <span className="review-number">{line.after}</span>}
                  <span className="review-sign">{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ''}</span>
                </>}
                {meta ? <span>{line.text}</span> : <ReviewText text={line.text} path={current.path} range={line.range} />}
                {line.hunk !== undefined && current.revision && (
                  <span className="review-actions">
                    <Button variant="ghost" disabled={disabled}
                      onClick={() => apply(current.staged ? 'unstage' : 'stage', line.hunk!)}>
                      {current.staged ? '取消暂存此段' : '暂存此段'}
                    </Button>
                    {!current.staged && (
                      <Button variant="ghost" disabled={disabled} onClick={() => apply('discard', line.hunk!)}>
                        丢弃此段
                      </Button>
                    )}
                  </span>
                )}
              </div>
            )
          })}
        </div>
      ))}
      {(rows.length > MAX_REVIEW_ROWS || current.truncated) && <div className="muted">补丁过长，仅显示部分内容</div>}
  </>)
  if (!host) return null
  return createPortal(
    <section className="git-review" aria-label="Git 改动审阅" onKeyDown={(event) => {
      if (event.key === 'Escape') close()
      if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); previous?.() }
      if (event.altKey && event.key === 'ArrowDown') { event.preventDefault(); next?.() }
    }}>
      <header>
        <Button variant="ghost" onClick={close}><span className="back-arrow" aria-hidden="true">←</span>返回对话</Button>
        <strong title={path}>{path}</strong>
        {current && <>
          <span className="git-add">+{current.additions}</span>
          <span className="git-del">−{current.deletions}</span>
        </>}
      </header>
      <header>
        <span>{staged ? 'HEAD → 暂存区' : '暂存区 → 工作区'}</span>
        <Button variant="ghost" aria-pressed={split} onClick={() => onSplitChange(!split)}>{split ? '切换到统一视图' : '左右对比'}</Button>
        <Button variant="ghost" disabled={!previous} onClick={previous}>上一个</Button>
        <Button variant="ghost" disabled={!next} onClick={next}>下一个</Button>
      </header>
      <div className="review-body">
        <div className="review-code" id="review-code" ref={codeRef} tabIndex={0}>
          {current ? (current.binary ? '二进制文件，无法按行显示。' : !current.patch ? '没有可显示的差异。' : body) : null}
        </div>
        {current && !current.binary && current.patch && visibleRows.length > 0 && (
          <ReviewHeatBar cells={cells} rows={visibleRows.length} scrollerRef={codeRef} />
        )}
      </div>
    </section>, host)
}
