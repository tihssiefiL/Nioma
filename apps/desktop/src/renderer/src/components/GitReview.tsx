import { memo, useMemo, useState } from 'react'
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
  diff: GitFileDiff
  previous?: () => void
  next?: () => void
  disabled: boolean
  apply: (action: GitHunkInput['action'], index: number) => void
  close: () => void
}

export function GitReview({ diff, previous, next, close, disabled, apply }: ReviewProps): React.ReactPortal | null {
  const [split, setSplit] = useState(false)
  const host = document.getElementById('git-review-host')
  const rows = useMemo(() => reviewRows(diff.patch, split), [diff.patch, split])
  const body = (<>
      {rows.slice(0, 2000).map((row, index) => (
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
                {meta ? <span>{line.text}</span> : <ReviewText text={line.text} path={diff.path} range={line.range} />}
                {line.hunk !== undefined && diff.revision && (
                  <span className="review-actions">
                    <Button variant="ghost" disabled={disabled}
                      onClick={() => apply(diff.staged ? 'unstage' : 'stage', line.hunk!)}>
                      {diff.staged ? '取消暂存此段' : '暂存此段'}
                    </Button>
                    {!diff.staged && (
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
      {(rows.length > 2000 || diff.truncated) && <div className="muted">补丁过长，仅显示部分内容</div>}
  </>)
  if (!host) return null
  return createPortal(
    <section className="git-review" aria-label="Git 改动审阅" onKeyDown={(event) => {
      if (event.key === 'Escape') close()
      if (event.altKey && event.key === 'ArrowUp') { event.preventDefault(); previous?.() }
      if (event.altKey && event.key === 'ArrowDown') { event.preventDefault(); next?.() }
    }}>
      <header>
        <Button variant="ghost" onClick={close}>返回对话</Button>
        <strong title={diff.path}>{diff.path}</strong>
        <span className="git-add">+{diff.additions}</span>
        <span className="git-del">−{diff.deletions}</span>
      </header>
      <header>
        <span>{diff.staged ? 'HEAD → 暂存区' : '暂存区 → 工作区'}</span>
        <Button variant="ghost" aria-pressed={split} onClick={() => setSplit(!split)}>{split ? '切换到统一视图' : '左右对比'}</Button>
        <Button variant="ghost" disabled={!previous} onClick={previous}>上一个</Button>
        <Button variant="ghost" disabled={!next} onClick={next}>下一个</Button>
      </header>
      <div className="review-code" key={String(diff.staged) + diff.path} tabIndex={0}>
        {diff.binary ? '二进制文件，无法按行显示。' : !diff.patch ? '没有可显示的差异。' : body}
      </div>
    </section>, host)
}
