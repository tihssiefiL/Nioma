import { useEffect, useMemo, useState } from 'react'
import { useAtom, useSetAtom } from 'jotai'
import {
  DEFAULT_SHORTCUTS,
  formatAccelerator,
  resolveShortcuts,
  SHORTCUTS,
  type QuitMode,
  type ShortcutId,
  type ShortcutState,
} from '@nioma/protocol'
import { Select, ShortcutInput } from '../ui'
import { quitHoldMsAtom, quitModeAtom, shortcutRecordingAtom } from '../atoms/ui-atoms'
import { quitKeyLabel } from '../lib/quit-exit'
import { formatIpcError } from '../lib/ipc-error'
import { notifySettingsSaved } from '../lib/settings-feedback'

/** 退出方式：默认连按两次，长按更适合习惯按住不放的人。键位随平台变（见 quitKeyLabel）。 */
function quitModeOptions(quitKey: string): ReadonlyArray<{ value: QuitMode; label: string; hint: string }> {
  return [
    { value: 'confirm', label: `连按两次 ${quitKey}`, hint: '第一次只提示，3 秒内再按一次才退出' },
    { value: 'hold', label: `长按 ${quitKey}`, hint: '按住到设定时长才退出，松手即取消' },
  ]
}

/** 长按时长档位：用固定档位而不是自由输入，避免存进奇怪的数值。 */
const QUIT_HOLD_OPTIONS = [
  { value: '500', label: '0.5 秒' },
  { value: '750', label: '0.75 秒' },
  { value: '1000', label: '1 秒' },
  { value: '1500', label: '1.5 秒' },
  { value: '2000', label: '2 秒' },
  { value: '3000', label: '3 秒' },
  { value: '5000', label: '5 秒' },
]

/**
 * 设置 → 快捷键。
 *
 * 这里只改「覆盖表」，不存整份按键表：新增动作时老配置文件不需要迁移，
 * 改默认值也能立刻被没改过该项的用户吃到。
 *
 * 快捷键以菜单加速键落地（主进程按这份表重建菜单），所以保存后无需重启，
 * 菜单里的显示与实际触发键始终一致。
 */
export function ShortcutsPanel(): React.JSX.Element {
  const [overrides, setOverrides] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  /** 全局唤起热键的实际注册结果：系统不认这组键时要把话说清楚。 */
  const [summon, setSummon] = useState<ShortcutState | null>(null)
  const setShortcutRecording = useSetAtom(shortcutRecordingAtom)
  const [quitMode, setQuitMode] = useAtom(quitModeAtom)
  const [quitHoldMs, setQuitHoldMs] = useAtom(quitHoldMsAtom)
  const platform = window.nioma.platform
  const quitKey = quitKeyLabel(platform)

  async function refreshSummon(): Promise<void> {
    setSummon(await window.nioma.shortcutState().catch(() => null))
  }

  useEffect(() => {
    void window.nioma.ui
      .get()
      .then((prefs) => setOverrides(prefs.shortcuts ?? {}))
      .catch((cause: unknown) => setError(formatIpcError(cause, '读取快捷键设置失败')))
    void refreshSummon()
  }, [])

  // 菜单栏（以及别处）改了同一份偏好时跟着更新，避免两边显示不一致。
  useEffect(() => {
    return window.nioma.ui.onChanged((prefs) => setOverrides(prefs.shortcuts ?? {}))
  }, [])

  const effective = useMemo(() => resolveShortcuts(overrides), [overrides])
  const customized = SHORTCUTS.filter((item) => effective[item.id] !== item.defaultAccelerator)

  async function persist(next: Record<string, string>): Promise<void> {
    setBusy(true)
    setError('')
    try {
      const prefs = await window.nioma.ui.set({ shortcuts: next })
      // 主进程会再清洗一遍（去重、回退撞车项），以它返回的结果为准。
      setOverrides(prefs.shortcuts ?? {})
      await refreshSummon()
      notifySettingsSaved('快捷键已保存')
    } catch (cause) {
      setError(formatIpcError(cause, '保存快捷键失败'))
    } finally {
      setBusy(false)
    }
  }

  function labelOf(id: ShortcutId): string {
    return SHORTCUTS.find((item) => item.id === id)?.label ?? id
  }

  async function record(id: ShortcutId, accelerator: string): Promise<void> {
    const owner = SHORTCUTS.find(
      (item) => item.id !== id && effective[item.id] === accelerator,
    )
    if (owner) {
      setError(`${formatAccelerator(accelerator, platform)} 已经被「${owner.label}」占用，换一组键。`)
      return
    }

    const next = { ...overrides }
    if (accelerator === DEFAULT_SHORTCUTS[id]) delete next[id]
    else next[id] = accelerator
    await persist(next)
  }

  async function resetOne(id: ShortcutId): Promise<void> {
    const next = { ...overrides }
    delete next[id]
    await persist(next)
  }

  async function resetAll(): Promise<void> {
    await persist({})
    // 复用同一条防抖轻提示，但把文案换成更具体的「已恢复默认」：
    // 后一次调用会顶掉 persist 排的待弹提示，仍然只弹一条。
    notifySettingsSaved('已恢复默认快捷键')
  }

  /** 退出方式写回主进程；失败时把开关拨回原值，界面不撒谎。 */
  async function changeQuitMode(next: QuitMode): Promise<void> {
    if (next === quitMode) return
    const previous = quitMode
    setQuitMode(next)
    setError('')
    try {
      const prefs = await window.nioma.ui.set({ quitMode: next })
      setQuitMode(prefs.quitMode ?? 'confirm')
      notifySettingsSaved()
    } catch (cause) {
      setQuitMode(previous)
      setError(formatIpcError(cause, '保存退出方式失败'))
    }
  }

  /** 长按时长同理：档位值来自 UI，落盘前主进程还会再校验一次范围。 */
  async function changeQuitHold(next: number): Promise<void> {
    if (next === quitHoldMs) return
    const previous = quitHoldMs
    setQuitHoldMs(next)
    setError('')
    try {
      const prefs = await window.nioma.ui.set({ quitHoldMs: next })
      setQuitHoldMs(prefs.quitHoldMs ?? previous)
      notifySettingsSaved()
    } catch (cause) {
      setQuitHoldMs(previous)
      setError(formatIpcError(cause, '保存长按时长失败'))
    }
  }

  return (
    <>
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>快捷键</h2>
          <p className="muted">
            点一下按键框，按下新组合键即可改绑（需要 ⌘ / ⌃ / ⌥ 搭配，Esc 取消）。
            菜单类按键挂在菜单栏上，改完立即生效、菜单里显示同一份；
            全局唤起由系统注册，在任何应用前面都能用。
          </p>
        </div>
      </header>

      {error ? <div className="alert error">{error}</div> : null}
      {summon && !summon.registered ? (
        <div className="alert error">
          全局唤起 {formatAccelerator(summon.accelerator, platform)} 没有被系统接受（可能已被其他应用占用），
          换个组合键或关掉占用它的应用后再试。
        </div>
      ) : null}

      <div className="setting-rows">
        {SHORTCUTS.map((item) => {
          const value = effective[item.id]
          const changed = value !== item.defaultAccelerator
          return (
            <div key={item.id} className="setting-row shortcut-row">
              <div className="setting-row-text">
                <div className="setting-row-title">
                  {item.label}
                  {item.scope === 'global' ? <span className="shortcut-badge global">系统级</span> : null}
                  {changed ? <span className="shortcut-badge">已改绑</span> : null}
                </div>
                <div className="setting-row-hint">{item.description}</div>
              </div>
              <div className="setting-row-actions">
                <ShortcutInput
                  value={value}
                  platform={platform}
                  disabled={busy}
                  aria-label={`${item.label}的快捷键，当前 ${formatAccelerator(value, platform)}`}
                  onChange={(accelerator) => void record(item.id, accelerator)}
                  onRecordingChange={(recording) => {
                    setShortcutRecording(recording)
                    void window.nioma.ui.setRecording(recording)
                  }}
                />
                <button
                  type="button"
                  className="scale-reset"
                  disabled={!changed || busy}
                  title={`恢复为 ${formatAccelerator(item.defaultAccelerator, platform)}`}
                  onClick={() => void resetOne(item.id)}
                >
                  恢复默认
                </button>
              </div>
            </div>
          )
        })}
      </div>

      <div className="shortcut-footer">
        <p className="muted">
          {formatAccelerator(effective['close-preview'], platform)} 只关正在预览的文件，
          没有预览时什么都不做；关窗口用 {formatAccelerator(effective['close-window'], platform)}。
          退出程序要确认一次（连按两次或长按，可在下方「退出程序」里切换）。
          菜单栏「文件 / 编辑 / 视图 / 窗口」里能看到同样的按键；全局唤起不进菜单，
          它由系统注册，任何应用前面都能用。
        </p>
        <button
          type="button"
          className="scale-reset"
          disabled={customized.length === 0 || busy}
          onClick={() => void resetAll()}
        >
          全部恢复默认
        </button>
      </div>
    </section>

    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>退出程序</h2>
          <p className="muted">
            退出快捷键不挂在菜单上，而是由 Nioma 自己接管，这样能改成需要确认的方式，
            避免误按就丢掉正在跑的会话。两种方式都随改随生效；菜单里的「退出 Nioma」
            仍然可以点一下直接退出。
          </p>
        </div>
      </header>

      <div className="theme-options" role="radiogroup" aria-label="退出方式">
        {quitModeOptions(quitKey).map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={quitMode === option.value}
            className={quitMode === option.value ? 'theme-option active' : 'theme-option'}
            onClick={() => void changeQuitMode(option.value)}
          >
            <span className="theme-option-label">{option.label}</span>
            <span className="theme-option-hint">{option.hint}</span>
          </button>
        ))}
      </div>

      {quitMode === 'hold' ? (
        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">长按时长</div>
              <div className="setting-row-hint">按住 {quitKey} 多久才退出；松手或窗口失焦都会取消</div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="长按时长"
                value={String(quitHoldMs)}
                onChange={(value) => void changeQuitHold(Number(value))}
                options={QUIT_HOLD_OPTIONS}
              />
            </div>
          </div>
        </div>
      ) : null}
    </section>
    </>
  )
}
