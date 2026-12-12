import type { ExpertProfile } from '@nioma/protocol'
import { MAX_EXPERTS_PER_ANALYSIS } from '@nioma/protocol'

export interface ExpertPickerProps {
  experts: ExpertProfile[]
  /** 已勾选的专家 id。 */
  selected: string[]
  onChange: (next: string[]) => void
  /**
   * 当前分析阵容：卡片上标「阵容内」，让人分清「本来就参与」与「这次新加的」。
   */
  rosterIds?: string[]
  /** 按需求推荐的阵容：只做标记，不锁定选择。 */
  recommendedIds?: string[]
  /** 没有可用专家时的去处（打开设置里的专家分区）。 */
  onManage?: () => void
  disabled?: boolean
}

/** 卡片上的一句话授权说明：分析阶段一律只读，工具列表决定它能看什么。 */
function readonlyHint(expert: ExpertProfile): string {
  const tools = expert.allowedTools.length > 0 ? expert.allowedTools.join(' · ') : '未声明工具'
  return `只读 · ${tools}`
}

/**
 * 专家多选卡片。
 *
 * 之前是一列 Checkbox + 三行灰色小字，选择状态与「能做什么」混在一起很难扫读。
 * 改成卡片：名字和勾选态一眼可见，描述独立成行，能力与工具作为底部两行元信息；
 * 达到上限时未选中的卡片直接置灰，而不是点了没反应。
 */
export function ExpertPicker({
  experts,
  selected,
  onChange,
  rosterIds,
  recommendedIds,
  onManage,
  disabled = false,
}: ExpertPickerProps): React.JSX.Element {
  const full = selected.length >= MAX_EXPERTS_PER_ANALYSIS
  const roster = new Set(rosterIds ?? [])
  const recommended = new Set(recommendedIds ?? [])

  function toggle(id: string): void {
    if (disabled) return
    if (selected.includes(id)) {
      onChange(selected.filter((item) => item !== id))
      return
    }
    if (full) return
    onChange([...selected, id])
  }

  if (experts.length === 0) {
    return (
      <div className="expert-picker-empty">
        <p className="muted">还没有启用的专家：先启用或新建一位角色。</p>
        {onManage ? (
          <button type="button" className="ghost" onClick={onManage}>
            去设置里管理专家
          </button>
        ) : null}
      </div>
    )
  }

  return (
    <div className="expert-picker" role="group" aria-label="参与专家">
      {experts.map((expert) => {
        const checked = selected.includes(expert.id)
        const blocked = !checked && full
        return (
          <button
            key={expert.id}
            type="button"
            className={`expert-card${checked ? ' is-picked' : ''}`}
            role="checkbox"
            aria-checked={checked}
            aria-disabled={disabled || blocked}
            disabled={disabled || blocked}
            onClick={() => toggle(expert.id)}
          >
            <span className="expert-card-top">
              <span className="expert-card-name">{expert.name}</span>
              {recommended.has(expert.id) ? <span className="expert-card-tag">推荐</span> : null}
              {roster.has(expert.id) ? <span className="expert-card-tag">阵容内</span> : null}
              <span className={`expert-card-check${checked ? ' is-on' : ''}`} aria-hidden="true">
                {checked ? '✓' : ''}
              </span>
            </span>
            <span className="expert-card-desc">{expert.description || '未填写说明'}</span>
            <span className="expert-card-caps">
              {expert.capabilities.length > 0 ? expert.capabilities.join(' · ') : '未声明能力'}
            </span>
            <span className="expert-card-hint">{readonlyHint(expert)}</span>
          </button>
        )
      })}
    </div>
  )
}
