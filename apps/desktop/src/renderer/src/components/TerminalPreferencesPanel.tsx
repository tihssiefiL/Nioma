import { useEffect, useState } from 'react'
import { useSetAtom } from 'jotai'
import { DEFAULT_TERMINAL_TAB_LIMITS, isTerminalTabLimits, type TerminalTabLimits } from '@nioma/protocol'
import { settingsFormDirtyAtom } from '../atoms/app-view-atoms'
import { formatIpcError } from '../lib/ipc-error'
import { notifySettingsSaved } from '../lib/settings-feedback'
import { Button, Input } from '../ui'

const fields = [
  { key: 'perProject', label: '单个项目上限', hint: '同一项目下所有会话共用。' },
  { key: 'perWindow', label: '整个窗口上限', hint: '当前窗口内所有项目的标签总数。' },
] as const

function values(limits: TerminalTabLimits) {
  return { perProject: String(limits.perProject), perWindow: String(limits.perWindow) }
}

export function TerminalPreferencesPanel() {
  const [saved, setSaved] = useState<TerminalTabLimits | null>(null)
  const [draft, setDraft] = useState(values(DEFAULT_TERMINAL_TAB_LIMITS))
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const setDirty = useSetAtom(settingsFormDirtyAtom)
  const dirty = !!saved && fields.some(({ key }) => draft[key] !== String(saved[key]))
  useEffect(() => {
    setDirty(dirty)
    return () => setDirty(false)
  }, [dirty, setDirty])

  useEffect(() => {
    let disposed = false
    void window.nioma.ui.get().then((prefs) => {
      if (disposed) return
      const limits = prefs.terminalTabLimits ?? DEFAULT_TERMINAL_TAB_LIMITS
      setSaved(limits)
      setDraft(values(limits))
    }).catch((cause) => { if (!disposed) setError(formatIpcError(cause)) })
    return () => { disposed = true }
  }, [])

  const limits = { perProject: Number(draft.perProject), perWindow: Number(draft.perWindow) }
  const invalid = fields.some(({ key }) => !/^\d+$/.test(draft[key]) || !Number.isSafeInteger(limits[key]) || limits[key] < 1)
  const validation = invalid ? '请输入正整数。' : !isTerminalTabLimits(limits) ? '整个窗口上限不能小于单个项目上限。' : ''

  async function save() {
    if (!dirty || saving || validation) return
    setSaving(true)
    setError('')
    try {
      await window.nioma.ui.set({ terminalTabLimits: limits })
      setSaved(limits)
      setDraft(values(limits))
      notifySettingsSaved()
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>终端标签上限</h2>
          <p className="muted">启动中和已退出但未关闭的标签都计入上限。保存后立即生效，调低上限不会关闭现有终端。</p>
        </div>
      </header>
      <div className="setting-rows">
        {fields.map(({ key, label, hint }) => (
          <div className="setting-row" key={key}>
            <div className="setting-row-text">
              <div className="setting-row-title">{label}</div>
              <div className="setting-row-hint">{hint}默认 {DEFAULT_TERMINAL_TAB_LIMITS[key]} 个。</div>
            </div>
            <div className="setting-row-actions">
              <Input className="terminal-limit-input" size="sm" inputMode="numeric" aria-label={label}
                disabled={!saved || saving} value={draft[key]} aria-invalid={!!validation}
                onChange={(value) => setDraft({ ...draft, [key]: value })}
                onKeyDown={(event) => { if (event.key === 'Enter') void save() }} />
            </div>
          </div>
        ))}
      </div>
      {(validation || error) && <div role="alert" className="alert error">{validation || error}</div>}
      <div className="settings-actions">
        <Button disabled={!saved || saving} onClick={() => setDraft(values(DEFAULT_TERMINAL_TAB_LIMITS))}>恢复默认值</Button>
        <Button variant="primary" disabled={!dirty || saving || !!validation} onClick={() => void save()}>保存上限</Button>
      </div>
    </section>
  )
}
