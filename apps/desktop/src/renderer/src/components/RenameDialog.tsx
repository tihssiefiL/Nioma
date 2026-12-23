import { useEffect, useId, useState } from 'react'
import { Input, Modal } from '../ui'
import { formatIpcError } from '../lib/ipc-error'

export interface RenameDialogProps {
  open: boolean
  /** 弹框标题，如「重命名会话」「重命名项目」。 */
  title: string
  description?: string
  /** 输入框的无障碍名称与可见标签。 */
  label: string
  /** 打开时填进输入框的现有名称。 */
  initialValue: string
  /** 提交按钮文案；默认「保存」。 */
  submitText?: string
  onClose: () => void
  /** 保存新名称；抛错时在对话框内展示，不关闭，方便改名后直接重试。 */
  onRename: (value: string) => Promise<void>
}

/**
 * 单字段改名对话框：会话标题与项目名称共用同一套表单。
 *
 * 只在提交时校验并报错，而不是把输入框肉眼可见地「悄悄改掉」：名称是用户自己
 * 敲的，不合法就说明原因；保存成功才关，失败留在原地不丢已输入的内容。
 */
export function RenameDialog({
  open,
  title,
  description,
  label,
  initialValue,
  submitText = '保存',
  onClose,
  onRename,
}: RenameDialogProps): React.JSX.Element {
  const [value, setValue] = useState(initialValue)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const formId = useId()

  // 每次打开都回到当前名称：上次改名失败或取消后残留的草稿不该带来。
  useEffect(() => {
    if (!open) return
    setValue(initialValue)
    setBusy(false)
    setError('')
  }, [open, initialValue])

  // 与主进程同一套归一化：压空白、去首尾。两边不一致时「不变」判定会错。
  const trimmed = value.trim().replace(/\s+/g, ' ')
  const unchanged = trimmed === initialValue.trim()
  const blocked = busy || !trimmed || unchanged

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault()
    if (blocked) return
    setBusy(true)
    setError('')
    try {
      await onRename(trimmed)
      onClose()
    } catch (cause) {
      setError(formatIpcError(cause, '保存失败'))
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
      title={title}
      description={description}
      size="sm"
      footer={
        <>
          <button type="button" className="ui-button ui-button-ghost" disabled={busy} onClick={onClose}>
            取消
          </button>
          <button
            type="submit"
            form={formId}
            className="ui-button ui-button-primary"
            disabled={blocked}
          >
            {busy ? '保存中…' : submitText}
          </button>
        </>
      }
    >
      <form id={formId} onSubmit={(event) => void submit(event)}>
        <label className="project-create-field">
          <span>{label}</span>
          <Input
            aria-label={label}
            size="sm"
            value={value}
            disabled={busy}
            maxLength={60}
            onChange={setValue}
            autoFocus
          />
        </label>
        {error ? (
          <p className="alert error" role="alert">
            {error}
          </p>
        ) : null}
      </form>
    </Modal>
  )
}
