import { useEffect, useRef, useState } from 'react'
import type { SkillInfo } from '@nioma/protocol'
import { Checkbox, Portal, Tooltip } from '../ui'
import { useAnchoredPosition, useOutsideClick } from '../ui/hooks'

function WandIcon(): React.JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m15 4 5 5L7 22l-5-5z" />
      <path d="m14 7 3 3" />
      <path d="M5 6v4M3 8h4M19 14v4M17 16h4" />
    </svg>
  )
}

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

interface SkillPinSelectorProps {
  /** 技能库全量（含未启用的）：指定一个未启用技能等于该会话临时激活。 */
  skills: SkillInfo[]
  /** 当前会话已指定的技能名。 */
  pins: string[]
  busy?: boolean
  onSelect: (names: string[]) => void
}

/**
 * Composer control for one conversation's skill pins.
 *
 * Pins are an additional signal, not a whitelist: pinned skills are listed
 * first in the prompt catalog and preferred when several skills match, while
 * the rest of the activated catalog stays discoverable. The popover follows
 * the same portal + anchored-position + outside-click contract as McpSelector.
 */
export function SkillPinSelector({
  skills,
  pins,
  busy = false,
  onSelect,
}: SkillPinSelectorProps): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const popupRef = useRef<HTMLDivElement>(null)

  const position = useAnchoredPosition({
    open,
    triggerRef: rootRef,
    popupRef,
    placement: 'bottom-start',
    gap: 8,
    minWidth: 296,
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

  // 指定的排前面，其余按库内顺序（名称字母序）。
  const ordered = [...skills].sort((a, b) => {
    const ap = pins.includes(a.name) ? 0 : 1
    const bp = pins.includes(b.name) ? 0 : 1
    return ap - bp || a.name.localeCompare(b.name)
  })
  const missing = pins.filter((name) => !skills.some((skill) => skill.name === name))
  const label = pins.length > 0 ? `技能 · ${pins.length}` : '技能'

  function toggle(name: string, checked: boolean): void {
    const next = checked
      ? [...pins.filter((item) => item !== name), name]
      : pins.filter((item) => item !== name)
    onSelect(next)
  }

  return (
    <div className="skill-picker" ref={rootRef}>
      <Tooltip
        disabled={open}
        label={
          skills.length === 0
            ? '技能库为空：技能页可导入 SKILL.md'
            : `指定技能：${pins.length > 0 ? pins.join('、') : '未指定'}（多个技能匹配时优先采用指定的；下一轮生效）`
        }
      >
        <button
          type="button"
          className={`skill-trigger${open ? ' open' : ''}${pins.length > 0 ? ' is-picked' : ''}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          disabled={busy}
          onClick={() => setOpen((previous) => !previous)}
        >
          <WandIcon />
          <span className="skill-trigger-name">{label}</span>
          <ChevronIcon open={open} />
        </button>
      </Tooltip>

      {open ? (
        <Portal>
          <div
            className="skill-popover"
            role="dialog"
            aria-label="指定技能"
            ref={popupRef}
            style={position}
          >
            {skills.length === 0 ? (
              <p className="skill-popover-note">
                技能库还是空的。到「技能」页导入 SKILL.md 后，可以在这里为当前会话指定。
              </p>
            ) : (
              <div className="skill-pin-picks">
                {ordered.map((skill) => (
                  <Checkbox
                    key={`${skill.source}:${skill.name}`}
                    checked={pins.includes(skill.name)}
                    onChange={(checked) => toggle(skill.name, checked)}
                    description={skill.description}
                    aria-label={skill.name}
                  >
                    {skill.name}
                    {skill.global ? null : <span className="skill-pin-inactive">未全局启用</span>}
                  </Checkbox>
                ))}
              </div>
            )}
            {missing.length > 0 ? (
              <p className="skill-popover-warn">
                {missing.length} 个已指定技能不在库中（{missing.join('、')}），本轮自动跳过。
              </p>
            ) : null}
            <p className="skill-popover-hint">
              指定技能优先采用；其余已激活技能仍可自动发现 · 下一轮生效
            </p>
          </div>
        </Portal>
      ) : null}
    </div>
  )
}