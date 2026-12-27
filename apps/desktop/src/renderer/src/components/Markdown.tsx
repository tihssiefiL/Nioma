import { createContext, memo, useContext, useRef } from 'react'
import type { ReactNode } from 'react'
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
  table({ children }) {
    // Tables must scroll inside the bubble instead of widening it.
    return (
      <div className="md-table-wrap">
        <table>{children}</table>
      </div>
    )
  },
}

/** Assistant replies are Markdown; raw HTML is skipped on purpose. */
export const Markdown = memo(function Markdown({ text }: { text: string }): React.JSX.Element {
  const opener = useLinkOpener()
  return (
    <LinkOpenContext.Provider value={opener}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBreaks]}
        components={components}
        skipHtml
        urlTransform={safeUrl}
      >
        {text}
      </ReactMarkdown>
    </LinkOpenContext.Provider>
  )
})


const StableMarkdownBlock = memo(function StableMarkdownBlock({ text }: { text: string }): React.JSX.Element {
  return <Markdown text={text} />
})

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
  return (
    <>
      {split.blocks.map((block) => (
        <StableMarkdownBlock key={block.key} text={block.text} />
      ))}
      {openFence ? (
        <>
          {openFence.prefix.trim() ? (
            <StableMarkdownBlock key={`fence-prefix-${split.blocks.length}`} text={openFence.prefix} />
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
