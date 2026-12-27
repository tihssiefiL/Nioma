import {
  Children,
  Fragment,
  createContext,
  isValidElement,
  memo,
  useContext,
  useMemo,
  useRef,
  useState,
} from 'react'
import type { ReactElement, ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { useLinkOpener, type LinkOpener } from '../lib/link-open'
import { IncrementalMarkdownSplitter, splitStableMarkdown } from '../lib/streaming-markdown'
export { splitStableMarkdown }
import { Tooltip } from '../ui'

/** Model output may only link to the web or a mail client. */
const SAFE_URL = /^(https?:\/\/|mailto:)/i

function safeUrl(url: string | undefined): string {
  const value = (url ?? '').trim()
  return SAFE_URL.test(value) ? value : ''
}

/** 整块 Markdown 共用一份打开器，避免每个链接各订阅一遍设置。 */
const LinkOpenContext = createContext<LinkOpener | null>(null)

function ExternalIcon(): React.JSX.Element {
  return (
    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
      <path d="M14 4h6v6" />
      <path d="M20 4l-9 9" />
      <path d="M19 14v5a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5" />
    </svg>
  )
}

/**
 * 一个 Markdown 链接：点击按设置里的打开方式走，悬停时露出另一种方式的
 * 快捷按钮（例如默认 Nioma 浏览器时显示「通过系统默认浏览器打开」）。
 */
function MdAnchor({
  url,
  className,
  children,
}: {
  url: string
  className?: string
  children?: ReactNode
}): React.JSX.Element {
  const opener = useContext(LinkOpenContext)
  const plan = opener?.plan(url) ?? {
    defaultMethod: 'system' as const,
    alternateMethod: null,
    alternateLabel: null,
  }
  return (
    <span className={plan.alternateMethod ? 'md-link md-link-with-alt' : 'md-link'}>
      <a
        className={className}
        href={url}
        target="_blank"
        rel="noreferrer noopener"
        onClick={(event) => {
          if (!opener) return
          event.preventDefault()
          opener.open(url, plan.defaultMethod)
        }}
      >
        {children}
      </a>
      {opener && plan.alternateMethod && plan.alternateLabel ? (
        <Tooltip label={plan.alternateLabel}>
          <button
            type="button"
            className="md-link-alt"
            aria-label={plan.alternateLabel}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              opener.open(url, plan.alternateMethod ?? undefined)
            }}
          >
            <ExternalIcon />
          </button>
        </Tooltip>
      ) : null}
    </span>
  )
}

/* ---------------------------------------------------------------------------
 * 大型内容弹性渲染（第十五轮）
 *
 * 目标：普通消息保持完整一次性渲染；极大型/复杂消息不一次性创建大量 DOM、
 * 不阻塞整个界面，同时原始 Markdown 与代码完整保留、可展开查看与复制。
 * - 顶层按稳定块分页（约 8KB/页），已闭合块缓存复用；
 * - 代码块超过阈值按行分页，复制/显示始终基于完整源码；
 * - 表格超过阈值按行分页，长列表按项分页；
 * - 所有截断都给出明确剩余提示与「显示全部」，不静默丢内容。
 * ------------------------------------------------------------------------- */

/** 普通消息阈值：小于它走原有完整渲染路径。 */
export const LARGE_MARKDOWN_CHARS = 16_000
/** 大型消息每次展开的字符预算。 */
export const MARKDOWN_PAGE_CHARS = 8_000
/** 代码块超过行数/字符阈值时按行分页。 */
export const CODE_PREVIEW_LINES = 400
export const CODE_PREVIEW_CHARS = 40_000
/** 表格超过行数阈值时按行分页。 */
export const TABLE_PAGE_ROWS = 60
/** 列表超过项数阈值时按项分页。 */
export const LIST_PREVIEW_ITEMS = 80
/** 长列表每次追加的项数。 */
export const LIST_PAGE_ITEMS = 80

function collectText(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(collectText).join('')
  if (isValidElement(node)) {
    const props = node.props as { children?: ReactNode }
    return collectText(props.children)
  }
  return ''
}

function countNewlines(text: string): number {
  let count = 0
  let index = text.indexOf('\n')
  while (index >= 0) {
    count += 1
    index = text.indexOf('\n', index + 1)
  }
  return count
}

function sliceLines(text: string, maxLines: number): string {
  if (maxLines <= 0) return ''
  let found = 0
  let index = 0
  while (found < maxLines) {
    const next = text.indexOf('\n', index)
    if (next < 0) return text
    index = next + 1
    found += 1
  }
  return text.slice(0, Math.max(0, index - 1))
}

function copyText(text: string): void {
  const write = typeof window !== 'undefined' ? window.nioma?.clipboard?.write : undefined
  if (typeof write === 'function') {
    void write(text).catch(() => undefined)
  } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
    void navigator.clipboard.writeText(text).catch(() => undefined)
  }
}

/**
 * 代码块：普通短代码保持原样 `<pre><code>`；大型代码按行分页，
 * 复制操作始终使用完整源码。聊天内不做语法高亮（保持轻量文本节点）。
 */
function MarkdownCodeBlock({
  code,
  className,
}: {
  code: string
  className?: string
}): React.JSX.Element {
  const lineCount = useMemo(() => (code.length > 0 ? countNewlines(code) + 1 : 0), [code])
  const needsPaging = lineCount > CODE_PREVIEW_LINES || code.length > CODE_PREVIEW_CHARS
  const [visibleLines, setVisibleLines] = useState(CODE_PREVIEW_LINES)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  if (!needsPaging) {
    return (
      <pre>
        <code className={className}>{code}</code>
      </pre>
    )
  }

  const shownLines = Math.min(lineCount, visibleLines)
  const shown =
    code.length > CODE_PREVIEW_CHARS && shownLines > CODE_PREVIEW_LINES
      ? sliceLines(code, shownLines)
      : shownLines >= lineCount
        ? code
        : sliceLines(code, shownLines)

  function copyAll(): void {
    copyText(code)
    setCopied(true)
    if (copyTimer.current) clearTimeout(copyTimer.current)
    copyTimer.current = setTimeout(() => setCopied(false), 1600)
  }

  return (
    <div className="md-code-block">
      <pre>
        <code className={className}>{shown}</code>
      </pre>
      <div className="md-block-more" role="status">
        <span>
          已显示前 {shownLines.toLocaleString()} / {lineCount.toLocaleString()} 行（完整代码 {code.length.toLocaleString()} 字符）
        </span>
        <span className="md-block-actions">
          {shownLines < lineCount ? (
            <>
              <button
                type="button"
                className="ghost md-more-btn"
                onClick={() => setVisibleLines((value) => Math.min(lineCount, value + CODE_PREVIEW_LINES))}
              >
                再显示 {Math.min(CODE_PREVIEW_LINES, lineCount - shownLines)} 行
              </button>
              <button
                type="button"
                className="ghost md-more-btn"
                onClick={() => setVisibleLines(lineCount)}
              >
                显示全部代码
              </button>
            </>
          ) : (
            <button
              type="button"
              className="ghost md-more-btn"
              onClick={() => setVisibleLines(CODE_PREVIEW_LINES)}
            >
              收起代码
            </button>
          )}
          <button type="button" className="ghost md-more-btn" onClick={copyAll}>
            {copied ? '已复制完整代码' : '复制完整代码'}
          </button>
        </span>
      </div>
    </div>
  )
}

function MarkdownPre({ children }: { children?: ReactNode }): React.JSX.Element {
  const child = Array.isArray(children)
    ? children.find((item) => isValidElement(item))
    : children
  if (isValidElement(child)) {
    const props = child.props as { className?: string; children?: ReactNode }
    const code = collectText(props.children)
    return <MarkdownCodeBlock code={code} className={props.className} />
  }
  return <pre>{children}</pre>
}

/**
 * 表格：超过阈值的表格按行分页；表头保持固定可见，点击可继续展开或收起。
 * 数据仍然来自原始 Markdown，复制整条消息得到完整文本。
 */
function MarkdownTable({ children }: { children?: ReactNode }): React.JSX.Element {
  const elements = Children.toArray(children).filter(isValidElement) as Array<ReactElement<{ children?: ReactNode }>>
  const head = elements.find((element) => element.type === 'thead') ?? null
  const body = elements.find((element) => element.type === 'tbody') ?? null
  const bodyRows = body
    ? (Children.toArray((body.props as { children?: ReactNode }).children).filter(isValidElement) as ReactElement[])
    : []
  const rowCount = bodyRows.length
  const needsPaging = rowCount > TABLE_PAGE_ROWS
  const [visibleRows, setVisibleRows] = useState(TABLE_PAGE_ROWS)
  if (!needsPaging) {
    return (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    )
  }
  const shown = Math.min(rowCount, visibleRows)
  const headChildren = head ? (head.props as { children?: ReactNode }).children : null
  const shownRows = shown >= rowCount ? bodyRows : bodyRows.slice(0, shown)
  return (
    <div className="md-table-scroll">
      <div className="md-table-wrap">
        <table>
          {headChildren ? <thead>{headChildren}</thead> : null}
          <tbody>{shownRows}</tbody>
        </table>
      </div>
      <div className="md-block-more" role="status">
        <span>
          已显示 {shown.toLocaleString()} / {rowCount.toLocaleString()} 行表格内容
        </span>
        <span className="md-block-actions">
          {shown < rowCount ? (
            <>
              <button
                type="button"
                className="ghost md-more-btn"
                onClick={() => setVisibleRows((value) => Math.min(rowCount, value + 200))}
              >
                再显示 {Math.min(200, rowCount - shown)} 行
              </button>
              <button
                type="button"
                className="ghost md-more-btn"
                onClick={() => setVisibleRows(rowCount)}
              >
                显示全部 {rowCount.toLocaleString()} 行
              </button>
            </>
          ) : (
            <button
              type="button"
              className="ghost md-more-btn"
              onClick={() => setVisibleRows(TABLE_PAGE_ROWS)}
            >
              收起表格
            </button>
          )}
        </span>
      </div>
    </div>
  )
}

/** 列表：超长列表按项分页，保留原有列表语义与嵌套结构。 */
function MarkdownList({
  ordered,
  children,
  start,
}: {
  ordered: boolean
  children?: ReactNode
  start?: number
}): React.JSX.Element {
  const items = Children.toArray(children).filter(isValidElement)
  const needsPaging = items.length > LIST_PREVIEW_ITEMS
  const [visibleItems, setVisibleItems] = useState(LIST_PREVIEW_ITEMS)
  const ListTag = ordered ? 'ol' : 'ul'
  if (!needsPaging) {
    return (
      <ListTag {...(ordered && typeof start === 'number' ? { start } : {})}>{items}</ListTag>
    )
  }
  const shown = Math.min(items.length, visibleItems)
  return (
    <ListTag {...(ordered && typeof start === 'number' ? { start } : {})}>
      {items.slice(0, shown)}
      <li className="md-list-more" role="presentation">
        <span className="md-block-more-inline" role="status">
          已显示 {shown} / {items.length} 项
          {shown < items.length ? (
            <button
              type="button"
              className="ghost md-more-btn"
              onClick={() => setVisibleItems((value) => Math.min(items.length, value + LIST_PAGE_ITEMS))}
            >
              再显示 {Math.min(LIST_PAGE_ITEMS, items.length - shown)} 项
            </button>
          ) : (
            <button
              type="button"
              className="ghost md-more-btn"
              onClick={() => setVisibleItems(LIST_PREVIEW_ITEMS)}
            >
              收起列表
            </button>
          )}
          {shown < items.length ? (
            <button type="button" className="ghost md-more-btn" onClick={() => setVisibleItems(items.length)}>
              显示全部
            </button>
          ) : null}
        </span>
      </li>
    </ListTag>
  )
}

const components: Components = {
  a({ href, children }) {
    const url = safeUrl(href)
    if (!url) return <span>{children}</span>
    return <MdAnchor url={url}>{children}</MdAnchor>
  },
  img({ src, alt }) {
    // Never auto-load remote images from model output: the renderer stays
    // offline, and a click opens the image in the configured browser instead.
    const url = safeUrl(typeof src === 'string' ? src : '')
    const label = alt || '图片'
    if (!url) return <span className="md-image">{label}</span>
    return (
      <MdAnchor url={url} className="md-image">
        {label}
      </MdAnchor>
    )
  },
  pre({ children }) {
    return <MarkdownPre>{children}</MarkdownPre>
  },
  table({ children }) {
    return <MarkdownTable>{children}</MarkdownTable>
  },
  ul({ children }) {
    return <MarkdownList ordered={false}>{children}</MarkdownList>
  },
  ol({ children, start }) {
    return (
      <MarkdownList ordered start={typeof start === 'number' ? start : undefined}>
        {children}
      </MarkdownList>
    )
  },
}

/** 完整 Markdown 渲染面（无分页）。 */
function MarkdownSurface({ text }: { text: string }): React.JSX.Element {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm, remarkBreaks]}
      components={components}
      skipHtml
      urlTransform={safeUrl}
    >
      {text}
    </ReactMarkdown>
  )
}

const StableMarkdownBlock = memo(function StableMarkdownBlock({ text }: { text: string }): React.JSX.Element {
  return <MarkdownSurface text={text} />
})

/**
 * 大型消息弹性分页：按稳定 Markdown 块分页渲染，保留全部原文，
 * 每次展开一页（约 8KB），也可一次性显示全部。普通文本不进入这里。
 */
function ElasticMarkdown({ text }: { text: string }): React.JSX.Element {
  const split = useMemo(() => {
    const result = splitStableMarkdown(text)
    const blocks = result.blocks.map((block) => block.text)
    if (result.tail) blocks.push(result.tail)
    return blocks
  }, [text])
  const [budget, setBudget] = useState(MARKDOWN_PAGE_CHARS)
  const [expandedAll, setExpandedAll] = useState(false)
  const visibleBlocks = useMemo(() => {
    if (expandedAll) return { count: split.length, chars: text.length }
    let chars = 0
    let count = 0
    for (const block of split) {
      chars += block.length
      count += 1
      if (chars >= budget) break
    }
    return { count, chars }
  }, [split, budget, expandedAll, text.length])
  const shownChars = split
    .slice(0, visibleBlocks.count)
    .reduce((sum, block) => sum + block.length, 0)
  const remaining = Math.max(0, text.length - shownChars)
  return (
    <>
      {split.slice(0, visibleBlocks.count).map((block, index) => (
        <StableMarkdownBlock key={index} text={block} />
      ))}
      {remaining > 0 ? (
        <div className="md-elastic-more" role="status">
          <span>
            内容较长：已显示 {shownChars.toLocaleString()} / {text.length.toLocaleString()} 字符（后续还有{' '}
            {(split.length - visibleBlocks.count).toLocaleString()} 段）
          </span>
          <span className="md-block-actions">
            <button
              type="button"
              className="ghost md-more-btn"
              onClick={() => setBudget((value) => value + MARKDOWN_PAGE_CHARS)}
            >
              展开下一段
            </button>
            <button
              type="button"
              className="ghost md-more-btn"
              onClick={() => setExpandedAll(true)}
            >
              显示全部内容
            </button>
          </span>
        </div>
      ) : expandedAll && split.length > 1 ? (
        <div className="md-elastic-more" role="status">
          <span>已显示完整内容（{text.length.toLocaleString()} 字符）</span>
          <span className="md-block-actions">
            <button
              type="button"
              className="ghost md-more-btn"
              onClick={() => {
                setExpandedAll(false)
                setBudget(MARKDOWN_PAGE_CHARS)
              }}
            >
              收起大型内容
            </button>
          </span>
        </div>
      ) : null}
    </>
  )
}

/** Assistant replies are Markdown; raw HTML is skipped on purpose. */
export const Markdown = memo(function Markdown({ text }: { text: string }): React.JSX.Element {
  const opener = useLinkOpener()
  return (
    <LinkOpenContext.Provider value={opener}>
      {text.length > LARGE_MARKDOWN_CHARS ? <ElasticMarkdown text={text} /> : <MarkdownSurface text={text} />}
    </LinkOpenContext.Provider>
  )
})

/** 流式大型内容只挂载最近一段（保持尾部跟随），更早内容可展开查看。 */
const STREAMING_TAIL_CHARS = 8_000

/** 流式 Markdown：持久化增量解析器只扫描新增字符；已闭合块复用渲染结果，完成后由调用方切回完整 Markdown。 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
  text,
}: {
  text: string
}): React.JSX.Element {
  const splitterRef = useRef<IncrementalMarkdownSplitter | null>(null)
  if (splitterRef.current === null) splitterRef.current = new IncrementalMarkdownSplitter()
  const split = splitterRef.current.update(text)
  const openFence = split.openFence
  const [showAll, setShowAll] = useState(false)
  const large = text.length > LARGE_MARKDOWN_CHARS && !showAll
  let visibleBlocks = split.blocks
  let hiddenChars = 0
  if (large && split.blocks.length > 1) {
    let chars = 0
    let startIndex = split.blocks.length
    for (let i = split.blocks.length - 1; i >= 0; i -= 1) {
      const block = split.blocks[i]!
      chars += block.text.length
      startIndex = i
      if (chars >= STREAMING_TAIL_CHARS) break
    }
    if (startIndex > 0) {
      visibleBlocks = split.blocks.slice(startIndex)
      hiddenChars = split.blocks.slice(0, startIndex).reduce((sum, block) => sum + block.text.length, 0)
    }
  }
  const fencedBlockCount = visibleBlocks.length
  return (
    <>
      {hiddenChars > 0 ? (
        <div className="md-elastic-more" role="status">
          <span>
            流式内容较长：前面 {hiddenChars.toLocaleString()} 字符已暂存，当前显示最近内容（全文完整保留）
          </span>
          <span className="md-block-actions">
            <button type="button" className="ghost md-more-btn" onClick={() => setShowAll(true)}>
              显示全部流式内容
            </button>
          </span>
        </div>
      ) : null}
      {visibleBlocks.map((block) => (
        <StableMarkdownBlock key={block.key} text={block.text} />
      ))}
      {openFence ? (
        <>
          {openFence.prefix.trim() ? (
            <StableMarkdownBlock key={`fence-prefix-${fencedBlockCount}`} text={openFence.prefix} />
          ) : null}
          <pre>
            <code className={openFence.language ? `language-${openFence.language}` : undefined}>
              {openFence.code}
            </code>
          </pre>
        </>
      ) : split.tail ? (
        <StableMarkdownBlock text={split.tail} />
      ) : null}
    </>
  )
})
