import { useEffect, useMemo, useState } from 'react'
import type {
  ExecutionTimeline,
  PromptSourceEntry,
  TimelineDiffMessage,
  TimelineRequestDetail,
  TimelineRequestDiff,
  TimelineOmissionReason,
  TimelineRequestMeta,
  TimelineRequestView,
} from '@nioma/protocol'
import { PROMPT_SOURCE_LABELS } from '@nioma/protocol'
import { Button, Select, Switch, notify } from '../ui'
import {
  costSourceLabel,
  eventStatusLabel,
  formatContextPercent,
  formatCost,
  formatDuration,
  formatEventDateTime,
  formatEventTime,
  formatPercent,
  formatTokens,
  normalizeStatus,
  omissionReasonLabel,
  omissionReasonShort,
} from '../lib/execution-format'

export type RequestTabView = Exclude<TimelineRequestView, 'meta'> | 'diff'

const REQUEST_VIEWS: Array<[RequestTabView, string]> = [
  ['messages', '消息'],
  ['tools', '工具'],
  ['params', '参数'],
  ['response', '响应'],
  ['raw', '原始 JSON'],
  ['sources', '来源'],
  ['diff', '对比'],
]

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function copyText(text: string, title = '已复制'): Promise<void> {
  try {
    await window.nioma.clipboard.write(text)
    notify.success({ title })
  } catch {
    notify.error({ title: '复制失败' })
  }
}

function MetaCell({ label, children }: { label: string; children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="exec-meta-cell">
      <span className="exec-meta-label">{label}</span>
      <span className="exec-meta-value">{children}</span>
    </div>
  )
}

function StatusBadge({ status }: { status: TimelineRequestMeta['status'] }): React.JSX.Element {
  const normalized = normalizeStatus(status)
  return <span className={`exec-status-badge status-${normalized}`}>{eventStatusLabel(status)}</span>
}

function DiffMessages({
  title,
  items,
  tone,
}: {
  title: string
  items: TimelineDiffMessage[]
  tone: 'added' | 'removed'
}): React.JSX.Element {
  return (
    <section className="exec-diff-section">
      <h3>{title}（{items.length}）</h3>
      {items.length === 0 ? (
        <p className="muted">无</p>
      ) : (
        <ul className="exec-diff-list">
          {items.map((item, index) => (
            <li key={index} className={`exec-diff-item diff-${tone}`}>
              <span className="exec-diff-sign">{tone === 'added' ? '+' : '−'}</span>
              <span className="exec-diff-role">[{item.label ?? item.role}]</span>
              <span className="exec-diff-preview">{item.preview}</span>
              <span className="exec-diff-amount">
                {formatTokens(item.chars)} 字符 · ≈{formatTokens(item.estimatedTokens)} Token
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function SourceList({ sources }: { sources: NonNullable<TimelineRequestDetail['sources']> }): React.JSX.Element {
  return (
    <>
      <div className="exec-source-summary">
        <span>总字符：{formatTokens(sources.totalChars)}</span>
        <span>估算 Token：{formatTokens(sources.totalEstimatedTokens)}</span>
        <span>
          渠道上报输入 Token：{sources.exactPromptTokens != null ? formatTokens(sources.exactPromptTokens) : '—'}
        </span>
        {sources.unknownChars > 0 ? (
          <span className="exec-source-warning">未知来源：{formatTokens(sources.unknownChars)} 字符</span>
        ) : null}
      </div>
      <p className="muted exec-source-note">{sources.note}</p>
      <div className="exec-source-list">
        {sources.entries.map((entry: PromptSourceEntry, index: number) => (
          <div className="exec-source-row" key={`${entry.category}:${entry.label}:${index}`}>
            <div className="exec-source-head">
              <strong>{PROMPT_SOURCE_LABELS[entry.category] ?? entry.category}</strong>
              <span className="exec-source-label">{entry.label}</span>
              <span className="exec-source-count">{formatTokens(entry.chars)} 字符</span>
              <span className="exec-source-count">≈{formatTokens(entry.estimatedTokens)} Token</span>
              <span className="exec-source-share">{(entry.share * 100).toFixed(1)}%</span>
            </div>
            <div className="exec-source-bar" aria-hidden="true">
              <span style={{ width: `${Math.max(0.5, Math.min(100, entry.share * 100))}%` }} />
            </div>
          </div>
        ))}
      </div>
    </>
  )
}

function DiffPanel({
  diff,
  onlyChanges,
  fullContent,
}: {
  diff: TimelineRequestDiff
  onlyChanges: boolean
  fullContent: boolean
}): React.JSX.Element {
  const hasMessages =
    diff.messages.added.length + diff.messages.removed.length + diff.messages.changed.length > 0
  const hasTools =
    diff.tools.added.length + diff.tools.removed.length + diff.tools.changed.length > 0
  const hasParams = diff.params.added.length + diff.params.removed.length + diff.params.changed.length > 0
  const showEmpty = !onlyChanges
  return (
    <div className="exec-diff-body">
      <div className="exec-diff-summary">
        <span>
          上下文 Token：{formatTokens(diff.contextTokens.before)} → {formatTokens(diff.contextTokens.after)}
          {diff.contextTokens.delta != null
            ? `（${diff.contextTokens.delta >= 0 ? '+' : '−'}${formatTokens(Math.abs(diff.contextTokens.delta))}）`
            : ''}
        </span>
        <span>
          缓存命中率：{formatPercent(diff.cacheHitRate.before)} → {formatPercent(diff.cacheHitRate.after)}
          {diff.cacheHitRate.delta != null
            ? `（${diff.cacheHitRate.delta >= 0 ? '+' : ''}${(diff.cacheHitRate.delta * 100).toFixed(1)} 个百分点）`
            : ''}
        </span>
        <span>新增内容：{diff.newContent.length} 项</span>
      </div>

      {(hasMessages || showEmpty) && (
        <section className="exec-diff-section">
          <h3>消息变化</h3>
          {diff.messages.added.length > 0 ? (
            <DiffMessages title="新增消息" items={diff.messages.added} tone="added" />
          ) : null}
          {diff.messages.removed.length > 0 ? (
            <DiffMessages title="删除消息" items={diff.messages.removed} tone="removed" />
          ) : null}
          {diff.messages.changed.length > 0 ? (
            <div className="exec-diff-changed">
              <h4>变化消息（{diff.messages.changed.length}）</h4>
              {diff.messages.changed.map((item, index) => (
                <div className="exec-diff-change-item" key={index}>
                  <div className="exec-diff-change-head">
                    <strong>{item.label}</strong>
                    <span>
                      +{formatTokens(item.addedChars)} / −{formatTokens(item.removedChars)} 字符
                    </span>
                  </div>
                  <div className="exec-diff-before">− {item.before.preview}</div>
                  <div className="exec-diff-after">+ {item.after.preview}</div>
                </div>
              ))}
            </div>
          ) : null}
          {!hasMessages && showEmpty ? <p className="muted">无消息变化</p> : null}
        </section>
      )}

      {(!onlyChanges || diff.systemPrompt.changed) && (
        <section className="exec-diff-section">
          <h3>系统提示词变化</h3>
          {diff.systemPrompt.changed ? (
            <>
              <p className="exec-diff-stats">
                {formatTokens(diff.systemPrompt.beforeChars)} 字符 → {formatTokens(diff.systemPrompt.afterChars)} 字符
                （+{formatTokens(diff.systemPrompt.addedChars)} / −{formatTokens(diff.systemPrompt.removedChars)}）
              </p>
              {fullContent ? <pre className="exec-pre exec-diff-pre">{diff.systemPrompt.diff}</pre> : null}
            </>
          ) : (
            <p className="muted">无变化</p>
          )}
        </section>
      )}

      {(!onlyChanges || hasTools) && (
        <section className="exec-diff-section">
          <h3>工具定义变化</h3>
          {diff.tools.added.length > 0 ? (
            <ul className="exec-diff-list">
              {diff.tools.added.map((tool) => (
                <li key={tool.name} className="exec-diff-item diff-added">
                  <span className="exec-diff-sign">+</span>
                  <span>{tool.name}</span>
                  <span className="exec-diff-amount">
                    {formatTokens(tool.chars)} 字符 · ≈{formatTokens(tool.estimatedTokens)} Token
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {diff.tools.removed.length > 0 ? (
            <ul className="exec-diff-list">
              {diff.tools.removed.map((tool) => (
                <li key={tool.name} className="exec-diff-item diff-removed">
                  <span className="exec-diff-sign">−</span>
                  <span>{tool.name}</span>
                  <span className="exec-diff-amount">{formatTokens(tool.chars)} 字符</span>
                </li>
              ))}
            </ul>
          ) : null}
          {diff.tools.changed.map((tool) => (
            <div key={tool.key} className="exec-diff-change-item">
              <div className="exec-diff-change-head">
                <strong>{tool.key}</strong>
                <span>
                  +{formatTokens(tool.addedChars)} / −{formatTokens(tool.removedChars)} 字符
                </span>
              </div>
              {fullContent ? <pre className="exec-pre exec-diff-pre">{tool.diff}</pre> : null}
            </div>
          ))}
          {!hasTools && showEmpty ? <p className="muted">无变化</p> : null}
        </section>
      )}

      {(!onlyChanges || hasParams) && (
        <section className="exec-diff-section">
          <h3>请求参数变化</h3>
          {diff.params.added.map((item) => (
            <div key={`add-${item.key}`} className="exec-diff-param diff-added">
              + {item.key} = {item.value}
            </div>
          ))}
          {diff.params.removed.map((item) => (
            <div key={`remove-${item.key}`} className="exec-diff-param diff-removed">
              − {item.key} = {item.value}
            </div>
          ))}
          {diff.params.changed.map((item) => (
            <div key={`change-${item.key}`} className="exec-diff-param">
              ~ {item.key}: {item.before} → {item.after}
            </div>
          ))}
          {!hasParams && showEmpty ? <p className="muted">无变化</p> : null}
        </section>
      )}

      {(!onlyChanges || diff.newContent.length > 0) && (
        <section className="exec-diff-section">
          <h3>本次新增内容及 Token 估算</h3>
          {diff.newContent.length === 0 ? (
            <p className="muted">无新增内容</p>
          ) : (
            <ul className="exec-diff-list">
              {diff.newContent.map((item, index) => (
                <li key={index} className="exec-diff-item diff-added">
                  <span className="exec-diff-sign">+</span>
                  <span className="exec-diff-role">[{item.label ?? item.role}]</span>
                  <span className="exec-diff-preview">{item.preview}</span>
                  <span className="exec-diff-amount">
                    {formatTokens(item.chars)} 字符 · ≈{formatTokens(item.estimatedTokens)} Token
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {fullContent ? (
        <section className="exec-diff-section">
          <h3>完整差异文本</h3>
          <pre className="exec-pre exec-diff-pre">{diff.diffText}</pre>
        </section>
      ) : null}
    </div>
  )
}

export function RequestDetailPanel({
  sessionId,
  runId,
  requests,
  selectedRequestId,
  onSelectRequest,
  view,
  onView,
  compareFrom,
  compareTo,
  onCompareFrom,
  onCompareTo,
  snapshot,
}: {
  sessionId: string
  runId: string
  requests: ExecutionTimeline['requests']
  selectedRequestId: number | null
  onSelectRequest: (id: number) => void
  view: RequestTabView
  onView: (view: RequestTabView) => void
  compareFrom: number | null
  compareTo: number | null
  onCompareFrom: (id: number) => void
  onCompareTo: (id: number) => void
  snapshot: ExecutionTimeline
}): React.JSX.Element {
  const [meta, setMeta] = useState<TimelineRequestMeta | null>(null)
  const [metaError, setMetaError] = useState('')
  const [detail, setDetail] = useState<TimelineRequestDetail | null>(null)
  const [detailError, setDetailError] = useState('')
  const [detailLoading, setDetailLoading] = useState(false)
  const [diff, setDiff] = useState<TimelineRequestDiff | null>(null)
  const [diffError, setDiffError] = useState('')
  const [diffLoading, setDiffLoading] = useState(false)
  const [onlyChanges, setOnlyChanges] = useState(true)
  const [fullContent, setFullContent] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0)

  const selectedOverview = requests.find((item) => item.id === selectedRequestId)
  const requestOptions = useMemo(
    () =>
      requests.map((item) => ({
        value: String(item.id),
        label: `第 ${item.id} 次 · ${item.modelId} · ${formatEventTime(item.at)} · ${
          item.status === 'pending' ? '进行中' : item.status === 'ok' ? '完成' : item.status === 'error' ? '失败' : '已取消'
        }`,
      })),
    [requests],
  )

  useEffect(() => {
    if (selectedRequestId == null) {
      setMeta(null)
      setMetaError('')
      return
    }
    let stale = false
    setMeta(null)
    setMetaError('')
    const api = window.nioma.agent.getTimelineRequest
    if (!api) {
      setMetaError('执行详情接口不可用')
      return
    }
    api(sessionId, runId, selectedRequestId, 'meta').then(
      (result) => {
        if (stale) return
        if (result) setMeta(result.meta)
        else setMetaError('未找到该模型请求（记录可能已超出内存上限）。')
      },
      (error: unknown) => {
        if (!stale) setMetaError(errorText(error))
      },
    )
    return () => {
      stale = true
    }
  }, [sessionId, runId, selectedRequestId, refreshTick, selectedOverview?.status, selectedOverview?.durationMs])

  useEffect(() => {
    if (selectedRequestId == null || view === 'diff') return
    let stale = false
    setDetail(null)
    setDetailError('')
    setDetailLoading(true)
    const api = window.nioma.agent.getTimelineRequest
    if (!api) {
      setDetailError('执行详情接口不可用')
      setDetailLoading(false)
      return
    }
    api(sessionId, runId, selectedRequestId, view).then(
      (result) => {
        if (stale) return
        if (result) setDetail(result)
        else setDetailError('未找到该模型请求。')
        setDetailLoading(false)
      },
      (error: unknown) => {
        if (stale) return
        setDetailError(errorText(error))
        setDetailLoading(false)
      },
    )
    return () => {
      stale = true
    }
  }, [sessionId, runId, selectedRequestId, view, refreshTick, selectedOverview?.status, selectedOverview?.durationMs])

  useEffect(() => {
    if (view !== 'diff' || selectedRequestId == null || compareFrom == null || compareTo == null) {
      setDiff(null)
      setDiffError('')
      return
    }
    let stale = false
    setDiff(null)
    setDiffError('')
    setDiffLoading(true)
    const api = window.nioma.agent.getTimelineDiff
    if (!api) {
      setDiffError('执行详情接口不可用')
      setDiffLoading(false)
      return
    }
    api(sessionId, runId, compareFrom, compareTo).then(
      (result) => {
        if (stale) return
        setDiff(result)
        setDiffLoading(false)
      },
      (error: unknown) => {
        if (stale) return
        setDiffError(errorText(error))
        setDiffLoading(false)
      },
    )
    return () => {
      stale = true
    }
  }, [sessionId, runId, view, selectedRequestId, compareFrom, compareTo, refreshTick, selectedOverview?.status])

  const activeDetail = detail && detail.view === view ? detail : null

  function copyCurrent(): string {
    if (view === 'diff') return diff?.diffText ?? ''
    if (view === 'messages') {
      return activeDetail?.text ?? activeDetail?.blocks?.map((block) => `【${block.label}】\n${block.text}`).join('\n\n') ?? ''
    }
    if (view === 'sources') return activeDetail?.text ?? ''
    return activeDetail?.text ?? ''
  }

  const currentText = copyCurrent()
  const usage = meta?.usage

  return (
    <div className="exec-request-panel">
      <div className="exec-request-toolbar">
        <Select
          aria-label="选择模型请求"
          value={selectedRequestId != null ? String(selectedRequestId) : ''}
          placeholder={requests.length === 0 ? '本轮暂无模型请求' : '选择模型请求'}
          options={requestOptions}
          disabled={requests.length === 0}
          onChange={(value) => {
            const id = Number(value)
            if (Number.isFinite(id)) onSelectRequest(id)
          }}
        />
        <Button onClick={() => setRefreshTick((tick) => tick + 1)}>刷新</Button>
        <Button disabled={!currentText} onClick={() => void copyText(currentText, '已复制当前视图')}>
          复制当前视图
        </Button>
      </div>

      {selectedRequestId == null ? (
        <p>本轮暂无模型请求。开始对话后可在此查看每次请求。</p>
      ) : metaError ? (
        <p role="alert" className="exec-error">
          读取请求信息失败：{metaError}
        </p>
      ) : !meta ? (
        <p role="status">正在读取请求信息…</p>
      ) : (
        <>
          <div className="exec-meta-grid">
            <MetaCell label="渠道 / 模型">
              {meta.provider}
              {meta.channelLabel ? ` · ${meta.channelLabel}` : ''} / {meta.modelId}
            </MetaCell>
            <MetaCell label="请求时间">
              {formatEventDateTime(meta.at)}
              {meta.endedAt != null ? ` → ${formatEventTime(meta.endedAt)}` : ''}
            </MetaCell>
            <MetaCell label="状态">
              <StatusBadge status={meta.status} />
            </MetaCell>
            <MetaCell label="总耗时">{formatDuration(meta.durationMs)}</MetaCell>
            <MetaCell label="首 Token 延迟">
              {meta.firstTokenMs != null ? formatDuration(meta.firstTokenMs) : '—'}
            </MetaCell>
            <MetaCell label="生成耗时">{formatDuration(meta.generationMs)}</MetaCell>
            <MetaCell label="输出速度">
              {meta.outputTokensPerSecond != null
                ? `${meta.outputTokensPerSecond.toFixed(1)} Token/s`
                : '—'}
            </MetaCell>
            <MetaCell label="输入 Token">{usage ? formatTokens(usage.input) : '—'}</MetaCell>
            <MetaCell label="输出 Token">{usage ? formatTokens(usage.output) : '—'}</MetaCell>
            <MetaCell label="思考 Token">
              {usage?.reasoning != null
                ? `${usage.reasoningReported === false ? '≈' : ''}${formatTokens(usage.reasoning)}`
                : '—'}
            </MetaCell>
            <MetaCell label="缓存读取">{usage ? formatTokens(usage.cacheRead) : '—'}</MetaCell>
            <MetaCell label="缓存写入">{usage ? formatTokens(usage.cacheWrite) : '—'}</MetaCell>
            <MetaCell label="工具调用参数估算">
              {usage ? `≈${formatTokens(usage.toolCallEstimate)}` : '—'}
            </MetaCell>
            <MetaCell label="工具返回估算">
              {usage ? `≈${formatTokens(usage.toolResultEstimate)}` : '—'}
            </MetaCell>
            <MetaCell label="上下文">
              {meta.context
                ? `${formatTokens(meta.context.tokens)} / ${formatTokens(meta.context.window)}（${formatContextPercent(meta.context.percent)}）`
                : '—'}
            </MetaCell>
            <MetaCell label="费用">
              {meta.cost ? (
                <>
                  {formatCost(meta.cost)}
                  <span className="muted"> · {costSourceLabel(meta.cost.source)}</span>
                </>
              ) : (
                '—'
              )}
            </MetaCell>
            <MetaCell label="请求体">
              {meta.hasPayload
                ? meta.payloadBytes != null
                  ? `${(meta.payloadBytes / 1024).toFixed(1)} KB`
                  : '已保存'
                : omissionReasonShort(
                    typeof meta.payloadOmittedReason === 'string'
                      ? (meta.payloadOmittedReason as TimelineOmissionReason)
                      : undefined,
                  )}
            </MetaCell>
            {meta.attempts.length > 0 ? (
              <MetaCell label="渠道响应次数">
                {meta.attempts.length} 次
                {meta.attempts.some((attempt) => attempt.status != null)
                  ? `（HTTP ${meta.attempts.map((attempt) => attempt.status ?? '?').join(' / ')}）`
                  : ''}
              </MetaCell>
            ) : null}
          </div>
          {meta.error ? (
            <p role="alert" className="exec-error">
              请求异常：{meta.error}
            </p>
          ) : null}
        </>
      )}

      <div className="exec-view-tabs" role="tablist" aria-label="模型请求视图">
        {REQUEST_VIEWS.filter(([id]) => id !== 'diff' || requests.length > 1).map(([id, label]) => (
          <Button
            key={id}
            variant={view === id ? 'primary' : 'ghost'}
            role="tab"
            aria-selected={view === id}
            aria-pressed={view === id}
            onClick={() => onView(id)}
          >
            {label}
          </Button>
        ))}
      </div>

      {view === 'diff' ? (
        <div className="exec-diff-panel">
          <div className="exec-diff-controls">
            <Select
              aria-label="对比基准请求"
              value={compareFrom != null ? String(compareFrom) : ''}
              options={requestOptions}
              onChange={(value) => {
                const id = Number(value)
                if (Number.isFinite(id)) onCompareFrom(id)
              }}
            />
            <span className="muted">→</span>
            <Select
              aria-label="对比目标请求"
              value={compareTo != null ? String(compareTo) : ''}
              options={requestOptions}
              onChange={(value) => {
                const id = Number(value)
                if (Number.isFinite(id)) onCompareTo(id)
              }}
            />
            <Button onClick={() => setRefreshTick((tick) => tick + 1)}>重新对比</Button>
            <Button disabled={!diff} onClick={() => void copyText(diff?.diffText ?? '', '已复制差异')}>
              复制差异
            </Button>
          </div>
          <div className="exec-diff-toggles">
            <Switch checked={onlyChanges} onChange={setOnlyChanges}>
              只看变化
            </Switch>
            <Switch checked={fullContent} onChange={setFullContent}>
              展开完整内容
            </Switch>
          </div>
          {diffLoading ? (
            <p role="status">正在对比请求…</p>
          ) : diffError ? (
            <p role="alert" className="exec-error">
              对比失败：{diffError}
            </p>
          ) : !diff ? (
            <p>请选择两次模型请求进行对比。</p>
          ) : (
            <>
              {diff.truncated ? (
                <p className="exec-note">差异内容较大，已按上限截断；完整差异请查看各视图或下载前注意。</p>
              ) : null}
              <DiffPanel diff={diff} onlyChanges={onlyChanges} fullContent={fullContent} />
            </>
          )}
        </div>
      ) : detailLoading || (!activeDetail && !detailError) ? (
        <p role="status">正在读取当前视图…</p>
      ) : detailError ? (
        <p role="alert" className="exec-error">
          读取视图失败：{detailError}
        </p>
      ) : !activeDetail ? (
        <p>暂无内容。</p>
      ) : activeDetail.omittedReason ? (
        <div className="exec-request-view">
          <p className="exec-note" role="status">
            {omissionReasonLabel(activeDetail.omittedReason)}
          </p>
        </div>
      ) : (
        <div className="exec-request-view">
          {activeDetail.truncated ? (
            <p className="exec-note">
              内容较长，已按单次查看上限截断；未展示的部分不会通过当前配置重新拼装。
            </p>
          ) : null}
          {view === 'messages' ? (
            activeDetail.blocks && activeDetail.blocks.length > 0 ? (
              activeDetail.blocks.map((block, index) => (
                <section className="exec-prompt-block" key={index}>
                  <div className="exec-block-head">
                    <strong>
                      {index + 1} · {block.label}
                    </strong>
                    <Button
                      variant="ghost"
                      onClick={() => void copyText(block.text, '已复制该段内容')}
                    >
                      复制
                    </Button>
                  </div>
                  <pre className="exec-pre">{block.text}</pre>
                </section>
              ))
            ) : (
              <pre className="exec-pre">{activeDetail.text ?? '（无消息内容）'}</pre>
            )
          ) : view === 'sources' ? (
            activeDetail.sources ? (
              <SourceList sources={activeDetail.sources} />
            ) : (
              <p>{activeDetail.text ?? '本请求未能计算来源分布。'}</p>
            )
          ) : (
            <pre className="exec-pre">{activeDetail.text ?? '（无内容）'}</pre>
          )}
        </div>
      )}
    </div>
  )
}
