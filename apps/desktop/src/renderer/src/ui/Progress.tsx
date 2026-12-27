import type { ReactNode } from 'react'

export interface ProgressProps {
  /** 0–100；省略时显示真实的等待/不确定状态（不伪造百分比）。 */
  value?: number
  label?: ReactNode
  description?: ReactNode
  /** 忙碌语义（非确定进度）。 */
  busy?: boolean
  tone?: 'accent' | 'ok' | 'warn' | 'danger'
  className?: string
  id?: string
}

function clamp(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(100, value))
}

/**
 * 进度条公共组件。
 *
 * - 有确定的真实进度（例如后台任务 processedBytes / totalBytes）时传入 `value`；
 * - 还没有可计算的进度时不要伪造百分比，传 `busy` 显示非确定进度；
 * - aria 使用 progressbar 语义，确定进度带 aria-valuenow，非确定进度带 aria-busy。
 */
export function Progress({
  value,
  label,
  description,
  busy = false,
  tone = 'accent',
  className,
  id,
}: ProgressProps): React.JSX.Element {
  const determined = typeof value === 'number' && Number.isFinite(value)
  const percent = determined ? clamp(value) : undefined
  return (
    <div
      className={['ui-progress', `ui-progress-${tone}`, className].filter(Boolean).join(' ')}
      id={id}
    >
      {label !== undefined || description !== undefined ? (
        <div className="ui-progress-head">
          {label !== undefined ? <span className="ui-progress-label">{label}</span> : null}
          {determined ? (
            <span className="ui-progress-value">{Math.round(percent!)}%</span>
          ) : null}
        </div>
      ) : null}
      <div
        className="ui-progress-track"
        role="progressbar"
        aria-label={typeof label === 'string' ? label : '进度'}
        aria-valuemin={determined ? 0 : undefined}
        aria-valuemax={determined ? 100 : undefined}
        aria-valuenow={determined ? Math.round(percent!) : undefined}
        aria-busy={!determined || busy ? true : undefined}
      >
        <div
          className={`ui-progress-bar${determined ? '' : ' is-indeterminate'}`}
          style={determined ? { width: `${percent}%` } : undefined}
        />
      </div>
      {description !== undefined ? <div className="ui-progress-desc">{description}</div> : null}
    </div>
  )
}
