import { useEffect, useState } from 'react'
import { useAtom } from 'jotai'
import {
  clampUiScale,
  DEFAULT_UI_SCALE,
  MAX_UI_SCALE,
  MIN_UI_SCALE,
  THEME_MODES,
  UI_SCALE_STEP,
  NOTIFICATION_PLACEMENTS,
  NOTIFY_DURATION_PRESETS,
  type LinkOpenMode,
  type NotificationPlacement,
  type ProfileId,
  type ThemeMode,
} from '@nioma/protocol'
import {
  DEFAULT_MESSAGE_NAV_MIN_COUNT,
  linkOpenModeAtom,
  messageNavEnabledAtom,
  messageNavMinCountAtom,
  notifyDurationMsAtom,
  notifyPlacementAtom,
  themeModeAtom,
  uiScaleAtom,
} from '../atoms/ui-atoms'
import { sessionStatusStyleAtom } from '../atoms/session-status-atoms'
import { terminalShellPrefsAtom } from '../atoms/terminal-atoms'
import { applyTheme } from '../lib/theme'
import { formatIpcError } from '../lib/ipc-error'
import { notifySettingsSaved } from '../lib/settings-feedback'
import {
  SESSION_STATUS_HINTS,
  SESSION_STATUS_LABELS,
  type SessionIndicatorStatus,
  type SessionStatusStyle,
} from '../lib/session-status'
import { Checkbox, Select } from '../ui'

const MODE_LABELS: Record<ThemeMode, string> = {
  dark: '深色',
  light: '浅色',
  system: '跟随系统',
}

const MODE_HINTS: Record<ThemeMode, string> = {
  dark: '默认深色界面',
  light: '浅色界面',
  system: '随 macOS 外观自动切换',
}

const STATUS_STYLE_OPTIONS: ReadonlyArray<{
  value: SessionStatusStyle
  label: string
  hint: string
}> = [
  { value: 'bar', label: '左侧色条', hint: '会话与项目行左边一条竖线，不占文字空间' },
  { value: 'tag', label: '行末标签', hint: '标题行末尾显示文字，不依赖颜色' },
  { value: 'off', label: '不显示', hint: '只保留相对时间，最安静' },
]

/** 消息导航的阈值档位：够用且不给人无限细调的负担。 */
const NAV_COUNT_PRESETS: ReadonlyArray<number> = [3, 5, 10, 15, 20, 30, 50]

/** Legend order matches the priority order used by the indicator. */
const LEGEND: ReadonlyArray<SessionIndicatorStatus> = [
  'running',
  'blocked',
  'failed',
  'completed',
]

const PLACEMENT_LABELS: Record<NotificationPlacement, string> = {
  'top-right': '右上角',
  'top-left': '左上角',
  'bottom-right': '右下角',
  'bottom-left': '左下角',
}

const LINK_OPEN_OPTIONS: ReadonlyArray<{
  value: LinkOpenMode
  label: string
  hint: string
}> = [
  { value: 'in-app', label: 'Nioma 浏览器', hint: '在右侧「页面」面板中打开（默认）' },
  { value: 'system', label: '系统默认浏览器', hint: '交给系统浏览器打开' },
]

export function AppearancePanel(): React.JSX.Element {
  const [themeMode, setThemeMode] = useAtom(themeModeAtom)
  const [scale, setScale] = useAtom(uiScaleAtom)
  const [statusStyle, setStatusStyle] = useAtom(sessionStatusStyleAtom)
  const [navEnabled, setNavEnabled] = useAtom(messageNavEnabledAtom)
  const [navMinCount, setNavMinCount] = useAtom(messageNavMinCountAtom)
  const [shellPrefs, setShellPrefs] = useAtom(terminalShellPrefsAtom)
  const [notifyPlacement, setNotifyPlacement] = useAtom(notifyPlacementAtom)
  const [notifyDurationMs, setNotifyDurationMs] = useAtom(notifyDurationMsAtom)
  const [linkOpenMode, setLinkOpenMode] = useAtom(linkOpenModeAtom)
  const [shellProfiles, setShellProfiles] = useState<
    Array<{ id: ProfileId; label: string; available: boolean; reason?: string }>
  >([])
  const platform = window.nioma.platform
  const platformKey = platform === 'darwin' || platform === 'win32' ? platform : null
  const preferredShell = platformKey ? shellPrefs[platformKey] : undefined
  // 跟随系统默认实际会解析到的 Shell（macOS 是登录 Shell，Windows 是自动回退链）。
  const defaultProfile = shellProfiles.find((item) => item.id === 'login' && item.available)
    ?? shellProfiles.find((item) => item.available)
  // 旧值可能来自被删掉的档位（比如以后改动预设），仍然列出来，避免选择器显示空白。
  const navCountOptions = NAV_COUNT_PRESETS.includes(navMinCount)
    ? NAV_COUNT_PRESETS
    : [...NAV_COUNT_PRESETS, navMinCount].sort((a, b) => a - b)
  const [error, setError] = useState('')

  useEffect(() => {
    void window.nioma.terminal
      .profiles()
      .then((result) => setShellProfiles(result.profiles))
      .catch(() => undefined)
  }, [])

  async function chooseDefaultShell(value: string): Promise<void> {
    if (!platformKey) return
    const next = { ...shellPrefs }
    if (!value) delete next[platformKey]
    else next[platformKey] = value as ProfileId
    try {
      await window.nioma.ui.set({ terminalShell: next })
      setShellPrefs(next)
      notifySettingsSaved()
    } catch (cause) {
      setError(formatIpcError(cause))
    }
  }

  useEffect(() => {
    window.nioma.ui
      .get()
      .then((prefs) => {
        setThemeMode(prefs.theme)
        setScale(prefs.scale ?? DEFAULT_UI_SCALE)
      })
      .catch((cause: unknown) => {
        setError(formatIpcError(cause, '读取界面设置失败'))
      })
  }, [setThemeMode, setScale])

  // 菜单栏的 ⌘+ / ⌘- 也在改同一个值，这里跟着更新才不会两边显示不一致。
  useEffect(() => {
    return window.nioma.ui.onChanged((prefs) => setScale(prefs.scale ?? DEFAULT_UI_SCALE))
  }, [setScale])

  async function choose(mode: ThemeMode): Promise<void> {
    // Apply immediately; persist in the background.
    setThemeMode(mode)
    applyTheme(mode)
    setError('')
    try {
      await window.nioma.ui.set({ theme: mode })
      notifySettingsSaved(`主题：${MODE_LABELS[mode]}`)
    } catch (cause) {
      setError(formatIpcError(cause, '保存主题设置失败'))
    }
  }

  async function changeScale(next: number): Promise<void> {
    const target = clampUiScale(next)
    if (target === scale) return
    // 先改显示值；主进程拿到后会立刻给窗口设 zoomFactor。
    setScale(target)
    setError('')
    try {
      const prefs = await window.nioma.ui.set({ scale: target })
      setScale(prefs.scale ?? DEFAULT_UI_SCALE)
      notifySettingsSaved(`界面缩放 ${target}%`)
    } catch (cause) {
      setScale(scale)
      setError(formatIpcError(cause, '保存界面缩放失败'))
    }
  }

  async function chooseNotifyPlacement(value: string): Promise<void> {
    const next = value as NotificationPlacement
    setNotifyPlacement(next)
    setError('')
    try {
      await window.nioma.ui.set({ notifyPlacement: next })
      notifySettingsSaved(`通知位置：${PLACEMENT_LABELS[next]}`)
    } catch (cause) {
      setError(formatIpcError(cause, '保存通知位置失败'))
    }
  }

  async function chooseNotifyDurationMs(value: string): Promise<void> {
    const next = Number(value)
    setNotifyDurationMs(next)
    setError('')
    try {
      await window.nioma.ui.set({ notifyDurationMs: next })
      notifySettingsSaved(next >= 60000 ? '通知展示时长：1 分钟' : `通知展示时长：${Math.round(next / 1000)} 秒`)
    } catch (cause) {
      setError(formatIpcError(cause, '保存通知展示时长失败'))
    }
  }

  return (
    <>
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>外观</h2>
            <p className="muted">
              主题与界面缩放即时生效并保存在本机（~/.nioma/ui.json），窗口背景与系统对话框同步跟随。
            </p>
          </div>
        </header>

        {error ? <div className="alert error">{error}</div> : null}

        <div className="theme-options" role="radiogroup" aria-label="主题">
          {THEME_MODES.map((mode) => (
            <button
              key={mode}
              type="button"
              role="radio"
              aria-checked={themeMode === mode}
              className={themeMode === mode ? 'theme-option active' : 'theme-option'}
              onClick={() => void choose(mode)}
            >
              <span className="theme-option-label">{MODE_LABELS[mode]}</span>
              <span className="theme-option-hint">{MODE_HINTS[mode]}</span>
            </button>
          ))}
        </div>

        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">界面缩放</div>
              <div className="setting-row-hint">
                整页等比放大，文字和间距一起变；⌘+ / ⌘- 同步调整，默认 {DEFAULT_UI_SCALE}%
              </div>
            </div>
            <div className="setting-row-actions">
              <div className="scale-stepper" role="group" aria-label="界面缩放">
                <button
                  type="button"
                  className="scale-step"
                  aria-label={`缩小到 ${Math.max(scale - UI_SCALE_STEP, MIN_UI_SCALE)}%`}
                  disabled={scale <= MIN_UI_SCALE}
                  onClick={() => void changeScale(scale - UI_SCALE_STEP)}
                >
                  −
                </button>
                <span className="scale-value" aria-live="polite">
                  {scale}%
                </span>
                <button
                  type="button"
                  className="scale-step"
                  aria-label={`放大到 ${Math.min(scale + UI_SCALE_STEP, MAX_UI_SCALE)}%`}
                  disabled={scale >= MAX_UI_SCALE}
                  onClick={() => void changeScale(scale + UI_SCALE_STEP)}
                >
                  +
                </button>
              </div>
              <button
                type="button"
                className="scale-reset"
                disabled={scale === DEFAULT_UI_SCALE}
                onClick={() => void changeScale(DEFAULT_UI_SCALE)}
              >
                恢复默认
              </button>
            </div>
          </div>
        </div>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>链接打开方式</h2>
            <p className="muted">
              Markdown 里的网页链接默认在哪里打开；鼠标悬停在链接上时会露出另一种方式的快捷按钮。没有会话时与 mailto 链接仍使用系统默认浏览器。
            </p>
          </div>
        </header>

        <div className="theme-options" role="radiogroup" aria-label="链接打开方式">
          {LINK_OPEN_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={linkOpenMode === option.value}
              className={linkOpenMode === option.value ? 'theme-option active' : 'theme-option'}
              onClick={() => {
                setLinkOpenMode(option.value)
                notifySettingsSaved(`链接打开方式：${option.label}`)
              }}
            >
              <span className="theme-option-label">{option.label}</span>
              <span className="theme-option-hint">{option.hint}</span>
            </button>
          ))}
        </div>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>会话状态</h2>
            <p className="muted">
              侧栏每个会话显示当前状态：执行中、等你回复、失败、已完成未读。项目行汇总该项目下会话的最高优先级状态，切走项目也能看到哪里在运行、哪里等你回复。打开会话并让窗口处于前台后，未读标记自动清除。
            </p>
          </div>
        </header>

        <div className="theme-options" role="radiogroup" aria-label="会话状态显示方式">
          {STATUS_STYLE_OPTIONS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={statusStyle === option.value}
              className={statusStyle === option.value ? 'theme-option active' : 'theme-option'}
              onClick={() => {
                setStatusStyle(option.value)
                notifySettingsSaved()
              }}
            >
              <span className="theme-option-label">{option.label}</span>
              <span className="theme-option-hint">{option.hint}</span>
            </button>
          ))}
        </div>

        <p className="muted session-status-legend">
          {LEGEND.map((status) => (
            <span key={status} className={`legend-item is-${status}`} title={SESSION_STATUS_HINTS[status]}>
              <span className={`legend-dot is-${status}`} aria-hidden="true" />
              {SESSION_STATUS_LABELS[status]}
            </span>
          ))}
        </p>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>内置终端</h2>
            <p className="muted">
              默认 Shell 按平台分别保存。已有标签不随偏好变化；新标签使用这里的默认值。指定项失效时会提示重新选择，不会静默替换。
            </p>
          </div>
        </header>

        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">默认 Shell</div>
              <div className="setting-row-hint">
                {platformKey === 'win32'
                  ? 'Windows 可选 PowerShell 7、Windows PowerShell 或 cmd；跟随系统默认时按此顺序自动回退'
                  : 'macOS 可选系统登录 Shell（默认）、zsh 或 bash'}
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="默认 Shell"
                value={preferredShell === 'login' ? '' : preferredShell ?? ''}
                options={[
                  {
                    value: '',
                    label: '跟随系统默认',
                    description: defaultProfile?.label,
                  },
                  ...shellProfiles
                    // 「登录 Shell」就是系统默认本身：合并进「跟随系统默认」显示，
                    // 不再作为独立选项出现（存储里已选 login 的也按跟随展示）。
                    .filter((item) => item.id !== 'login')
                    .map((item) => ({
                      value: item.id,
                      label: item.label,
                      description: item.available ? undefined : (item.reason ?? '不可用'),
                      disabled: !item.available,
                    })),
                ]}
                onChange={(value) => void chooseDefaultShell(value)}
              />
            </div>
          </div>
        </div>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>通知</h2>
            <p className="muted">
              角落通知（清理、撤回、导出结果这类）的展示位置与停留时长。带操作按钮的通知（如废纸篓撤回）有自己的生命周期，不受这些设置影响。
            </p>
          </div>
        </header>

        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">通知位置</div>
              <div className="setting-row-hint">出现在屏幕的哪个角</div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="通知位置"
                value={notifyPlacement}
                options={NOTIFICATION_PLACEMENTS.map((placement) => ({
                  value: placement,
                  label: PLACEMENT_LABELS[placement],
                }))}
                onChange={(value) => void chooseNotifyPlacement(String(value))}
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">通知展示时长</div>
              <div className="setting-row-hint">没有操作按钮的普通通知停留多久后自动关闭；带操作的通知不受影响</div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="通知展示时长"
                value={String(notifyDurationMs)}
                options={NOTIFY_DURATION_PRESETS.map((ms) => ({
                  value: String(ms),
                  label: ms >= 60000 ? '1 分钟' : `${Math.round(ms / 1000)} 秒`,
                }))}
                onChange={(value) => void chooseNotifyDurationMs(String(value))}
              />
            </div>
          </div>
        </div>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>对话</h2>
            <p className="muted">
              右上角的「导航」悬停展开全部消息，点一条直接滚到那条并短暂高亮。消息少时它只是一排比正文还长的列表，所以默认超过 {DEFAULT_MESSAGE_NAV_MIN_COUNT} 条才出现。
            </p>
          </div>
        </header>

        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">显示消息导航</div>
              <div className="setting-row-hint">关闭后对话右上角不再出现「导航」入口</div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={navEnabled}
                onChange={(checked) => {
                  setNavEnabled(checked)
                  notifySettingsSaved()
                }}
              >
                启用
              </Checkbox>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">出现条件</div>
              <div className="setting-row-hint">
                消息数超过下面这个值时才显示，当前阈值 {navMinCount} 条
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="消息导航出现阈值"
                value={String(navMinCount)}
                options={navCountOptions.map((value) => ({ value: String(value), label: `${value} 条` }))}
                onChange={(value) => {
                  setNavMinCount(Number(value))
                  notifySettingsSaved()
                }}
              />
            </div>
          </div>
        </div>
      </section>
    </>
  )
}
