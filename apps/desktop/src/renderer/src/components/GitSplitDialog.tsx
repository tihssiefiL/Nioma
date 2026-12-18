import { useState } from 'react'
import type { GitSplitPlan } from '@nioma/protocol'
import { Button, Input, Modal, Select } from '../ui'

interface Props {
  initial: GitSplitPlan
  busy: boolean
  close: () => void
  submit: (plan: GitSplitPlan) => void
}

export function GitSplitDialog({ initial, busy, close, submit }: Props) {
  const [groups, setGroups] = useState(initial.groups)
  const valid = groups.length > 1 && groups.every((group) => group.message.trim() && group.paths.length > 0)
  function reorder(index: number, delta: number) {
    const copy = groups.slice()
    copy.splice(index + delta, 0, ...copy.splice(index, 1))
    setGroups(copy)
  }
  function move(path: string, to: number) {
    const next = groups.map((group) => ({ ...group, paths: group.paths.filter((file) => file !== path) }))
    if (to === groups.length) next.push({ message: '', paths: [] })
    next[to]!.paths.push(path)
    setGroups(next.filter((group) => group.paths.length))
  }
  return (
    <Modal open title="拆分暂存区" size="lg" onClose={() => { if (!busy) close() }}
      description={initial.model ? '分组建议来自 ' + initial.model : initial.note}
      showClose={!busy}
      footer={<div className="ui-modal-actions">
        <Button variant="ghost" disabled={busy} onClick={close}>取消</Button>
        <Button variant="primary" disabled={!valid || busy} onClick={() => submit({ ...initial, groups })}>
          {busy ? '提交中…' : `按顺序提交 ${groups.length} 次`}
        </Button>
      </div>}>
      <p className="muted">仅使用已暂存内容。可调整顺序、标题和文件分组。中途失败会保留已完成的提交，剩余改动仍在暂存区。</p>
      {groups.map((group, index) => (
        <section className="git-split-group" key={index}>
          <header>
            <strong>#{index + 1}</strong>
            <Input aria-label={`第 ${index + 1} 次提交信息`} disabled={busy} value={group.message}
              placeholder="填写提交信息" onChange={(message) => setGroups(groups.map((g, i) => i === index ? { ...g, message } : g))} />
            <Button variant="ghost" aria-label={`上移第 ${index + 1} 组`} disabled={busy || !index} onClick={() => reorder(index, -1)}>↑</Button>
            <Button variant="ghost" aria-label={`下移第 ${index + 1} 组`} disabled={busy || index === groups.length - 1} onClick={() => reorder(index, 1)}>↓</Button>
          </header>
          {group.paths.map((path) => (
            <div key={path} className="git-split-file">
              <code>{path}</code>
              <Select size="sm" aria-label={path + ' 所属分组'} disabled={busy} value={String(index)}
                options={[
                  ...groups.map((item, i) => ({ label: '第 ' + (i + 1) + ' 组', value: String(i), description: item.message })),
                  { label: '新建分组', value: String(groups.length), disabled: group.paths.length === 1 },
                ]} onChange={(value) => move(path, Number(value))} />
            </div>
          ))}
        </section>
      ))}
    </Modal>
  )
}
