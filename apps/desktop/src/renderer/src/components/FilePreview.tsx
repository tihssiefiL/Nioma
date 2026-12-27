import { Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { detectLanguage, highlightSyntax } from '../lib/syntax-highlight'
import { Markdown } from './Markdown'

/**
 * 可复用文件预览组件：代码/文本按扩展名着色，Markdown 默认渲染、可切源码。
 * 由侧栏预览标签（PreviewTabs）与技能详情（SkillsPanel）共用；
 * 后续任何「看一个文件」的场景都应复用这里，而不是另写 pre。
 */

/**
 * 代码块：按文件扩展名着色，未知语言与超大文件自动退回纯文本。
 *
 * 每个片段都用 span 包一层；`plain` 片段直接输出文本，避免为了高亮给整页
 * 每个字符都塞 DOM 节点。
 */
/** 超过该长度的代码先以纯文本立即显示，再延后一帧做词法高亮（避免打开大文件冻结）。 */
export const DEFER_HIGHLIGHT_CHARS = 30_000

export function CodeBlock({
  content,
  name,
}: {
  content: string
  /** 文件名或路径，用来推断语言。 */
  name: string
}): React.JSX.Element {
  const language = detectLanguage(name)
  const deferred = content.length > DEFER_HIGHLIGHT_CHARS
  const syncTokens = useMemo(
    () => (deferred ? null : highlightSyntax(content, language)),
    [deferred, content, language],
  )
  const [deferredTokens, setDeferredTokens] = useState<ReturnType<typeof highlightSyntax> | null>(null)

  useEffect(() => {
    if (!deferred) {
      setDeferredTokens(null)
      return
    }
    // 大文件：先让界面把纯文本画出来，再在下一轮空闲时着色；取消旧任务的过期结果。
    setDeferredTokens(null)
    let cancelled = false
    const timer = setTimeout(() => {
      if (cancelled) return
      setDeferredTokens(highlightSyntax(content, language))
    }, 16)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [deferred, content, language])

  const tokens = syncTokens ?? deferredTokens ?? [{ text: content, kind: 'plain' as const }]

  return (
    <pre
      className="file-preview-body"
      data-language={language ?? undefined}
      data-highlighting={deferred && deferredTokens === null ? 'pending' : 'ready'}
    >
      {tokens.map((token, index) =>
        token.kind === 'plain' ? (
          <Fragment key={index}>{token.text}</Fragment>
        ) : (
          <span key={index} className={`tok tok-${token.kind}`}>
            {token.text}
          </span>
        ),
      )}
    </pre>
  )
}

/**
 * Markdown 预览：默认渲染视图（复用聊天气泡的 Markdown 组件与排版），
 * 可切回源码视图核对原文。词法着色只能标出标记符号，读文档还是要看渲染结果。
 *
 * `sourceContent` 缺省与 `content` 相同；技能详情等场景渲染的是去掉
 * frontmatter 的正文，源码视图则必须展示含 frontmatter 的完整原文（审计）。
 */

interface TocEntry {
  level: number
  text: string
}

/**
 * 提取标题做目录：跳过代码围栏；`#` 数量即层级，行尾装饰性 `#` 不算标题文字。
 * 不追求完整 CommonMark 语义，只需标题顺序与正文一致：点击目录时按顺序号
 * 定位对应标题，不依赖 slug 去重，也不给共享的 Markdown 组件加 id。
 */
function markdownHeadings(content: string): TocEntry[] {
  const entries: TocEntry[] = []
  let inFence = false
  for (const line of content.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (match) entries.push({ level: match[1]?.length ?? 1, text: match[2] ?? line })
  }
  return entries
}

export function MarkdownPreview({
  content,
  name,
  sourceContent,
}: {
  content: string
  name: string
  sourceContent?: string
}): React.JSX.Element {
  const [view, setView] = useState<'rendered' | 'source'>('rendered')
  const headings = useMemo(() => markdownHeadings(content), [content])
  const bodyRef = useRef<HTMLDivElement>(null)

  function jumpToHeading(index: number): void {
    bodyRef.current
      ?.querySelectorAll('h1,h2,h3,h4,h5,h6')
      .item(index)
      ?.scrollIntoView({ block: 'start' })
  }

  return (
    <div className="file-markdown">
      <div className="md-view-toggle" role="group" aria-label="Markdown 查看方式">
        <button
          type="button"
          className={`md-view-option${view === 'rendered' ? ' active' : ''}`}
          aria-pressed={view === 'rendered'}
          onClick={() => setView('rendered')}
        >
          渲染
        </button>
        <button
          type="button"
          className={`md-view-option${view === 'source' ? ' active' : ''}`}
          aria-pressed={view === 'source'}
          onClick={() => setView('source')}
        >
          源码
        </button>
      </div>
      <div className="file-markdown-main">
        {view === 'rendered' && headings.length > 0 ? (
          <nav className="md-toc" aria-label="文档目录">
            {headings.map((heading, index) => (
              <button
                key={`${index}-${heading.text}`}
                type="button"
                className="md-toc-item"
                style={{ paddingLeft: 6 + (heading.level - 1) * 12 }}
                title={heading.text}
                onClick={() => jumpToHeading(index)}
              >
                {heading.text}
              </button>
            ))}
          </nav>
        ) : null}
        {view === 'rendered' ? (
          <div className="message-text markdown file-markdown-body" ref={bodyRef}>
            <Markdown text={content} />
          </div>
        ) : (
          <CodeBlock content={sourceContent ?? content} name={name} />
        )}
      </div>
    </div>
  )
}