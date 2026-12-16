import { useMemo } from 'react'
import type { GitLogEntry } from '@nioma/protocol'
import { Button } from '../ui'
import { formatRelativeTime } from '../lib/relative-time'

// 每一列记录尚未遇到的父提交。空列可复用，合并时多个子提交连向同一列。
export function historyRows(log: GitLogEntry[]) {
  const lanes: (string | null)[] = []
  function reserve(hash: string): number {
    const existing = lanes.indexOf(hash)
    if (existing >= 0) return existing
    const free = lanes.indexOf(null)
    const index = free < 0 ? lanes.length : free
    lanes[index] = hash
    return index
  }
  return log.map((entry) => {
    const incoming = lanes.includes(entry.hash)
    const lane = reserve(entry.hash)
    const through = lanes.flatMap((hash, i) => hash && i !== lane ? [i] : [])
    lanes[lane] = null
    const parents = (entry.parents ?? []).map((hash, i) => {
      if (i === 0 && !lanes.includes(hash)) lanes[lane] = hash
      return reserve(hash)
    })
    return { entry, lane, through, incoming, parents, width: lanes.length }
  })
}

const colors = ['var(--code-keyword)', 'var(--ok)', 'var(--code-function)', 'var(--code-number)']
const color = (lane: number) => colors[lane % colors.length]
const x = (lane: number) => 9 + lane * 12

export function GitHistory({ log, open }: { log: GitLogEntry[]; open: (hash: string) => void }) {
  const rows = useMemo(() => historyRows(log), [log])
  const width = 6 + (rows.at(-1)?.width ?? 1) * 12
  return (
    <div className="git-log">
      {rows.map(({ entry, lane, through, incoming, parents }) => (
        <Button key={entry.hash} variant="ghost" className="git-history-row" onClick={() => open(entry.hash)}
          title={[entry.subject, entry.refs.join(' · '), entry.author, new Date(entry.at).toLocaleString()].filter(Boolean).join('\n')}>
          <svg width={width} height="54" viewBox={`0 0 ${width} 54`} preserveAspectRatio="none" aria-hidden="true" fill="none" strokeWidth="1.6">
            {through.map((i) => <path key={i} stroke={color(i)} d={`M${x(i)} 0v54`} />)}
            {incoming && <path stroke={color(lane)} d={`M${x(lane)} 0v27`} />}
            {parents.map((i) => <path key={i} stroke={color(i)} d={`M${x(lane)} 27 C${x(lane)} 42 ${x(i)} 36 ${x(i)} 54`} />)}
            <circle cx={x(lane)} cy="27" r={parents.length > 1 ? 4.5 : 3.5} fill={color(lane)} />
          </svg>
          <span className="git-history-content">
            <span className="git-log-subject">{entry.subject || '(无提交信息)'}</span>
            <span className="git-log-meta">
              <code>{entry.short}</code>
              {entry.refs.length > 0 && <strong>{entry.refs.join(' · ')}</strong>}
              <span>{entry.author}{entry.at ? ' · ' + formatRelativeTime(entry.at) : ''}</span>
            </span>
          </span>
        </Button>
      ))}
    </div>
  )
}
