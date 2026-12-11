import { useEffect, useId, useState } from 'react'
import type { ProjectInfo, ProjectParentPick } from '@nioma/protocol'
import { Input, Modal } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

export interface ProjectCreateDialogProps {
  open: boolean
  onClose: () => void
  /** 创建成功后回调：由调用方刷新列表并选中新项目。 */
  onCreated: (project: ProjectInfo) => void
}

/**
 * 「创建空白项目」对话框：填名称、选位置，主进程在该位置建一个空目录并登记为项目。
 *
 * 位置必须先在原生选择框里选一次：目录是在主进程建的，渲染层只拿展示用路径与
 * 一次性 token，不传绝对路径回去。
 */
export function ProjectCreateDialog({ open, onClose, onCreated }: ProjectCreateDialogProps): React.JSX.Element {
  const [name, setName] = useState('')
  const [parent, setParent] = useState<ProjectParentPick | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const formId = useId()

  // 关闭后清空：下次打开是干净的表单，不会带着上一次的名称与位置。
  useEffect(() => {
    if (open) return
    setName('')
    setParent(null)
    setBusy(false)
    setError('')
  }, [open])

  async function pickLocation(): Promise<void> {
    if (busy) return
    try {
      const picked = await window.nioma.projects.pickParent()
      if (picked) {
        setParent(picked)
        setError('')
      }
    } catch (cause) {
      setError(formatIpcError(cause, '选择位置失败'))
    }
  }

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (busy || !parent || !name.trim()) return
    setBusy(true)
    setError('')
    try {
      const project = await window.nioma.projects.create({ name, token: parent.token })
      onCreated(project)
      onClose()
    } catch (cause) {
      setError(formatIpcError(cause, '创建项目失败'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose()
      }}
      title="创建空白项目"
      description="填写名称并选择位置，应用会在该位置新建一个空文件夹作为项目。"
      size="sm"
      footer={
        <>
          <button
            type="button"
            className="ui-button ui-button-ghost"
            disabled={busy}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="submit"
            form={formId}
            className="ui-button ui-button-primary"
            disabled={busy || !name.trim() || !parent}
          >
            {busy ? '创建中…' : '创建'}
          </button>
        </>
      }
    >
      <form id={formId} className="project-create-form" onSubmit={(event) => void submit(event)}>
        <label className="project-create-field">
          <span>项目名称</span>
          <Input
            aria-label="项目名称"
            size="sm"
            placeholder="例如 nioma-demo"
            value={name}
            disabled={busy}
            onChange={setName}
            autoFocus
          />
        </label>
        <div className="project-create-field">
          <span>位置</span>
          <div className="project-create-location">
            <span className="project-create-path" title={parent?.path}>
              {parent ? parent.path : '尚未选择位置'}
            </span>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => void pickLocation()}
            >
              {parent ? '重新选择' : '选择位置'}
            </button>
          </div>
        </div>
        {error ? (
          <p className="alert error project-create-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  )
}
