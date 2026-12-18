import { CheckIcon } from '../ui/icons'
import { useAtom, useAtomValue } from 'jotai'
import { queueSaveFailedAtom, turnQueuesAtom, type Queue } from '../atoms/turn-queues'
import { useEffect, useRef, useState } from 'react'
import { Button, Modal, Textarea, Tooltip, notify } from '../ui'
import type { ChatStatus } from '../atoms/chat-atoms'

const empty: Queue = { items: [], paused: false }

export function useTurnQueue(key: string, status: ChatStatus, ready: boolean, send: (text: string) => Promise<boolean>) {
  const [all, set] = useAtom(turnQueuesAtom)
  const queue = all[key] ?? empty
  const busy = useRef(false)
  function update(change: (current: Queue) => Queue) {
    set(prev => ({ ...prev, [key]: change(prev[key] ?? empty) }))
  }
  const [pending, setPending] = useState(false)
  useEffect(() => {
    const first = queue.items[0]
    if (!first || busy.current || queue.paused || !ready) return
    if (status === 'streaming' || status === 'running') return
    if (!queue.resume && status !== 'done') {
      update(q => ({ ...q, paused: true }))
      return
    }
    busy.current = true
    setPending(true)
    void send(first).catch(() => false).then(ok => {
      update(q => ok ? { ...q, resume: false, items: q.items.slice(1) } : { ...q, resume: false, paused: true })
      busy.current = false
      setPending(false)
    })
  }, [queue, status, ready, send])
  return {
    queue, pending, update,
    toggle() {
      update(q => ({ ...q, paused: !q.paused,
        resume: q.paused && status !== 'streaming' && status !== 'running' }))
    },
    push(text: string) {
      update(q => ({ items: [...q.items, text], paused: q.items.length > 0 && q.paused }))
    },
  }
}

export function AutoChecks({ project, checks, save }: {
  project: string
  checks: string[]
  save: (commands: string[]) => void
}) {
  const [value, setValue] = useState<string | null>(null)
  const commands = (value ?? '').split('\n').map(line => line.trim()).filter(Boolean)
  const valid = commands.length <= 10 && commands.every(c => c.length <= 1000)
  const label = '自动验收 · ' + (checks.length ? checks.length + ' 条命令' : '关')
  return <>
    <Tooltip label={label}>
      <Button variant="ghost" className={checks.length ? 'auto-checks is-on' : 'auto-checks'}
        aria-label={label} aria-haspopup="dialog" onClick={() => setValue(checks.join('\n'))}>
        <CheckIcon className="auto-check-icon" />
        <span>自动验收 · {checks.length || '关'}</span>
      </Button>
    </Tooltip>
    {value !== null && <Modal open onClose={() => setValue(null)} title={'自动验收 · ' + project}
      footer={<div className="ui-modal-actions">
        <Button onClick={() => setValue(null)}>取消</Button>
        <Button variant="primary" disabled={!valid} onClick={() => {
          try { save(commands) } catch { notify.error({ title: '无法保存验收设置' }); return }
          setValue(null)
        }}>保存</Button>
      </div>}>
      <p>从下一轮起，Agent 通过文件工具修改文件并成功完成后，按顺序执行以下命令。沿用命令审批，失败即停。每行一条，最多 10 条，每条最多 1000 字。清空保存可关闭。</p>
      <Textarea aria-label="验收命令" rows={5} value={value} onChange={setValue}
        placeholder={'bun run typecheck\nbun run test'} />
    </Modal>}
  </>
}

export function TurnActions({ state, busy, canSend, onQueue, onSteer }: {
  state: ReturnType<typeof useTurnQueue>
  busy: boolean
  canSend: boolean
  onQueue: () => void
  onSteer: () => void
}) {
  const saveFailed = useAtomValue(queueSaveFailedAtom)
  const [editing, setEditing] = useState<number | null>(null)
  const [value, setValue] = useState('')
  const { queue, update, pending } = state
  const locked = pending || editing !== null
  if (!saveFailed && !queue.items.length && !busy && editing === null) return null
  return <div className="turn-actions">
    {saveFailed && <span role="alert">队列未能保存，重启后可能丢失或恢复旧消息。</span>}
    {queue.items.length > 0 && <div className="turn-queue">
      <div>等待发送 · {queue.items.length} · 仅当前会话打开时自动发送 {queue.paused && '（已暂停）'}
        <Button variant="ghost" disabled={locked} onClick={state.toggle}>{queue.paused ? '继续' : '暂停'}</Button>
      </div>
      {queue.items.map((text, i) => <div key={i}>
        <span title={text}>{i + 1}. {text}</span>
        <Button variant="ghost" disabled={locked || !i} onClick={() => update(q => {
          const items = [...q.items]
          items.splice(i - 1, 0, ...items.splice(i, 1))
          return { ...q, items }
        })}>上移</Button>
        <Button variant="ghost" disabled={locked} onClick={() => { update(q => ({ ...q, paused: true })); setEditing(i); setValue(text) }}>编辑</Button>
        <Button variant="ghost" disabled={locked} onClick={() => update(q => ({ ...q, items: q.items.filter((_, n) => n !== i) }))}>移除</Button>
      </div>)}
    </div>}
    {busy && <>
      <Button variant="ghost" disabled={!canSend} onClick={onSteer}>追加到本轮</Button>
      <Button disabled={!canSend} onClick={onQueue}>排队发送 ↵</Button>
    </>}
    {editing !== null && <Modal open onClose={() => setEditing(null)}
      title="编辑排队消息"
      footer={<div className="ui-modal-actions">
        <Button onClick={() => setEditing(null)}>取消</Button>
        <Button variant="primary" disabled={!value.trim()} onClick={() => {
          update(q => ({ ...q, items: q.items.map((item, n) => n === editing ? value.trim() : item) }))
          setEditing(null)
        }}>保存</Button>
      </div>}>
      <Textarea aria-label="排队消息" rows={5} value={value} onChange={setValue} />
    </Modal>}
  </div>
}
