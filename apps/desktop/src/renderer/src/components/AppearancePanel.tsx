import { useEffect, useState } from 'react'
import { useAtom } from 'jotai'
import { THEME_MODES, type ThemeMode } from '@nioma/protocol'
import { themeModeAtom } from '../atoms/ui-atoms'
import { applyTheme } from '../lib/theme'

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

export function AppearancePanel(): React.JSX.Element {
  const [themeMode, setThemeMode] = useAtom(themeModeAtom)
  const [error, setError] = useState('')

  useEffect(() => {
    window.nioma.ui
      .get()
      .then((prefs) => setThemeMode(prefs.theme))
      .catch((cause: unknown) => {
        setError(cause instanceof Error ? cause.message : '读取主题设置失败')
      })
  }, [setThemeMode])

  async function choose(mode: ThemeMode): Promise<void> {
    // Apply immediately; persist in the background.
    setThemeMode(mode)
    applyTheme(mode)
    setError('')
    try {
      await window.nioma.ui.set({ theme: mode })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存主题设置失败')
    }
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>外观</h2>
          <p className="muted">主题即时生效并保存在本机（~/.nioma/ui.json），窗口背景与系统对话框同步跟随。</p>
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
    </section>
  )
}