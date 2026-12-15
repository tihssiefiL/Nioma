import { useState } from 'react'
import { useAtom } from 'jotai'
import {
  clampTaskSoundVolume,
  TASK_SOUND_DEFAULT_VOLUME,
  TASK_SOUND_MAX_VOLUME,
  volumePercentToMultiplier,
  taskSoundSettingsAtom,
  type TaskSoundSettings as TaskSoundSettingsState,
} from '../atoms/task-sound-atoms'
import { playTaskCue, resolveTaskTone, TASK_TONES, type TaskCue, unlockTaskSound } from '../lib/task-sound'
import { openNotification } from '../ui'
import { notifySettingsSaved } from '../lib/settings-feedback'

const CUES: ReadonlyArray<{ cue: TaskCue; title: string; hint: string }> = [
  { cue: 'done', title: '完成', hint: '这轮已经做完' },
  { cue: 'waiting', title: '等待回答', hint: '需要你批准或回答' },
  { cue: 'failed', title: '出错', hint: '执行失败' },
  { cue: 'stopped', title: '已停止', hint: '你手动停止了这轮' },
]

export function TaskSoundSettings(): React.JSX.Element {
  const [settings, setSettings] = useAtom(taskSoundSettingsAtom)
  const [notice, setNotice] = useState('')

  /** 声音偏好写 localStorage 即生效；统一补一条合并后的轻提示，确认已落盘。 */
  function update(next: (current: TaskSoundSettingsState) => TaskSoundSettingsState): void {
    setSettings(next)
    notifySettingsSaved()
  }

  function setCue(cue: TaskCue, enabled: boolean): void {
    update((current) => ({
      ...current,
      cues: { ...current.cues, [cue]: enabled },
    }))
  }

  function setTone(cue: TaskCue, toneId: string): void {
    update((current) => ({
      ...current,
      tones: { ...current.tones, [cue]: toneId },
    }))
  }

  const volume = clampTaskSoundVolume(settings.volume)
  function setVolume(value: number): void {
    update((current) => ({ ...current, volume: clampTaskSoundVolume(value) }))
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>声音</h2>
          <p className="muted">每种状态可以单独选音色。侧栏铃铛只是临时静音，不会改这里的选择。</p>
        </div>
      </header>

      <div className="setting-rows">
        <div className="setting-row">
          <div>
            <div className="setting-row-title">提示音</div>
            <div className="setting-row-hint">由系统实时合成，不需要音频文件</div>
          </div>
          <button
            type="button"
            className="setting-switch"
            role="switch"
            aria-checked={settings.enabled}
            aria-label={settings.enabled ? '关闭提示音' : '开启提示音'}
            onClick={() => {
              if (!settings.enabled) void unlockTaskSound()
              update((current) => ({ ...current, enabled: !current.enabled }))
            }}
          />
        </div>

        <div className="setting-row">
          <div>
            <div className="setting-row-title">音量</div>
            <div className="setting-row-hint">0–100%，100% 为最响（过高会自动削顶防爆音）</div>
          </div>
          <input
            type="range"
            className="volume-slider"
            min={0}
            max={TASK_SOUND_MAX_VOLUME}
            step={5}
            value={Math.round(volume)}
            aria-label="提示音音量"
            onChange={(event) => setVolume(Number(event.target.value))}
          />
          <span className="volume-value">{Math.round(volume)}%</span>
        </div>

        {CUES.map((item) => {
          const enabled = settings.cues?.[item.cue] !== false
          const selected = resolveTaskTone(item.cue, settings.tones?.[item.cue]).id
          return (
            <div className="setting-row setting-row-stack" key={item.cue}>
              <div className="setting-row-head">
                <div>
                  <div className="setting-row-title">{item.title}</div>
                  <div className="setting-row-hint">{item.hint}</div>
                </div>
                <div className="setting-row-actions">
                  <button
                    type="button"
                    className="tone-preview"
                    onClick={() => void playTaskCue(item.cue, selected, volumePercentToMultiplier(volume))}
                  >
                    试听
                  </button>
                  <button
                    type="button"
                    className="setting-switch"
                    role="switch"
                    aria-checked={enabled}
                    aria-label={`${enabled ? '关闭' : '开启'}${item.title}提示音`}
                    onClick={() => setCue(item.cue, !enabled)}
                  />
                </div>
              </div>
              <div className="tone-pills" role="radiogroup" aria-label={`${item.title}音色`}>
                {TASK_TONES[item.cue].map((tone) => (
                  <button
                    key={tone.id}
                    type="button"
                    role="radio"
                    aria-checked={selected === tone.id}
                    className={selected === tone.id ? 'tone-pill active' : 'tone-pill'}
                    onClick={() => setTone(item.cue, tone.id)}
                  >
                    {tone.label}
                  </button>
                ))}
              </div>
            </div>
          )
        })}

        <div className="setting-row">
          <div>
            <div className="setting-row-title">系统通知</div>
            <div className="setting-row-hint">
              后台时按同样的状态显示，不包含对话内容
              {notice ? `。${notice}` : ''}
            </div>
          </div>
          <div className="setting-row-actions">
            <button
              type="button"
              className="tone-preview"
              onClick={() => {
                const test = window.nioma.notifications?.test
                if (!test) {
                  setNotice('需要重新启动应用后才能测试')
                  return
                }
                setNotice('正在发送，窗口会短暂移到后面')
                void test()
                  .then((result) => {
                    setNotice(result.message)
                    openNotification({
                      title: result.ok ? '测试通知已发送' : '测试通知未发出',
                      description: result.message,
                      tone: result.ok ? 'success' : 'warn',
                    })
                  })
                  .catch(() => setNotice('发送失败'))
              }}
            >
              测试
            </button>
            <button
              type="button"
              className="setting-switch"
              role="switch"
              aria-checked={settings.systemNotification}
              aria-label={settings.systemNotification ? '关闭系统通知' : '开启系统通知'}
              onClick={() =>
                update((current) => ({ ...current, systemNotification: !current.systemNotification }))
              }
            />
          </div>
        </div>
      </div>
    </section>
  )
}
