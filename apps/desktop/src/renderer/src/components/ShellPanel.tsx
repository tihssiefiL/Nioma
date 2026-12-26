import { useEffect, useMemo, useRef, useState } from 'react'
import { useAtomValue, useSetAtom, useStore } from 'jotai'
import {
  emptyShellHistory,
  MAX_DRAFT_CHARS,
  type ShellCommandEntry,
  type ShellCommandPush,
  type ShellHistory,
} from '@nioma/protocol'
import { activeSessionIdAtom } from '../atoms/session-atoms'
import { draftsAtom } from '../atoms/ui-atoms'
import { persistDraft } from '../lib/composer-drafts'
import {
  applyShellPush,
  formatShellDuration,
  isShellErrorLine,
  shellHistoryText,
  shellRecordQuote,
  shellRecordText,
  shellStatusLabel,
} from '../lib/shell-history'

/** 短输出直接摊开；长输出先收起来，由「展开」决定看多少。 */
const AUTO_EXPAND_CHARS = 600

/**
 * 命令记录面板：这个会话跑过的命令，按执行顺序一条一条摊开。
 *
 * 与旧版「Shell 输出窗」的区别是记录按命令分条，而不是一条连续的字符流：
 * 连续几十条命令输出连在一起时，既看不出哪段属于哪条命令，也没法单独复制或
 * 引用其中一条。记录由主进程按会话落盘，重启后仍在这里。
 *
 * 仍然是只读视图：命令只能由模型发起，面板不回写输入，也不改变命令语义，
 * 所以它不是终端，只是终端旁边的命令记录本。
 */
export function ShellPanel(): React.JSX.Element {
  const sessionId = useAtomValue(activeSessionIdAtom)
  const store = useStore()
  const setDrafts = useSetAtom(draftsAtom)
  const [history, setHistory] = useState<ShellHistory | null>(null)
  const [copiedId, setCopiedId] = useState<string | null>(null)
  const [quotedId, setQuotedId] = useState<string | null>(null)
  /** 用户手动展开/收起的记录；缺省按输出长度决定。 */
  const [openIds, setOpenIds] = useState<Record<string, boolean>>({})
  const listRef = useRef<HTMLDivElement | null>(null)
  /** 订阅先于取历史：两者之间的推送先攒着，取回历史后按序追上。 */
  const bufferedRef = useRef<ShellCommandPush[]>([])
  const readyRef = useRef(false)
  const stickToBottomRef = useRef(true)

  useEffect(() => {
    setHistory(null)
    setCopiedId(null)
    setQuotedId(null)
    setOpenIds({})
    bufferedRef.current = []
    readyRef.current = false
    stickToBottomRef.current = true
    if (!sessionId) return

    let cancelled = false
    const off = window.nioma.shell.onCommand((push) => {
      if (push.sessionId !== sessionId) return
      if (!readyRef.current) {
        bufferedRef.current.push(push)
        return
      }
      setHistory((current) => applyShellPush(current ?? emptyShellHistory(sessionId), push))
    })

    void window.nioma.shell
      .history(sessionId)
      .then((snapshot) => {
        if (cancelled) return
        readyRef.current = true
        let next = snapshot
        for (const push of bufferedRef.current) next = applyShellPush(next, push)
        bufferedRef.current = []
        setHistory(next)
      })
      .catch(() => {
        readyRef.current = true
      })

    return () => {
      cancelled = true
      off()
    }
  }, [sessionId])

  const entries = history?.entries ?? []
  const outputLength = entries.reduce((total, entry) => total + entry.output.length, 0)

  // 只在新内容到达时跟随到底部；用户往上翻了就别抢他的滚动位置。
  useEffect(() => {
    const list = listRef.current
    if (!list || !stickToBottomRef.current) return
    list.scrollTop = list.scrollHeight
  }, [entries.length, outputLength])

  function onScroll(): void {
    const list = listRef.current
    if (!list) return
    stickToBottomRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 48
  }

  /** 引用到会话：追加到当前会话的输入框草稿，用户还能继续改。 */
  function quote(entry: ShellCommandEntry): void {
    if (!sessionId) return
    const current = store.get(draftsAtom)[sessionId] ?? ''
    const separator = current.trim() ? '\n\n' : ''
    // 输入框已经写满时不再塞：宁可没反应，也不能把用户已经写好的话截掉。
    const room = MAX_DRAFT_CHARS - current.length - separator.length
    if (room <= 0) return
    const quoteText = shellRecordQuote(entry)
    const next = `${current.replace(/\s+$/, '')}${separator}${quoteText.slice(0, room)}`
    setDrafts((previous) => ({ ...previous, [sessionId]: next }))
    persistDraft(sessionId, next)
    setQuotedId(entry.id)
    setTimeout(() => setQuotedId((current) => (current === entry.id ? null : current)), 1_500)
  }

  async function copy(text: string, id: string): Promise<void> {
    if (!text) return
    await window.nioma.clipboard.write(text)
    setCopiedId(id)
    setTimeout(() => setCopiedId((current) => (current === id ? null : current)), 1_500)
  }

  function toggle(id: string, next: boolean): void {
    setOpenIds((previous) => ({ ...previous, [id]: next }))
  }

  if (!sessionId) {
    return (
      <div className="shell-view">
        <p className="muted shell-empty">先在左侧选一个会话。</p>
      </div>
    )
  }

  const running = entries.filter((entry) => entry.status === 'running').length
  const failed = entries.filter((entry) => entry.status === 'failed' || entry.status === 'timeout').length

  return (
    <div className="shell-view">
      <div className="shell-toolbar">
        <span className="muted shell-meta">
          {entries.length > 0
            ? [
                `${entries.length} 条记录`,
                running > 0 ? `${running} 条执行中` : '',
                failed > 0 ? `${failed} 条失败` : '',
              ]
                .filter(Boolean)
                .join(' · ')
            : '还没有命令记录'}
        </span>
        <button
          type="button"
          className="shell-copy"
          onClick={() => void copy(shellHistoryText(entries), '__all__')}
          disabled={entries.length === 0}
        >
          {copiedId === '__all__' ? '已复制' : '复制全部'}
        </button>
      </div>
      {history?.truncated ? (
        <p className="muted shell-note">更早的记录已超出保留上限，这里只显示最近的这些。</p>
      ) : null}

      {entries.length > 0 ? (
        <div className="shell-records" ref={listRef} onScroll={onScroll}>
          {entries.map((entry) => (
            <ShellRecord
              key={entry.id}
              entry={entry}
              open={openIds[entry.id] ?? entry.output.length <= AUTO_EXPAND_CHARS}
              copied={copiedId === entry.id}
              quoted={quotedId === entry.id}
              onToggle={(next) => toggle(entry.id, next)}
              onCopy={() => void copy(shellRecordText(entry), entry.id)}
              onQuote={() => quote(entry)}
            />
          ))}
        </div>
      ) : (
        <p className="muted shell-empty">
          这个会话还没有跑过命令。Agent 用 <code>bash</code>、<code>shell_run</code> 或后台作业执行时，
          命令与输出会按执行顺序出现在这里，重启后仍然保留。
        </p>
      )}

      <p className="muted shell-note">
        只读记录：命令由 Agent 发起，面板不接受输入。它不是 TTY，全屏交互程序不可用。
      </p>
    </div>
  )
}

/** 一条记录：序号 + 命令 + 状态，下面是可折叠的输出。 */
function ShellRecord({
  entry,
  open,
  copied,
  quoted,
  onToggle,
  onCopy,
  onQuote,
}: {
  entry: ShellCommandEntry
  open: boolean
  copied: boolean
  quoted: boolean
  onToggle: (open: boolean) => void
  onCopy: () => void
  onQuote: () => void
}): React.JSX.Element {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (entry.status !== 'running') return
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [entry.status])
  const end = entry.endedAt ?? now
  const duration = formatShellDuration(entry.startedAt, end)
  const last = entry.lastOutputAt ?? (entry.output ? undefined : entry.startedAt)
  const lines = useMemo(() => entry.output.replace(/\s+$/, '').split('\n'), [entry.output])
  const collapsible = entry.output.length > AUTO_EXPAND_CHARS

  return (
    <article className={`shell-record is-${entry.status}`}>
      <header className="shell-record-head">
        <span className="shell-seq" title={`第 ${entry.seq} 条`}>
          #{entry.seq}
        </span>
        <span className={`shell-source is-${entry.source}`}>
          {entry.source === 'shell' ? 'shell' : 'bash'}
        </span>
        <code className="shell-command">
          <span className="shell-prompt">$</span>
          <span className="shell-command-text">{entry.command}</span>
        </code>
        <span className={`shell-status is-${entry.status}`}>
          {entry.status === 'running' ? <span className="shell-running-dot" aria-hidden="true" /> : null}
          {shellStatusLabel(entry)}
          {duration ? ` · ${duration}` : ''}
          {last !== undefined && end - last >= 60_000
            ? ` · ${entry.status === 'running' ? '已' : '结束前 '}${formatShellDuration(last, end)} 无输出`
            : null}
        </span>
      </header>

      <div className="shell-record-actions">
        <button type="button" className="shell-action" onClick={onCopy}>
          {copied ? '已复制' : '复制'}
        </button>
        <button type="button" className="shell-action" onClick={onQuote}>
          {quoted ? '已引用' : '引用到会话'}
        </button>
        {collapsible ? (
          <button type="button" className="shell-action" onClick={() => onToggle(!open)}>
            {open ? '收起输出' : `展开输出（${entry.output.length.toLocaleString()} 字符）`}
          </button>
        ) : null}
        {entry.cwd ? <span className="shell-cwd">{entry.cwd}</span> : null}
      </div>

      {entry.outputTruncated ? (
        <p className="muted shell-record-note">更早的输出已超出保留上限，这里只剩末尾一段。</p>
      ) : null}

      {open && lines.length > 0 && lines[0] !== '' ? (
        <pre className="shell-output">
          {lines.map((line, index) => (
            <span
              key={`${entry.id}-${index}`}
              className={isShellErrorLine(line) ? 'shell-line shell-line-error' : 'shell-line'}
            >
              {line}
              {'\n'}
            </span>
          ))}
        </pre>
      ) : null}
      {open && (lines.length === 0 || lines[0] === '') && entry.status !== 'running' ? (
        <p className="muted shell-record-note">这条命令没有输出。</p>
      ) : null}
    </article>
  )
}
