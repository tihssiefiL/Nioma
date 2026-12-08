import { useRef, useState } from 'react'
import type { ChangeEvent, DragEvent, KeyboardEvent, ReactNode } from 'react'

export interface UploadProps {
  /** 接受的文件类型，传给隐藏 input 的 accept，如 '.md' 或 'image/*' */
  accept?: string
  multiple?: boolean
  disabled?: boolean
  /** 选中文件后回调；组件不做任何上传/读取，路径解析由调用方负责 */
  onFiles: (files: File[]) => void
  /** 触发按钮文案；dropzone 模式下作为落区主文案 */
  children?: ReactNode
  /** 落区模式：渲染一个可拖入文件的虚线区域，点击也能打开文件选择 */
  dropzone?: boolean
  /** 拖拽悬停态的辅助文案（可选） */
  hint?: ReactNode
  'aria-label'?: string
}

/**
 * 文件选择入口。纯 UI：只把用户选中的 File 列表交回调用方，不读内容、
 * 不发请求，也不依赖 window.nioma。按钮模式复用 kit 的 .ui-button；
 * dropzone 模式渲染虚线落区，拖入与点击走同一条 onFiles 回调。
 */
export function Upload({
  accept,
  multiple = false,
  disabled = false,
  onFiles,
  children,
  dropzone = false,
  hint,
  'aria-label': ariaLabel,
}: UploadProps): React.JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragOver, setDragOver] = useState(false)
  // dragenter/dragleave 在子元素间移动时也会成对触发，用深度计数避免
  // 悬停态在落区内部闪烁。
  const dragDepth = useRef(0)

  function openPicker(): void {
    if (disabled) return
    inputRef.current?.click()
  }

  function emit(files: FileList | null | undefined): void {
    if (!files || files.length === 0) return
    onFiles(Array.from(files))
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>): void {
    emit(event.target.files)
    // 清空 value：否则重复选择同一个文件不会再触发 change。
    event.target.value = ''
  }

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== 'Enter' && event.key !== ' ') return
    // Space 默认会滚动页面，这里只用来触发选择。
    event.preventDefault()
    openPicker()
  }

  function handleDragEnter(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault()
    if (disabled) return
    dragDepth.current += 1
    setDragOver(true)
  }

  function handleDragOver(event: DragEvent<HTMLDivElement>): void {
    // 不 preventDefault 的话浏览器不会把这里当作可放置目标。
    event.preventDefault()
  }

  function handleDragLeave(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault()
    if (disabled) return
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragOver(false)
  }

  function handleDrop(event: DragEvent<HTMLDivElement>): void {
    // 即使禁用也要阻止默认行为，否则浏览器会直接打开拖入的文件。
    event.preventDefault()
    dragDepth.current = 0
    setDragOver(false)
    if (disabled) return
    emit(event.dataTransfer?.files)
  }

  const fileInput = (
    // ui-native-allowed: 隐藏 input 仅用于触发系统文件选择器，无自研替代；
    // AGENTS.md 明确允许保留（display:none + tabIndex=-1，不参与交互）。
    <input
      ref={inputRef}
      type="file"
      className="ui-upload-input"
      accept={accept}
      multiple={multiple}
      disabled={disabled}
      tabIndex={-1}
      aria-hidden="true"
      onChange={handleChange}
    />
  )

  if (!dropzone) {
    return (
      <>
        {fileInput}
        <button
          type="button"
          className="ui-button"
          disabled={disabled}
          aria-label={ariaLabel}
          onClick={openPicker}
        >
          {children ?? '选择文件'}
        </button>
      </>
    )
  }

  return (
    <>
      {fileInput}
      <div
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-disabled={disabled || undefined}
        aria-label={ariaLabel}
        className={`ui-upload-dropzone${dragOver ? ' is-dragover' : ''}${
          disabled ? ' is-disabled' : ''
        }`}
        onClick={openPicker}
        onKeyDown={handleKeyDown}
        onDragEnter={handleDragEnter}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <span className="ui-upload-dropzone-label">{children ?? '点击或拖入文件'}</span>
        {hint !== undefined ? <span className="ui-upload-dropzone-hint">{hint}</span> : null}
      </div>
    </>
  )
}