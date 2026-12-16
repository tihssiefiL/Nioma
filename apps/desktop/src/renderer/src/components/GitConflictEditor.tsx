import { useMemo, useState } from 'react'
import type { GitConflict } from '@nioma/protocol'
import { Button, Textarea, confirm } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

export function conflictParts(text: string) {
  const pattern = /^<{7,}(?: [^\n]*)?\r?\n([\s\S]*?)(?:^\|{7,}(?: [^\n]*)?\r?\n[\s\S]*?)?^={7,}\r?\n([\s\S]*?)^>{7,}(?: [^\n]*)?(?:\r?\n|$)/gm
  return Array.from(text.matchAll(pattern), (m) => ({
    start: m.index, end: m.index + m[0].length, ours: m[1]!, theirs: m[2]!,
  }))
}

export function GitConflictEditor({ file, project, busy, save }: {
  file: GitConflict
  project: string
  busy: boolean
  save: (text: string) => void
}) {
  const [text, setText] = useState(file.working)
  const [thinking, setThinking] = useState(false)
  const [note, setNote] = useState('')
  const [suggestions, setSuggestions] = useState<string[]>([])
  const parts = useMemo(() => conflictParts(text), [text])
  const disabled = thinking || busy
  async function suggest() {
    if (!await confirm({
      title: '请求 AI 合并建议？',
      content: '会将此文件的共同祖先、两侧版本及含冲突的工作区文本发送给 Git 设置中的模型渠道。请确认不含敏感内容。建议不会自动写入文件。',
      okText: '请求建议',
    })) return
    setThinking(true)
    try {
      const answer = await window.nioma.git.suggestMerge(project, file.path, file.revision)
      const values = JSON.parse(answer.text) as string[]
      if (values.length !== parts.length) throw new Error('建议段数不匹配，请手动合并')
      setSuggestions(values)
      setNote(answer.model + ' · 请逐段核对建议')
    } catch (cause) { setNote(formatIpcError(cause)) }
    finally { setThinking(false) }
  }
  return <>
    <strong>{file.path}</strong>
    <div className="git-versions">
      {([['共同祖先', file.base], ['当前侧 · ours', file.ours], ['合入侧 · theirs', file.theirs]] as const).map(([label, value]) =>
        <section key={label}><strong>{label}</strong><pre>{value || '（空）'}</pre></section>)}
    </div>
    <div className="git-tools-row">
      <strong>剩余 {parts.length} 段冲突</strong>
      <Button disabled={disabled || !parts.length || text !== file.working} onClick={() => void suggest()}>
        {thinking ? '正在分析…' : 'AI 合并建议'}
      </Button>
      <Button variant="ghost" disabled={disabled} onClick={() => { setText(file.working); setSuggestions([]); setNote('') }}>重置预览</Button>
    </div>
    {note && <p role="status">{note}</p>}
    {parts.map((part, i) => {
      function choose(value: string) {
        setText(text.slice(0, part.start) + value + text.slice(part.end))
        setSuggestions(suggestions.filter((_, n) => n !== i))
      }
      return <section className="git-tool-card" key={part.start}>
        <div className="git-versions">
          <pre>{part.ours || '（空）'}</pre><pre>{part.theirs || '（空）'}</pre>
          {suggestions[i] !== undefined && <pre>{suggestions[i] || '（删除此段）'}</pre>}
        </div>
        <div className="git-tools-row">
          <Button disabled={disabled} onClick={() => choose(part.ours)}>采用当前侧</Button>
          <Button disabled={disabled} onClick={() => choose(part.theirs)}>采用合入侧</Button>
          <Button disabled={disabled} onClick={() => choose(part.ours + part.theirs)}>保留双方</Button>
          {suggestions[i] !== undefined && <Button disabled={disabled} onClick={() => choose(suggestions[i]!)}>采用建议</Button>}
        </div>
      </section>
    })}
    <p>合并结果 · 可继续编辑，确认后写入工作区并暂存</p>
    <Textarea rows={10} spellCheck={false} aria-label="合并结果" disabled={disabled} value={text}
      onChange={(value) => { setText(value); setSuggestions([]); setNote('') }} />
    <Button variant="primary" disabled={disabled || !!parts.length} onClick={() => save(text)}>确认合并并暂存</Button>
  </>
}
