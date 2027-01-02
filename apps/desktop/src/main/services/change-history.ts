import type { ChangeHistoryEntry, TurnRecord } from '@nioma/protocol'

/**
 * O12：改动历史 IPC 只返回侧栏/审查需要的字段。
 * 旧实现把 TurnRecord 整份（正文、工具步骤、附件、思维链摘要等）都发给渲染层；
 * 改动列表只需要 id/输入标题/时间/状态与 changes。返回新对象，不修改入参。
 */
export function buildChangeHistory(
  turns: readonly TurnRecord[],
  visibleTurnIds: ReadonlySet<string>,
): ChangeHistoryEntry[] {
  const entries: ChangeHistoryEntry[] = []
  for (const turn of turns) {
    if (turn.changes.length === 0) continue
    entries.push({
      hidden: !visibleTurnIds.has(turn.id),
      turn: {
        id: turn.id,
        input: turn.input,
        status: turn.status,
        startedAt: turn.startedAt,
        finishedAt: turn.finishedAt,
        changes: turn.changes,
      },
    })
  }
  return entries
}
