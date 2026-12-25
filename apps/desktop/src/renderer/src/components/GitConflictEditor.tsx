import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { diffLines } from 'diff'
import type { GitConflict, GitOperation } from '@nioma/protocol'
import { Button, Popover, Textarea, confirm } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

export function conflictParts(text: string) {
  const pattern = /^<{7,}(?: [^\n]*)?\r?\n([\s\S]*?)(?:^\|{7,}(?: [^\n]*)?\r?\n[\s\S]*?)?^={7,}\r?\n([\s\S]*?)^>{7,}(?: [^\n]*)?(?:\r?\n|$)/gm
  return Array.from(text.matchAll(pattern), (m) => ({
    start: m.index, end: m.index + m[0].length, ours: m[1]!, theirs: m[2]!,
  }))
}

export function GitConflictEditor({ file, project, busy, save, operation }: {
  operation?: GitOperation
  file: GitConflict
  project: string
  busy: boolean
  save: (text: string) => void
}) {
  const reversed = operation === 'rebase'
  const blocks = useMemo(() => mergeBlocks(file, reversed), [file, reversed])
  const [edits, setEdits] = useState<Record<number, string>>({})
  const [active, setActive] = useState(() => blocks.findIndex(b => b.conflict))
  const root = useRef<HTMLDivElement>(null)
  const remaining = blocks.flatMap((b, i) => b.conflict && edits[i] === undefined ? [i] : [])
  const results = blocks.map((b, i) => edits[i] ?? b.initial)
  const text = results.join('')
  const markers = /^(?:<{7,}|>{7,}|={7,}|\|{7,})(?: |\r?$)/m.test(text)
  const [thinking, setThinking] = useState(false)
  const [note, setNote] = useState('')
  const [suggestions, setSuggestions] = useState<string[]>([])
  const [resetOpen, setResetOpen] = useState(false)
  const parts = useMemo(() => conflictParts(file.working), [file.working])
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
  function jump(index: number) {
    setActive(index)
    const viewport = root.current
    const block = viewport?.querySelector<HTMLElement>(`[data-block="${index}"]`)
    if (viewport && block) {
      viewport.scrollTop = block.offsetTop - Math.max(0, (viewport.clientHeight - block.offsetHeight) / 2)
    }
  }
  useLayoutEffect(() => {
    const first = blocks.findIndex(b => b.conflict)
    if (first >= 0) jump(first)
  }, [blocks])
  function edit(index: number, value: string) {
    setEdits(prev => ({ ...prev, [index]: value }))
  }
  function takeAll(side: 'local' | 'incoming') {
    const next = { ...edits }
    for (const i of remaining) next[i] = blocks[i]![side]
    setEdits(next)
  }
  const right = reversed ? '上游 · 变基基线' : operation === 'merge' ? '远程 / 合入侧' : '合入侧'
  const numbers = [1, 1, 1]
  return <>
    <div className="git-tools-row">
      <strong>{file.path}</strong>
      <span role="status">剩余 {remaining.length} / {parts.length} 处冲突</span>
      <Button disabled={!remaining.length} onClick={() => jump(remaining.slice().reverse().find(i => i < active) ?? remaining.at(-1)!)}>↑ 上一处</Button>
      <Button disabled={!remaining.length} onClick={() => jump(remaining.find(i => i > active) ?? remaining[0]!)}>↓ 下一处</Button>
      <Button disabled={disabled || !remaining.length} onClick={() => void suggest()}>
        {thinking ? '正在分析…' : 'AI 合并建议'}
      </Button>
    </div>
    <div className="git-tools-row">
      <Button variant="accent" disabled={disabled || !remaining.length} onClick={() => takeAll('local')}>剩余全部采用本地</Button>
      <Button variant="warn" disabled={disabled || !remaining.length} onClick={() => takeAll('incoming')}>剩余全部采用右侧</Button>
      <Popover label="确认重置预览" open={resetOpen} onOpenChange={setResetOpen} disabled={disabled}
        trigger={<Button variant="danger" disabled={disabled}>重置预览</Button>}>
        <div className="merge-reset-confirm">
          <strong>重置预览？</strong>
          <p>会丢弃逐段选择、手动编辑与 AI 建议，恢复为原始冲突文本。</p>
          <div className="git-tools-row">
            <Button variant="ghost" onClick={() => setResetOpen(false)}>取消</Button>
            <Button variant="danger" onClick={() => { setEdits({}); setSuggestions([]); setNote(''); setResetOpen(false) }}>确认重置</Button>
          </div>
        </div>
      </Popover>
      {note && <span role="status">{note}</span>}
    </div>
    <div className="merge-grid merge-head">
      <strong>{reversed ? '本地 · 重放提交' : '本地'}</strong><strong>合并结果 · 可编辑</strong><strong>{right}</strong>
    </div>
    <div className="merge-scroll" ref={root}>
      {blocks.map((block, i) => {
        const value = results[i]!
        const pending = block.conflict && edits[i] === undefined
        const suggestion = suggestions[block.ordinal]
        const eol = file.working.includes('\r\n') ? '\r\n' : '\n'
        const terminated = i < blocks.length - 1 || value.endsWith('\n') || (pending && file.working.endsWith('\n'))
        return <section key={i} data-block={i} className={block.conflict ? 'merge-conflict' : ''}
          data-active={active === i} onFocus={() => { if (block.conflict) setActive(i) }}>
          {block.conflict && <div className="git-tools-row merge-actions">
            <strong>#{block.ordinal + 1} · {pending ? '待解决' : '已处理'}</strong>
            <Button variant="accent" disabled={disabled} onClick={() => edit(i, block.local)}>采用本地 →</Button>
            <Button disabled={disabled} onClick={() => edit(i, block.local + block.incoming)}>保留双方</Button>
            <Button variant="warn" disabled={disabled} onClick={() => edit(i, block.incoming)}>← 采用右侧</Button>
            <Button variant="danger" disabled={disabled} onClick={() => edit(i, '')}>删除此段</Button>
            {suggestion !== undefined && <Button variant="primary" disabled={disabled} onClick={() => edit(i, suggestion)}>采用建议</Button>}
          </div>}
          {suggestion !== undefined && <pre className="git-inspection">AI 建议 · {suggestion || '删除此段'}</pre>}
          <div className="merge-grid">
            {[block.left, value, block.right].map((content, column) => {
              const lines = content.split('\n').length - Number(!content || content.endsWith('\n'))
              const start = numbers[column]!
              numbers[column] = start + lines
              return <div key={column} className="merge-cell" data-change={block.conflict || content !== value}>
                <pre aria-hidden="true">{Array.from({ length: lines }, (_, n) => start + n).join('\n')}</pre>
                {column === 1 ?
                  <Textarea resize="none" rows={Math.max(1, lines)} spellCheck={false} disabled={disabled}
                    aria-label={block.conflict ? '合并结果 · 冲突 ' + (block.ordinal + 1) : '合并结果 · 上下文 ' + i}
                    placeholder={pending ? '选择一侧或手动输入' : '（空）'} value={content.replace(/\r?\n$/, '')}
                    onChange={v => edit(i, v.replace(/\n/g, eol) + (v && terminated ? eol : ''))} />
                  : <pre tabIndex={0}>{content || (block.conflict ? '（空）' : '')}</pre>}
              </div>
            })}
          </div>
        </section>
      })}
    </div>
    <div className="git-tools-row">
      <strong>{markers ? '请移除残留的冲突标记' : '仅在确认后写入工作区并暂存'}</strong>
      <Button variant="primary" disabled={disabled || !!remaining.length || markers} onClick={() => save(text)}>确认合并并暂存</Button>
    </div>
  </>
}

// 将工作区投影到每一侧，再按共同的行边界切分真实 Git 版本。
// 自动合并的非冲突改动只影响对齐，不能进入“采用一侧”的替换文本。
function alignSide(chunks: string[], source: string) {
  const lines = source.match(/[^\n]*\n|[^\n]+$/g) ?? []
  const changes = diffLines(chunks.join(''), source, { stripTrailingCr: true, maxEditLength: 2000 })
  const boundaries = [0]
  let row = 0
  for (const change of changes ?? []) {
    if (change.added) {
      row += change.count
      boundaries[boundaries.length - 1] = row
    } else {
      for (let n = 0; n < change.count; n++) boundaries.push(change.removed ? row : ++row)
    }
  }
  let offset = 0
  let start = 0
  return chunks.map((chunk, i) => {
    offset += chunk.split('\n').length - Number(!chunk || chunk.endsWith('\n'))
    const end = i === chunks.length - 1 ? lines.length : boundaries[offset] ?? Math.min(offset, lines.length)
    const slice = lines.slice(start, end).join('')
    start = end
    return slice
  })
}

export function mergeBlocks(file: GitConflict, reversed: boolean) {
  const chunks: { initial: string; local: string; incoming: string; conflict: boolean; ordinal: number }[] = []
  let cursor = 0
  function context(initial: string) {
    chunks.push({ initial, local: initial, incoming: initial, conflict: false, ordinal: -1 })
  }
  for (const [ordinal, part] of conflictParts(file.working).entries()) {
    if (part.start > cursor) context(file.working.slice(cursor, part.start))
    chunks.push({ initial: '', conflict: true, ordinal,
      local: reversed ? part.theirs : part.ours, incoming: reversed ? part.ours : part.theirs })
    cursor = part.end
  }
  if (cursor < file.working.length || !chunks.length) context(file.working.slice(cursor))
  const left = alignSide(chunks.map(c => c.local), reversed ? file.theirs : file.ours)
  const right = alignSide(chunks.map(c => c.incoming), reversed ? file.ours : file.theirs)
  return chunks.map((c, i) => ({ ...c, left: left[i]!, right: right[i]! }))
}
