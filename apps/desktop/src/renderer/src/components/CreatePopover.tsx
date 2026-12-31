import { useState } from 'react'
import { Popover } from '../ui'

export interface CreatePopoverItem {
  id: string
  label: string
  /** 一句说明：让用户点之前就知道这个入口会做什么。 */
  description: string
  onSelect: () => void
}

export interface CreatePopoverProps {
  /** 无障碍名称，同时作为触发按钮的 aria-label 与 title。 */
  label: string
  /** 触发按钮的类名（沿用原来 ＋ 按钮的外观）。 */
  triggerClassName?: string
  /** 触发按钮内容，通常是 ＋。 */
  triggerContent: React.ReactNode
  items: CreatePopoverItem[]
}

/**
 * 侧栏标题右侧「新建」入口的气泡：把并列的新建方式收进一个 Popover，
 * 每条带一句说明。点选后先关闭气泡再执行动作，避免弹窗与气泡叠在一起。
 */
export function CreatePopover({
  label,
  triggerClassName,
  triggerContent,
  items,
}: CreatePopoverProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  return (
    <Popover
      label={label}
      open={open}
      onOpenChange={setOpen}
      maxWidth={300}
      trigger={
        <button
          type="button"
          className={triggerClassName}
          aria-label={label}
          title={label}
        >
          {triggerContent}
        </button>
      }
    >
      <div className="create-popover">
        {items.map((item) => (
          <button
            key={item.id}
            type="button"
            className="create-popover-item"
            onClick={() => {
              setOpen(false)
              item.onSelect()
            }}
          >
            <strong className="create-popover-label">{item.label}</strong>
            <span className="create-popover-desc">{item.description}</span>
          </button>
        ))}
      </div>
    </Popover>
  )
}
