import { CheckIcon } from '../ui/icons'
import { useAtomValue, useSetAtom } from 'jotai'
import { useRef } from 'react'
import { useEffect } from 'react'
import { useState } from 'react'
import { Button, Modal, Textarea, Tooltip, notify } from '../ui'
import {
  applyQueueListAtom,
  applyQueueSnapshotAtom,
  queueSaveFailedAtom,
  turnQueuesAtom,
  type Queue,
} from '../atoms/turn-queues'
import type { ChatStatus } from '../atoms/chat-atoms'

const empty: Queue = { items: [], paused: false }

/**
 * 会话排队：队列与派发都归主进程（手机追加 `sessions/enqueue` 与桌面共用同一个队列）。
 *
 * 渲染层只读同步快照（`AGENT_PUSH.QUEUE`），编辑/移动/移除/暂停全部走**增量操作**
 * 并带队列项 id——不提交整表快照，手机刚追加的消息不会被旧快照覆盖。
 * 何时发出下一条由主进程按本轮结果决定，界面不再自行派发。
 */
export function useTurnQueue(sessionId: string | null, status: ChatStatus) {
  const all = useAtomValue(turnQueuesAtom)
  const applySnapshot = useSetAtom(applyQueueSnapshotAtom)
  const applyList = useSetAtom(applyQueueListAtom)
  const queue = (sessionId ? all[sessionId] : undefined) ?? empty
  useEffect(() => {
    const off = window.nioma.agent?.onQueue?.((snapshot) => applySnapshot(snapshot))
    void window.nioma.agent?.queues?.()
      .then((list) => applyList(list))
      .catch(() => undefined)
    return off
  }, [applySnapshot, applyList])
  const ops = window.nioma.agent
  return {
    queue,
    pending: Boolean(queue.sending),
    toggle() {
      if (!sessionId) return
      const resume = queue.paused && status !== 'streaming' && status !== 'running'
      void ops
        ?.queueSetPaused?.({ sessionId, paused: !queue.paused, ...(resume ? { resume: true } : {}) })
        ?.catch(() => undefined)
    },
    push(text: string) {
      if (!sessionId) return
      void ops?.queueAppend?.({ sessionId, text })?.catch(() => undefined)
    },
    setPaused(paused: boolean, resume?: boolean) {
      if (!sessionId) return
      void ops?.queueSetPaused?.({ sessionId, paused, ...(resume ? { resume: true } : {}) })?.catch(() => undefined)
    },
    move(queueId: string, toIndex: number) {
      if (!sessionId) return
      void ops?.queueMove?.({ sessionId, queueId, toIndex })?.catch(() => undefined)
    },
    edit(queueId: string, text: string) {
      if (!sessionId) return
      void ops?.queueEdit?.({ sessionId, queueId, text })?.catch(() => undefined)
    },
    remove(queueId: string) {
      if (!sessionId) return
      void ops?.queueRemove?.({ sessionId, queueId })?.catch(() => undefined)
    },
    clear() {
      if (!sessionId) return
      void ops?.queueClear?.({ sessionId })?.catch(() => undefined)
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
  const [editing, setEditing] = useState<string | null>(null)
  const [value, setValue] = useState('')
  const { queue, pending } = state
  const locked = pending || editing !== null
  if (!saveFailed && !queue.items.length && !busy && editing === null) return null
  return <div className="turn-actions">
    {saveFailed && <span role="alert">队列未能保存，重启后可能丢失或恢复旧消息。</span>}
    {queue.items.length > 0 && <div className="turn-queue">
      <div>等待发送 · {queue.items.length} · 仅当前会话打开时自动发送 {queue.paused && '（已暂停）'}
        <Button variant="ghost" disabled={locked} onClick={state.toggle}>{queue.paused ? '继续' : '暂停'}</Button>
      </div>
      {queue.items.map((item, i) => <div key={item.id}>
        <span title={item.text}>{i + 1}. {item.text}</span>
        <Button variant="ghost" disabled={locked || !i} onClick={() => state.move(item.id, i - 1)}>上移</Button>
        <Button variant="ghost" disabled={locked} onClick={() => { state.setPaused(true); setEditing(item.id); setValue(item.text) }}>编辑</Button>
        <Button variant="ghost" disabled={locked} onClick={() => state.remove(item.id)}>移除</Button>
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
          state.edit(editing, value.trim())
          setEditing(null)
        }}>保存</Button>
      </div>}>
      <Textarea aria-label="排队消息" rows={5} value={value} onChange={setValue} />
    </Modal>}
  </div>
}
