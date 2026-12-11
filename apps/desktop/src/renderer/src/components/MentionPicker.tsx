import type { MentionRow } from '../lib/mention-tree'
import { FileIcon } from './FileIcon'

/** Where the picker should land after a pick: close, or seed the next token. */
export type MentionPickMode = 'close' | 'continue'

/** 最多缩进到第 8 层，再深的目录不再继续往右推，避免名字被挤没。 */
const MAX_INDENT_DEPTH = 8
const INDENT_PX = 14

function Chevron(): React.JSX.Element {
  return (
    <svg
      width="16"
      height="16"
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

function SourceLabel({ label }: { label: string }): React.JSX.Element {
  return (
    <div className="mention-sep" role="presentation">
      <span>{label}</span>
    </div>
  )
}

/** 把文件名里命中查询的一段单独标出来，说明这一行为什么出现在结果里。 */
function HighlightedName({ row }: { row: MentionRow }): React.JSX.Element {
  const match = row.match
  if (!match) return <span className="mention-name">{row.entry.name}</span>
  return (
    <span className="mention-name">
      {row.entry.name.slice(0, match.start)}
      <mark className="mention-hit">{row.entry.name.slice(match.start, match.end)}</mark>
      {row.entry.name.slice(match.end)}
    </span>
  )
}

/**
 * The @-mention list, as a real tree: rows are indented by depth instead of
 * repeating the same `gin-demo/internal` chain on every row.
 *
 * 一个行里有两个动作，各占各的位置：点名字（整行）是选它，点左侧箭头只是
 * 展开/收起。目录被点中后引用的是整个目录（prompt 里注入目录树）。
 */
export function MentionPicker({
  query,
  rows,
  activeIndex,
  truncated = false,
  onPick,
  onHover,
  onToggle,
  onEscape,
}: {
  query: string
  rows: MentionRow[]
  activeIndex: number
  /** 命中行数超过上限，尾部没有画出来。 */
  truncated?: boolean
  onPick: (entry: MentionRow['entry'], mode: MentionPickMode) => void
  onHover: (index: number) => void
  onToggle: (row: MentionRow) => void
  onEscape: () => void
}): React.JSX.Element {
  return (
    <div className="mention-pop" role="group" aria-label="引用文件">
      <div className="mention-head">
        <span className="mention-title">引用文件</span>
        <span className="mention-count">{rows.length}</span>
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

      {rows.length === 0 ? (
        <div className="mention-empty">
          <p>没有匹配的文件</p>
          <p className="muted">试试文件名、目录名或路径片段</p>
        </div>
      ) : (
        <div className="mention-list" role="tree" aria-label="文件树">
          {rows.map((row, index) => {
            const active = index === activeIndex
            const isDir = row.entry.type === 'dir'
            const sourceLabel =
              index > 0 && rows[index - 1]?.entry.source !== row.entry.source
                ? row.entry.source === 'generated'
                  ? '会话生成'
                  : '项目文件'
                : null
            return (
              <div key={`${row.entry.source}:${row.entry.token}`}>
                {sourceLabel ? <SourceLabel label={sourceLabel} /> : null}
                <div
                  role="treeitem"
                  tabIndex={-1}
                  aria-level={row.depth + 1}
                  aria-expanded={row.hasChildren ? row.expanded : undefined}
                  aria-selected={active}
                  aria-label={row.hasChildren ? row.entry.name : undefined}
                  title={row.entry.path}
                  data-path={row.entry.path}
                  data-depth={row.depth}
                  style={{ paddingLeft: 8 + Math.min(row.depth, MAX_INDENT_DEPTH) * INDENT_PX }}
                  className={[
                    'mention-option',
                    isDir ? 'dir' : '',
                    row.context ? 'is-context' : '',
                    active ? 'active' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  onMouseDown={(event) => {
                    // Keep the caret where it is; the textarea must not blur first.
                    event.preventDefault()
                    onHover(index)
                    // 点名字就是选它（目录也一样，引用目录等于注入目录树）；
                    // 展开只走左侧箭头，两者不抢同一个点击。
                    onPick(row.entry, 'close')
                  }}
                  onMouseEnter={() => onHover(index)}
                >
                  <span
                    className={`mention-twisty${row.expanded ? ' is-open' : ''}`}
                    role={row.hasChildren ? 'button' : undefined}
                    aria-label={row.hasChildren ? (row.expanded ? '收起目录' : '展开目录') : undefined}
                    aria-hidden={row.hasChildren ? undefined : true}
                    onMouseDown={(event) => {
                      if (!row.hasChildren) return
                      event.preventDefault()
                      event.stopPropagation()
                      onHover(index)
                      onToggle(row)
                    }}
                  >
                    {row.hasChildren ? <Chevron /> : null}
                  </span>
                  <span className="mention-icon">
                    <FileIcon name={row.entry.name} isDir={isDir} open={isDir && row.expanded} />
                  </span>
                  <HighlightedName row={row} />
                  {row.entry.source === 'generated' ? (
                    <span className="mention-scope" title="本会话生成的文件，不属于项目">
                      会话生成
                    </span>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      )}

      <div className="mention-foot">
        <span>
          <kbd>↑</kbd>
          <kbd>↓</kbd> 选择
        </span>
        <span>
          <kbd>→</kbd> 展开
        </span>
        <span>
          <kbd>←</kbd> 收起 / 上级
        </span>
        <span>
          <kbd>Enter</kbd> 引用
        </span>
        <span>
          <kbd>Tab</kbd> 连续引用
        </span>
        <span>
          <kbd>Esc</kbd> 关闭
        </span>
        {truncated ? <span className="mention-cut">结果过多，继续输入以缩小范围</span> : null}
      </div>
    </div>
  )
}
