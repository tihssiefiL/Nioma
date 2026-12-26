/**
 * 多会话审批的按请求草稿。
 *
 * 弹层一次只展示一条待处理交互，切换请求会卸载当前卡片；把用户已经输入的
 * 反馈、ask_user 的选项与步骤按 `interactionId` 暂存，切回来时原样恢复，
 * 不会把 A 会话的说明串到 B 会话，也不会在切走时丢掉。
 *
 * 只在内存，随请求结算/取消清理（见 `removeInteraction`）。
 */
export type AskDraftMode = 'ask' | 'review' | 'skip'

export interface InteractionDraft {
  /** 审批 / 方案弹层的反馈输入。 */
  feedback: string
  /** ask_user 选中项：questionId → 选项标签。 */
  selected: Record<string, string[]>
  /** ask_user 自定义输入：questionId → 文本。 */
  custom: Record<string, string>
  /** ask_user 当前题号。 */
  step: number
  /** ask_user 当前模式（作答 / 复核 / 跳过确认）。 */
  mode: AskDraftMode
}

const drafts = new Map<string, InteractionDraft>()

function emptyDraft(): InteractionDraft {
  return { feedback: '', selected: {}, custom: {}, step: 0, mode: 'ask' }
}

export function getInteractionDraft(interactionId: string): InteractionDraft {
  const existing = drafts.get(interactionId)
  if (existing) return existing
  const created = emptyDraft()
  drafts.set(interactionId, created)
  return created
}

export function dropInteractionDraft(interactionId: string): void {
  drafts.delete(interactionId)
}

/** 仅测试与重置用：清空全部草稿。 */
export function clearInteractionDrafts(): void {
  drafts.clear()
}
