import { clampTaskSoundVolume, type TaskSoundSettings } from '../atoms/task-sound-atoms'
import { notify, Tooltip } from '../ui'

interface Props {
  settings: TaskSoundSettings
  muted: boolean
  onMuteChange: (muted: boolean) => void
  onAdjustVolume: () => void
}

export function TaskAlertBell({ settings, muted, onMuteChange, onAdjustVolume }: Props): React.JSX.Element {
  const volume = clampTaskSoundVolume(settings.volume)
  const silent = settings.enabled && volume === 0
  const status = muted
    ? '任务提醒已静音，点击恢复'
    : !settings.enabled
      ? '提示音已在设置中关闭'
      : silent
        ? '提示音已开启，但音量为 0%，请前往声音设置调整'
        : `提示音已开启，音量 ${Math.round(volume)}%`

  function toggleMute(): void {
    onMuteChange(!muted)
    if (muted && silent) {
      notify.info({
        title: '提示音已开启，但当前音量为 0%。',
        action: { label: '调整音量', onClick: onAdjustVolume },
      })
    }
  }

  return (
    <Tooltip label={status}>
      <button
        type="button"
        className={`icon-button task-alert-bell${muted ? ' is-muted' : silent ? ' is-silent' : ''}`}
        aria-label={muted ? '恢复任务提醒' : '静音任务提醒'}
        aria-description={status}
        aria-pressed={muted}
        onClick={toggleMute}
      >
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
          <path d="M10 21h4" />
          {muted ? <path d="M3 3l18 18" /> : silent ? <path d="M12 7v4m0 3h.01" /> : null}
        </svg>
      </button>
    </Tooltip>
  )
}
