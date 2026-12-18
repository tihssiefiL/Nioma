import { useState } from 'react'
import ReactMarkdown from 'react-markdown'
import { Button } from '../ui'

const files = import.meta.glob<string>('../../../../../../changelog/*.md', {
  eager: true,
  query: '?raw',
  import: 'default',
})
const versions = new Intl.Collator('en', { numeric: true })
const history = Object.entries(files).map(([path, text]) => {
  const version = path.slice(path.lastIndexOf('/') + 1, -3)
  const date = /^\d{4}-\d{2}-\d{2}(?=\s|$)/.exec(text)?.[0]
  return { version, date, notes: text.slice(date?.length ?? 0).trim() }
}).sort((a, b) => versions.compare(b.version, a.version))

export function ReleaseNotes({ text }: { text: string }): React.JSX.Element {
  // 远端正文只显示排版和文字，不加载图片或提供外部导航。
  return (
    <div className="release-notes">
      <ReactMarkdown
        allowedElements={['p', 'ul', 'ol', 'li', 'strong', 'em', 'code', 'br', 'h1', 'h2', 'h3', 'h4']}
        components={{ h1: 'h4', h2: 'h4', h3: 'h4' }}
        unwrapDisallowed
        skipHtml
      >{text}</ReactMarkdown>
    </div>
  )
}

function Entry({ item, current }: { item: typeof history[number]; current: boolean }): React.JSX.Element {
  const [expanded, setExpanded] = useState(current)
  return (
    <div className="release-entry">
      <Button variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <span aria-hidden="true">{expanded ? '▾' : '▸'}</span>
        <strong>v{item.version}</strong>
        {current && <span>当前版本</span>}
        <time className="muted">{item.date}</time>
      </Button>
      {expanded && <ReleaseNotes text={item.notes} />}
    </div>
  )
}

export function Changelog({ version }: { version?: string }): React.JSX.Element | null {
  if (!version) return null
  const entries = history.filter(item => versions.compare(item.version, version) <= 0)
  if (!entries.length) return null
  return (
    <section>
      <h3>更新日志</h3>
      {entries.map(item => <Entry key={item.version} item={item} current={version === item.version} />)}
    </section>
  )
}
