import { createContext, memo, useContext, useMemo } from 'react'
import type { ReactNode } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'
import { useLinkOpener, type LinkOpener } from '../lib/link-open'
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


interface StableBlock {
  key: number
  text: string
}

function isListStart(line: string): boolean {
  return /^\s{0,3}(?:[-*+]|\d+[.)])\s+/.test(line)
}

/**
 * 把流式 Markdown 切成已闭合的稳定块与尾部未完成块。
 *
 * 只在代码围栏之外的空行处切分，并避免把列表/表格/引用连续块切断：
 * 已闭合块按 key 缓存渲染结果，后续增量只重新解析尾部，避免每次 token
 * 都全量重新解析 5 万/10 万字符 Markdown；最终轮次结束仍由完整 Markdown
 * 渲染一次，保证最终文档结构与历史恢复一致。
 */
export function splitStableMarkdown(text: string): { blocks: StableBlock[]; tail: string } {
  if (text.length < 2048) return { blocks: [], tail: text }
  const lines = text.split('\n')
  const blocks: StableBlock[] = []
  let current: string[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLength = 0
  let key = 0
  let lastNonBlank = ''

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (!inFence) {
      const opening = line.match(/^\s{0,3}(`{3,}|~{3,})/)
      if (opening?.[1]) {
        inFence = true
        fenceChar = opening[1][0] ?? '`'
        fenceLength = opening[1].length
      }
    } else {
      const closing = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLength},}\\s*$`)
      if (closing.test(line)) inFence = false
    }
    current.push(line)
    if (line.trim()) lastNonBlank = line.trim()
    if (!inFence && line.trim() === '') {
      let next = index + 1
      while (next < lines.length && (lines[next] ?? '').trim() === '') next += 1
      if (next >= lines.length) continue
      const nextLine = lines[next] ?? ''
      const nextTrimmed = nextLine.trim()
      const keepTogether =
        isListStart(nextLine) ||
        nextTrimmed.startsWith('|') ||
        nextTrimmed.startsWith('>') ||
        (isListStart(lastNonBlank) && /^\s{2,}/.test(nextLine))
      if (!keepTogether) {
        // 把连续空行并入当前块，保持块拼接后可无损还原原文本（Markdown 语义不变）。
        for (let extra = index + 1; extra < next; extra += 1) current.push(lines[extra] ?? '')
        index = next - 1
        const candidateLength = current.reduce((sum, item) => sum + item.length + 1, 0)
        // 多个短块合并成约 4KB 的稳定分段：避免每段一个 ReactMarkdown 实例的固定开销，
        // 同时保证后续增量只需重解析最后一个分段（尾部）而不是整篇长 Markdown。
        if (candidateLength >= 2048) {
          const block = `${current.join('\n')}\n`
          if (block.trim()) blocks.push({ key: key++, text: block })
          current = []
          lastNonBlank = ''
        }
      }
    }
  }
  return { blocks, tail: current.join('\n') }
}

/** 未闭合代码围栏先按纯代码块显示，避免持续增长时反复做完整 Markdown 解析。 */
function openFenceCode(tail: string): { language: string; code: string } | null {
  const lines = tail.split('\n')
  let start = -1
  let char = ''
  let length = 0
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (start < 0) {
      const opening = line.match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)/)
      if (opening?.[1]) {
        start = index
        char = opening[1][0] ?? '`'
        length = opening[1].length
      }
    } else if (new RegExp(`^\\s{0,3}${char}{${length},}\\s*$`).test(line)) {
      return null
    }
  }
  if (start < 0 || start > 0) return null
  const first = lines[0] ?? ''
  const language = (first.match(/^\s{0,3}(?:`{3,}|~{3,})\s*([^\s`]*)/)?.[1] ?? '').trim()
  return { language, code: lines.slice(1).join('\n') }
}

const StableMarkdownBlock = memo(function StableMarkdownBlock({ text }: { text: string }): React.JSX.Element {
  return <Markdown text={text} />
})

/** 流式 Markdown：已闭合块复用渲染结果，仅尾部随增量重解析；完成后由调用方切回完整 Markdown。 */
export const StreamingMarkdown = memo(function StreamingMarkdown({
  text,
}: {
  text: string
}): React.JSX.Element {
  const split = useMemo(() => splitStableMarkdown(text), [text])
  const openFence = useMemo(() => openFenceCode(split.tail), [split.tail])
  return (
    <>
      {split.blocks.map((block) => (
        <StableMarkdownBlock key={block.key} text={block.text} />
      ))}
      {openFence ? (
        <pre>
          <code className={openFence.language ? `language-${openFence.language}` : undefined}>
            {openFence.code}
          </code>
        </pre>
      ) : split.tail ? (
        <StableMarkdownBlock text={split.tail} />
      ) : null}
    </>
  )
})
