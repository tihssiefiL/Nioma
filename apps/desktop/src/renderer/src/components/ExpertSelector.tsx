import { useEffect, useRef, useState } from 'react'
import { Checkbox, Portal, Tooltip } from '../ui'
import { useAnchoredPosition, useOutsideClick } from '../ui/hooks'
import { ExpertsIcon } from '../ui/icons'

function ChevronIcon({ open }: { open: boolean }): React.JSX.Element {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={`model-chevron${open ? ' open' : ''}`}
    >
      <path d="m6 15 6-6 6 6" />
    </svg>
  )
}

interface ExpertSelectorProps {
  /** 全局专家配置：作为会话顾问的候选。 */
  experts: Array<{ id: string; name: string }>
  /** 当前会话绑定的顾问；null 表示没有。 */
  expertId: string | null
  onSelect: (expertId: string | null) => void
  disabled?: boolean
}

/**
 * 会话级顾问选择器。
 *
 * 与技能选择器同构（同样的触发按钮、Portal 弹层、勾选行），只是语义是**单选**：
 * 顾问每轮先给建议，实施仍由主 Agent 完成。`#专家` 仍可在单轮覆盖。
 */
export function ExpertSelector({
  experts,
  expertId,
  onSelect,
  disabled = false,
}: ExpertSelectorProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  const position = useAnchoredPosition({
    open,
    triggerRef: rootRef,
    popupRef,
    placement: 'bottom-start',
    gap: 8,
    minWidth: 280,
    maxWidth: 320,
    maxHeight: 420,
    viewportPadding: 12,
  })
  useOutsideClick([rootRef, popupRef], open, () => setOpen(false))

  useEffect(() => {
    if (!open) return
    function onKeyDown(event: KeyboardEvent): void {
      if (event.key === 'Escape') setOpen(false)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open])

  const current = experts.find((expert) => expert.id === expertId) ?? null
  const label = current ? `顾问 · ${current.name}` : '顾问'

  return (
    <div className="skill-picker" ref={rootRef}>
      <Tooltip
        disabled={open}
        label={
          current
            ? `会话顾问：${current.name}（每轮先给建议，实施仍由 Agent 完成；下一轮生效）`
            : '会话顾问：未指定（可用 #专家 临时引用）'
        }
      >
        <button
          type="button"
          className={`skill-trigger${open ? ' open' : ''}${current ? ' is-picked' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={disabled}
          onClick={() => setOpen((previous) => !previous)}
        >
          <ExpertsIcon className="expert-spark" />
          <span className="skill-trigger-name">{label}</span>
          <ChevronIcon open={open} />
        </button>
      </Tooltip>

      {open ? (
        <Portal>
          <div
            className="skill-popover"
            role="dialog"
            aria-label="会话顾问"
            ref={popupRef}
            style={position}
          >
            {experts.length === 0 ? (
              <p className="skill-popover-note">
                还没有可用的专家。到「设置 → 专家」启用或新建一位，再来绑定。
              </p>
            ) : (
              <div className="skill-pin-picks">
                <Checkbox
                  checked={!expertId}
                  onChange={() => onSelect(null)}
                  description="不使用顾问，按普通 Agent 执行"
                  aria-label="无顾问"
                >
                  无顾问
                </Checkbox>
                {experts.map((expert) => (
                  <Checkbox
                    key={expert.id}
                    checked={expertId === expert.id}
                    onChange={() => onSelect(expertId === expert.id ? null : expert.id)}
                    description="只给建议，不改文件"
                    aria-label={expert.name}
                  >
                    {expert.name}
                    <span className="skill-pin-inactive">只读</span>
                  </Checkbox>
                ))}
              </div>
            )}
            <p className="skill-popover-hint">
              顾问每轮先给出建议，实施仍由 Agent 完成 · 单轮可用 #专家 临时覆盖 · 下一轮生效
            </p>
          </div>
        </Portal>
      ) : null}
    </div>
  )
}
