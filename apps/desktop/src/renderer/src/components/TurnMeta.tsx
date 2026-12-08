import type { AttachmentInfo, ChangedFile, TurnDeliverable, TurnInteraction } from '@nioma/protocol'
import { checkDeliverables } from '@nioma/protocol'
import type { ChatStatus } from '../atoms/chat-atoms'
import { Tooltip } from '../ui'

/**
 * 一轮回复的元信息：交互摘要、交付对账、附件列表、状态文案。
 *
 * 从 ChatView 里拆出来的第一块：这些都是「只吃 props、不碰会话状态」的展示层，
 * 放在入口文件里只会让 2000 行的组件继续膨胀。状态与事件仍留在 ChatView。
 */

export function statusLabel(status: ChatStatus): string {
  switch (status) {
    case 'done':
      return '完成'
    case 'stopped':
      return '已停止'
    case 'failed':
      return '失败'
    case 'interrupted':
      return '已中断'
    default:
      return ''
  }
}

/**
 * How the human-in-the-loop moments of this turn ended.
 *
 * Restored from the session log, so a rewind or a reload does not lose the
 * answer to "why was that command rejected". Kept to one compact chip: the
 * detail belongs in the tooltip, not in the reading path.
 */
export function TurnInteractions({
  interactions,
}: {
  interactions?: TurnInteraction[]
}): React.JSX.Element | null {
  if (!interactions?.length) return null

  const counts = { approved: 0, denied: 0, answered: 0, unanswered: 0 }
  let planApproved = 0
  let planDenied = 0
  for (const item of interactions) {
    if (item.kind === 'plan') {
      if (item.verdict === 'approved') planApproved += 1
      else planDenied += 1
      continue
    }
    counts[item.verdict] += 1
  }

  const parts: string[] = []
  if (planApproved > 0) parts.push(`方案批准 ${planApproved}`)
  if (planDenied > 0) parts.push(`方案未批 ${planDenied}`)
  if (counts.approved > 0) parts.push(`批准 ${counts.approved}`)
  if (counts.denied > 0) parts.push(`拒绝 ${counts.denied}`)
  if (counts.answered > 0) parts.push(`已答 ${counts.answered}`)
  if (counts.unanswered > 0) parts.push(`未答 ${counts.unanswered}`)

  const detail = interactions
    .map((item) => {
      const what =
        item.kind === 'approval'
          ? `${item.verdict === 'approved' ? '批准' : '拒绝'} · ${item.ruleTitle ?? item.tool ?? '命令'}`
          : item.kind === 'plan'
            ? `${item.verdict === 'approved' ? '批准' : '未批准'}方案 · ${(item.plan?.goal ?? '执行方案').slice(0, 40)}`
            : item.verdict === 'answered'
              ? '回答问题'
              : '问题未答'
      const who =
        item.source === 'session-allowlist'
          ? '（本会话已允许）'
          : item.source === 'timeout'
            ? '（超时）'
            : item.source === 'cancelled'
              ? '（已中断）'
              : ''
      // 问答内容跟着交互事实一起回放：用户想复查的往往是“我到底选了哪个”。
      const asked = (item.answers ?? [])
        .map((answer) => {
          const picked = answer.picks.length > 0 ? answer.picks.join('、') : '未选择'
          return `\n  ${answer.header || answer.question}：${picked}`
        })
        .join('')
      return `${what}${who}${asked}`
    })
    .join('\n')

  return (
    <div className="message-interactions">
      <Tooltip label={detail}>
        <span className="interaction-chip">
          交互 · {parts.join(' / ')}
        </span>
      </Tooltip>
    </div>
  )
}

/**
 * 交付声明与改动流的对账摘要。
 *
 * 只显示一份紧凑的 chip，明细放进 tooltip：用户先要知道「对得上吗」，再决定
 * 要不要逐条看。没有声明时不渲染——不能把“没声明”显示成“没有交付”。
 */
export function TurnDeliverables({
  deliverables,
  changes,
}: {
  deliverables?: TurnDeliverable[]
  changes: ChangedFile[]
}): React.JSX.Element | null {
  if (!deliverables?.length) return null

  const report = checkDeliverables(deliverables, changes)
  const parts = [`交付 ${deliverables.length}`]
  if (report.matched > 0) parts.push(`一致 ${report.matched}`)
  if (report.declaredOnly > 0) parts.push(`仅声明 ${report.declaredOnly}`)
  if (report.changedOnly > 0) parts.push(`未声明 ${report.changedOnly}`)

  const label = { matched: '一致', 'declared-only': '声明了但没改动', 'changed-only': '改了但没声明' }
  const detail = report.items
    .map((item) => {
      const size =
        item.status === 'declared-only'
          ? ''
          : ` (+${item.added ?? 0}/-${item.removed ?? 0})`
      return `${label[item.status]} · ${item.path}${size}${item.note ? `\n  ${item.note}` : ''}`
    })
    .join('\n')

  return (
    <div className="message-interactions">
      <Tooltip label={detail}>
        <span className="interaction-chip">交付 · {parts.join(' / ')}</span>
      </Tooltip>
    </div>
  )
}

export function MessageAttachments({
  attachments,
}: {
  attachments?: AttachmentInfo[]
}): React.JSX.Element | null {
  if (!attachments?.length) return null
  return (
    <div className="message-attachments" aria-label="本轮发送的附件">
      {attachments.map((attachment) => (
        <span key={attachment.id} className="message-attachment" title={attachment.name}>
          {attachment.kind === 'image' ? '图片' : '附件'} · {attachment.name}
        </span>
      ))}
    </div>
  )
}

