import { useEffect, useRef } from 'react'
import { splitEntryPath, type FlatEntry } from '../lib/mentions'
import { FileIcon } from './FileIcon'

/** Where the picker should land after a pick: close, or seed the next token. */
export type MentionPickMode = 'close' | 'continue'

function FolderArrow(): React.JSX.Element {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m9 6 6 6-6 6" />
    </svg>
  )
}

/**
 * The @-mention list. One channel is one row per project entry order, so the
 * file name stays the primary label and its folder chain is the secondary
 * line — a flat "src/lib/util.ts" string is what made this list unreadable.
 */
export function MentionPicker({
  query,
  candidates,
  activeIndex,
  canDrill = false,
  onPick,
  onHover,
  onEscape,
}: {
  query: string
  candidates: FlatEntry[]
  activeIndex: number
  /** The highlighted row is a folder, so → can open it as a scope. */
  canDrill?: boolean
  onPick: (entry: FlatEntry, mode: MentionPickMode) => void
  onHover: (index: number) => void
  onEscape: () => void
}): React.JSX.Element {
  const rowRefs = useRef<Map<number, HTMLButtonElement>>(new Map())

  useEffect(() => {
    rowRefs.current.get(activeIndex)?.scrollIntoView({ block: 'nearest' })
  }, [activeIndex])

  return (
    <div className="mention-pop" role="listbox" aria-label="引用文件">
      <div className="mention-head">
        <span className="mention-title">引用文件</span>
        <span className="mention-count">{candidates.length}</span>
        {query ? <span className="mention-query">@{query}</span> : null}
        <button
          type="button"
          className="mention-close"
          aria-label="关闭引用列表"
          title="关闭 (Esc)"
          onClick={onEscape}
        >
          ×
        </button>
      </div>

      {candidates.length === 0 ? (
        <div className="mention-empty">
          <p>没有匹配的文件</p>
          <p className="muted">试试文件名、目录名或路径片段</p>
        </div>
      ) : (
        <div className="mention-list">
          {candidates.map((entry, index) => {
            const { dir, name } = splitEntryPath(entry.path)
            const active = index === activeIndex
            return (
              <button
                key={`${entry.source}:${entry.path}`}
                ref={(node) => {
                  if (node) rowRefs.current.set(index, node)
                  else rowRefs.current.delete(index)
                }}
                type="button"
                role="option"
                aria-selected={active}
                data-path={entry.path}
                className={`mention-option${entry.type === 'dir' ? ' dir' : ''}${
                  active ? ' active' : ''
                }`}
                onMouseDown={(event) => {
                  // Keep the caret where it is; the textarea must not blur first.
                  event.preventDefault()
                  onPick(entry, 'close')
                }}
                onMouseEnter={() => onHover(index)}
              >
                <span className="mention-icon">
                  <FileIcon name={name} isDir={entry.type === 'dir'} open={entry.type === 'dir'} />
                </span>
                <span className="mention-text">
                  <span className="mention-name">{name}</span>
                  {dir ? <span className="mention-dir">{dir}</span> : null}
                  {entry.source === 'generated' ? (
                    <span className="mention-scope" title="本会话生成的文件，不属于项目">
                      会话生成
                    </span>
                  ) : null}
                </span>
                {entry.type === 'dir' ? (
                  <span className="mention-kind" aria-hidden="true">
                    <FolderArrow />
                  </span>
                ) : null}
              </button>
            )
          })}
        </div>
      )}

      <div className="mention-foot">
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd> 选择
        </span>
        {canDrill ? (
          <span>
            <kbd>→</kbd> 进入目录
          </span>
        ) : null}
        <span>
          <kbd>Enter</kbd> 引用
        </span>
        <span>
          <kbd>Tab</kbd> 连续引用
        </span>
        <span>
          <kbd>Esc</kbd> 关闭
        </span>
      </div>
    </div>
  )
}
