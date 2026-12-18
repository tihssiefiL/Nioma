import { useEffect, useId, useState } from 'react'
import type { ProjectCreateInput, ProjectInfo, ProjectParentPick } from '@nioma/protocol'
import { Input, Modal } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

export interface ProjectCreateDialogProps {
  open: boolean
  onClose: () => void
  /** 创建成功后回调：由调用方刷新列表并选中新项目。 */
  onCreated: (project: ProjectInfo) => void
}

/**
 * 「创建空白项目」对话框：填名称即可，位置可选。
 *
 * 不选位置时项目落在默认目录下的同名文件夹（主进程返回，开发态与正式安装各一份），
 * 选了位置就直接用所选文件夹作为项目目录，项目名称仅用作显示名。
 * 位置由主进程解析，渲染层只拿展示用路径与一次性 token。
 */
export function ProjectCreateDialog({ open, onClose, onCreated }: ProjectCreateDialogProps): React.JSX.Element {
  const [name, setName] = useState('')
  const [parent, setParent] = useState<ProjectParentPick | null>(null)
  const [defaultParent, setDefaultParent] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const formId = useId()

  // 默认位置只在打开时取一次：它是配置目录下的固定路径，不随表单变化。
  useEffect(() => {
    if (!open) return
    let cancelled = false
    void window.nioma.projects
      .defaultParent()
      .then((path) => {
        if (!cancelled) setDefaultParent(path)
      })
      .catch(() => {
        // 取不到就只显示「默认位置」文案，不挡创建：创建时主进程自己会算这个路径。
        if (!cancelled) setDefaultParent('')
      })
    return () => {
      cancelled = true
    }
  }, [open])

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
    if (busy || !name.trim()) return
    setBusy(true)
    setError('')
    try {
      const input: ProjectCreateInput = { name }
      if (parent) input.token = parent.token
      const project = await window.nioma.projects.create(input)
      onCreated(project)
      onClose()
    } catch (cause) {
      setError(formatIpcError(cause, '创建项目失败'))
    } finally {
      setBusy(false)
    }
  }

  const location = parent ? parent.path : defaultParent

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose()
      }}
      title="创建空白项目"
      description="填写名称；不选位置时，项目建在默认目录下的同名文件夹里。"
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
            disabled={busy || !name.trim()}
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
          <span>位置{parent ? '' : '（默认）'}</span>
          <div className="project-create-location">
            <span className="project-create-path" title={location}>
              {location || '默认位置'}
            </span>
            <button
              type="button"
              className="ghost"
              disabled={busy}
              onClick={() => void pickLocation()}
            >
              {parent ? '重新选择' : '选择位置'}
            </button>
            {parent ? (
              <button type="button" className="ghost" disabled={busy} onClick={() => setParent(null)}>
                用默认
              </button>
            ) : null}
          </div>
          <p className="project-create-hint">
            {parent
              ? '所选文件夹直接作为项目目录，项目名称仅用于显示。'
              : '不选位置时，项目建在默认目录下的同名文件夹里。'}
          </p>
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
