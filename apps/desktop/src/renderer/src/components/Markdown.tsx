import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkBreaks from 'remark-breaks'
import remarkGfm from 'remark-gfm'

/** Model output may only link to the web or a mail client. */
const SAFE_URL = /^(https?:\/\/|mailto:)/i

function safeUrl(url: string | undefined): string {
  const value = (url ?? '').trim()
  return SAFE_URL.test(value) ? value : ''
}

const components: Components = {
  a({ href, children }) {
    const url = safeUrl(href)
    if (!url) return <span>{children}</span>
    return (
      <a href={url} target="_blank" rel="noreferrer noopener">
        {children}
      </a>
    )
  },
  img({ src, alt }) {
    // Never auto-load remote images from model output: the renderer stays
    // offline, and a click opens the image in the system browser instead.
    const url = safeUrl(typeof src === 'string' ? src : '')
    const label = alt || '图片'
    if (!url) return <span className="md-image">{label}</span>
    return (
      <a className="md-image" href={url} target="_blank" rel="noreferrer noopener">
        {label}
      </a>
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
})
