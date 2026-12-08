import { Fragment } from 'react'
import type {
  AttachmentInfo,
  ChangedFile,
  DeliverableCheck,
  DeliverableReport,
  TurnDeliverable,
  TurnInteraction,
} from '@nioma/protocol'
import { checkDeliverables } from '@nioma/protocol'
import type { ChatStatus } from '../atoms/chat-atoms'
import { Tooltip } from '../ui'

/**
 * 一轮回复的元信息：交互摘要、交付对账、附件列表、状态文案。
 *
 * 从 ChatView 里拆出来的第一块：这些都是「只吃 props、不碰会话状态」的展示层，
 * 放在入口文件里只会让 2000 行的组件继续膨胀。状态与事件仍留在 ChatView。
 */

/** 明细卡片最多列多少行：再多就变成一堵墙，剩下的用一句话交代。 */
const DETAIL_ROWS = 8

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
 * 路径按分隔符断行。
 *
 * 明细里的路径往往是几十个字符的绝对路径，`overflow-wrap: anywhere` 会在任意位置
 * 折行，把 `a14232b4…` 这种目录名切成两截，读起来全是碎片。这里只在 `/` 之后放
 * `<wbr>`，换行点落在目录边界上；超长单段仍由 anywhere 兜底。
 *
 * 家目录换成 `~`：每一行都以同一个 `C:/Users/yangz/` 开头，占掉三分之一宽度却
 * 不带任何信息。
 */
function PathText({ path }: { path: string }): React.JSX.Element {
  const shown = path.replace(/^([A-Za-z]:)?\/Users\/[^/]+\//, '~/')
  const cut = shown.lastIndexOf('/')
  const dir = cut >= 0 ? shown.slice(0, cut + 1) : ''
  const name = cut >= 0 ? shown.slice(cut + 1) : shown
  // 文件名不拆行：`skills-index.backup.json` 被连字符切成两行时看着像两个文件。
  // 只有超长文件名（超过卡片宽度的一仹）才回到可折行，避免溢出气泡。
  return (
    <span className="tooltip-detail-path">
      {dir ? <span className="tooltip-detail-dir">{breakable(dir)}</span> : null}
      <span className={`tooltip-detail-name${name.length <= 48 ? ' is-nowrap' : ''}`}>{name}</span>
    </span>
  )
}

function breakable(text: string): React.JSX.Element[] {
  const segments = text.split('/')
  return segments.map((segment, index) =>
    index < segments.length - 1 ? (
      <Fragment key={index}>
        {segment}/{<wbr />}
      </Fragment>
    ) : (
      <Fragment key={index}>{segment}</Fragment>
    ),
  )
}

const DELIVERABLE_GROUPS = [
  { status: 'matched', title: '一致' },
  { status: 'declared-only', title: '声明了但没改动' },
  { status: 'changed-only', title: '改了但没声明' },
] as const

/**
 * 交付对账明细：按「对得上 / 只声明 / 只改动」分组，路径与行数分列。
 *
 * 一行一个文件、目录压暗文件名提亮，是为了让用户扫一眼就知道哪个路径对不上，
 * 而不是从一段连续文本里自己数。
 */
function DeliverableDetail({ report }: { report: DeliverableReport }): React.JSX.Element {
  let budget = DETAIL_ROWS
  const sections: { status: DeliverableCheck['status']; title: string; total: number; rows: DeliverableCheck[] }[] = []
  for (const group of DELIVERABLE_GROUPS) {
    const items = report.items.filter((item) => item.status === group.status)
    if (items.length === 0 || budget === 0) continue
    const rows = items.slice(0, budget)
    budget -= rows.length
    sections.push({ status: group.status, title: group.title, total: items.length, rows })
  }
  const rest = report.items.length - (DETAIL_ROWS - budget)

  return (
    <div className="tooltip-detail">
      {sections.map((section) => (
        <div key={section.status} className="tooltip-detail-group">
          <div className="tooltip-detail-title">
            {section.title}
            <span className="tooltip-detail-count">{section.total}</span>
          </div>
          {section.rows.map((item) => (
            <div key={item.path} className="tooltip-detail-row">
              <div className="tooltip-detail-main">
                <PathText path={item.path} />
                {item.note ? <span className="tooltip-detail-note">{item.note}</span> : null}
              </div>
              {item.status === 'declared-only' ? null : (
                <span className="tooltip-detail-stat">
                  <span className="change-add">+{item.added ?? 0}</span>
                  <span className="change-del">−{item.removed ?? 0}</span>
                </span>
              )}
            </div>
          ))}
        </div>
      ))}
      {rest > 0 ? <div className="tooltip-detail-more">另有 {rest} 项未列出</div> : null}
    </div>
  )
}

function interactionVerdict(item: TurnInteraction): { text: string; tone: 'ok' | 'deny' } {
  if (item.kind === 'plan') {
    return item.verdict === 'approved'
      ? { text: '批准方案', tone: 'ok' }
      : { text: '未批准方案', tone: 'deny' }
  }
  if (item.kind === 'approval') {
    return item.verdict === 'approved' ? { text: '批准', tone: 'ok' } : { text: '拒绝', tone: 'deny' }
  }
  return item.verdict === 'answered' ? { text: '已回答', tone: 'ok' } : { text: '未回答', tone: 'deny' }
}

function interactionSource(item: TurnInteraction): string | null {
  if (item.source === 'session-allowlist') return '本会话已允许'
  if (item.source === 'timeout') return '超时'
  if (item.source === 'cancelled') return '已中断'
  return null
}

/**
 * 交互回放：每一次批准 / 拒绝 / 问答占一行，问答内容缩进挂在下面。
 *
 * 保留来源（本会话已允许、超时、已中断），因为「用户说不」和「没人回应」是两件事，
 * 事后复查时最容易被误读的就是这一点。
 */
function InteractionDetail({ interactions }: { interactions: TurnInteraction[] }): React.JSX.Element {
  const rows = interactions.slice(0, DETAIL_ROWS)
  const rest = interactions.length - rows.length

  return (
    <div className="tooltip-detail">
      {rows.map((item) => {
        const verdict = interactionVerdict(item)
        const source = interactionSource(item)
        const target =
          item.kind === 'approval'
            ? (item.ruleTitle ?? item.tool)
            : item.kind === 'plan'
              ? item.plan?.goal
              : undefined
        return (
          <div key={item.id} className="tooltip-detail-row">
            <div className="tooltip-detail-main">
              <span className="tooltip-detail-head">
                <span className={`tooltip-detail-verdict is-${verdict.tone}`}>{verdict.text}</span>
                {target ? <span className="tooltip-detail-target">{target}</span> : null}
                {source ? <span className="tooltip-detail-note">{source}</span> : null}
              </span>
              {item.answers?.map((answer, index) => (
                <span key={index} className="tooltip-detail-answer">
                  <span className="tooltip-detail-note">{answer.header || answer.question}</span>
                  <span className="tooltip-detail-picked">
                    {answer.picks.length > 0 ? answer.picks.join('、') : '未选择'}
                  </span>
                </span>
              ))}
            </div>
          </div>
        )
      })}
      {rest > 0 ? <div className="tooltip-detail-more">另有 {rest} 项未列出</div> : null}
    </div>
  )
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

  return (
    <div className="message-interactions">
      <Tooltip variant="detail" label={<InteractionDetail interactions={interactions} />}>
        <span className="interaction-chip">交互 · {parts.join(' · ')}</span>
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

  return (
    <div className="message-interactions">
      <Tooltip variant="detail" label={<DeliverableDetail report={report} />}>
        <span className="interaction-chip">{parts.join(' · ')}</span>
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
