import { useEffect, useId, useState } from 'react'
import type { ProjectInfo } from '@nioma/protocol'
import { Button, Modal, RadioGroup } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

/**
 * 跨安装恢复后的工作区重新绑定/重新授权对话框。
 *
 * 只在用户明确操作时调用主进程的重新绑定 IPC（原生选择器返回一次性 token 或
 * 使用历史原路径）；取消不会改变待授权状态，历史会话与内部数据仍可查看。
 */
export function WorkspaceRebindDialog({
  open,
  project,
  onClose,
  onDone,
}: {
  open: boolean
  project: ProjectInfo | null
  onClose: () => void
  onDone: (project: ProjectInfo) => void
}): React.JSX.Element {
  const formId = useId()
  const [mode, setMode] = useState<'read' | 'write'>('read')
  const [pick, setPick] = useState<{ token: string; path: string } | null>(null)
  const [useOriginal, setUseOriginal] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const originalRoot = project?.workspaceBinding?.originalRoot ?? project?.root ?? ''

  useEffect(() => {
    if (open) return
    setMode('read')
    setPick(null)
    setUseOriginal(false)
    setBusy(false)
    setError('')
  }, [open])

  useEffect(() => {
    if (!open) return
    setMode('read')
    setPick(null)
    setUseOriginal(false)
    setError('')
  }, [open, project?.id])

  async function chooseDirectory(): Promise<void> {
    if (busy) return
    try {
      const picked = await window.nioma.projects.pickWorkspace()
      if (!picked) return
      setPick(picked)
      setUseOriginal(false)
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause, '选择目录失败'))
    }
  }

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (!project || busy) return
    if (!pick && !useOriginal) {
      setError('请选择新的项目目录，或确认使用原目录')
      return
    }
    setBusy(true)
    setError('')
    try {
      const updated = await window.nioma.projects.rebindWorkspace(project.id, {
        mode,
        ...(pick ? { token: pick.token } : { useOriginal: true }),
      })
      onDone(updated)
      onClose()
    } catch (cause) {
      setError(formatIpcError(cause, '重新绑定失败'))
    } finally {
      setBusy(false)
    }
  }

  const pendingLinks = (project?.linkedRoots ?? []).filter((link) => link.authorizationPending)

  return (
    <Modal
      open={open}
      onClose={busy ? () => undefined : onClose}
      title="重新绑定工作区"
      description={
        <span>
          跨安装恢复保留了历史会话与内部数据，但项目目录和外部引用尚未在当前安装获得访问授权。
        </span>
      }
      size="md"
      footer={
        <>
          <Button variant="ghost" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={formId}
            disabled={busy || (!pick && !useOriginal)}
          >
            {busy ? '绑定中…' : mode === 'write' ? '绑定并授权读写' : '绑定并授权只读'}
          </Button>
        </>
      }
    >
      <form id={formId} className="form-stack" onSubmit={(event) => void submit(event)}>
        <div className="form-field">
          <span className="form-label">原项目路径（仅供展示，不会自动授权）</span>
          <code className="rebind-original-path">{originalRoot || '（未记录）'}</code>
        </div>

        <div className="form-field">
          <span className="form-label">当前设备绑定的项目目录</span>
          <div className="rebind-choice-row">
            <Button
              variant={pick ? 'accent' : 'ghost'}
              disabled={busy}
              onClick={() => void chooseDirectory()}
            >
              {pick ? '重新选择目录…' : '选择新的项目目录…'}
            </Button>
            <Button
              variant={useOriginal ? 'accent' : 'ghost'}
              disabled={busy || !originalRoot}
              onClick={() => {
                setPick(null)
                setUseOriginal(true)
                setError('')
              }}
            >
              使用原目录
            </Button>
          </div>
          {pick ? (
            <p className="muted rebind-picked-path">已选择：{pick.path}</p>
          ) : useOriginal ? (
            <p className="muted rebind-picked-path">将校验并绑定：{originalRoot}</p>
          ) : (
            <p className="muted rebind-picked-path">请选择目录；取消不会修改任何授权状态。</p>
          )}
        </div>

        <div className="form-field">
          <span className="form-label">授予项目根权限</span>
          <RadioGroup
            name="workspace-rebind-mode"
            value={mode}
            onChange={(value) => setMode(value === 'write' ? 'write' : 'read')}
            options={[
              {
                value: 'read',
                label: '只读',
                description: '可阅读项目文件，不能修改或执行命令。',
              },
              {
                value: 'write',
                label: '读写（推荐）',
                description: '允许 Agent 修改文件、执行命令与撤销改动。',
              },
            ]}
          />
        </div>

        {pendingLinks.length > 0 ? (
          <p className="muted rebind-links-note">
            外部引用共 {pendingLinks.length} 项需要逐项重新授权，绑定项目后可在文件面板中分别授权或拒绝。
          </p>
        ) : null}
        {error ? (
          <p className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  )
}
