import type { RevertFilePlan } from '@nioma/protocol'
import { Modal } from '../ui'

function DiffBlock({ plan }: { plan: RevertFilePlan }): React.JSX.Element {
  const lines = (plan.diff ?? '').split('\n')
  if (lines.at(-1) === '') lines.pop()
  return (
    <>
      <div className="revert-conflict-head">
        <code>{plan.path}</code>
        <span className="muted">
          {plan.reason === 'missing'
            ? '文件已被移动或删除'
            : plan.reason === 'backup-missing'
              ? '备份缺失，无法还原'
              : plan.reason === 'backup-unavailable'
                ? '备份暂时无法解开（密钥不可用或备份损坏），无法还原'
                : plan.reason === 'unverified'
                ? '旧记录没有内容指纹，需确认后再撤销'
                : '文件在 Agent 修改后又被编辑过'}
        </span>
      </div>
      {lines.length > 0 ? (
        <pre className="change-diff" aria-label={`${plan.path} 的差异`}>
          {lines.map((line, index) => {
            const kind =
              line.startsWith('@@') ||
              line.startsWith('---') ||
              line.startsWith('+++') ||
              line.startsWith('Index:') ||
              line.startsWith('===')
                ? 'meta'
                : line.startsWith('+')
                  ? 'add'
                  : line.startsWith('-')
                    ? 'del'
                    : 'context'
            return (
              <span key={index} className={`change-diff-line ${kind}`}>
                {line || ' '}
                {'\n'}
              </span>
            )
          })}
        </pre>
      ) : null}
    </>
  )
}

/**
 * 撤销冲突确认：不静默覆盖后续编辑，先展示差异，由用户选择。
 */
export function RevertConflictDialog({
  open,
  plans,
  busy,
  canMergeAll,
  onClose,
  onOverwrite,
  onMerge,
}: {
  open: boolean
  plans: RevertFilePlan[]
  busy: boolean
  canMergeAll: boolean
  onClose: () => void
  onOverwrite: () => void
  onMerge: () => void
}): React.JSX.Element | null {
  if (!open || plans.length === 0) return null
  return (
    <Modal
      open
      onClose={busy ? () => undefined : onClose}
      title="撤销前确认"
      description="撤销不会覆盖你在 Agent 修改之后写下的内容，除非你明确选择。"
      size="lg"
      footer={
        <>
          <button type="button" className="ghost" onClick={onClose} disabled={busy}>
            取消
          </button>
          {canMergeAll ? (
            <button type="button" onClick={onMerge} disabled={busy}>
              {busy ? '处理中…' : '合并并撤销'}
            </button>
          ) : null}
          <button type="button" className="danger" onClick={onOverwrite} disabled={busy}>
            {busy ? '处理中…' : '仍然还原'}
          </button>
        </>
      }
    >
      <div className="revert-conflict">
        {plans.map((plan) => (
          <section key={plan.path} className="revert-conflict-file">
            <DiffBlock plan={plan} />
          </section>
        ))}
      </div>
    </Modal>
  )
}
