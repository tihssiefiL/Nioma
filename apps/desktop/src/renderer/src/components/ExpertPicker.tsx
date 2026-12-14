import type { ExpertProfile } from '@nioma/protocol'
import { MAX_EXPERTS_PER_ANALYSIS } from '@nioma/protocol'
import { groupExpertsByCategory } from '../lib/expert-groups'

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
  /**
   * 推荐理由（按专家 id）。
   *
   * 只标「推荐」而不说为什么，用户无法判断该不该信它：推荐错了比不推荐更烦。
   * 这里把命中的需求词与项目栈事实摆在卡片上，让人一眼看出依据。
   */
  reasons?: Record<string, string[]>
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
 *
 * 角色增加到十位后，单层卡片墙找不到人，所以按分类分组显示（产品 / 研发 / 基础设施 /
 * 通用）。分组只影响展示：勾选契约、上限与键盘可达性都不变。不做折叠——折叠会把
 * 「推荐」的卡片藏起来，多一次点击。
 */
export function ExpertPicker({
  experts,
  selected,
  onChange,
  rosterIds,
  recommendedIds,
  reasons,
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

  const groups = groupExpertsByCategory(experts)

  return (
    <div className="expert-picker" role="group" aria-label="参与专家">
      {groups.map((group) => {
        const picked = group.experts.filter((expert) => selected.includes(expert.id)).length
        return (
          <section
            key={group.category}
            className="expert-picker-group"
            aria-label={group.label}
            role="group"
          >
            <div className="expert-picker-group-head">
              <span className="expert-picker-group-title">{group.label}</span>
              <span className="expert-picker-group-count muted">
                已选 {picked}/{group.experts.length}
              </span>
            </div>
            <div className="expert-picker-grid">
              {group.experts.map((expert) => {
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
                    {reasons?.[expert.id]?.length ? (
                      <span className="expert-card-reasons">
                        {reasons[expert.id]?.slice(0, 3).join(' · ')}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </section>
        )
      })}
    </div>
  )
}
