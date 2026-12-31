import { useEffect, useState } from 'react'
import type { PiPolicy, PiRequest, PiStatus } from '@nioma/protocol'
import { Button, Select, confirm } from '../ui'

const policies = [
  { value: 'off', label: '关闭' },
  { value: 'notify', label: '仅提醒' },
  { value: 'compatible', label: '自动更新同一主版本' },
  { value: 'latest', label: '跟随最新稳定版（含跨主版本）' },
]

export function PiSdkPanel() {
  const [state, setState] = useState<PiStatus>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  async function send(request: PiRequest) {
    setPending(true)
    setError('')
    try {
      setState(await window.nioma.piSdk(request))
    } catch {
      setError('无法获取 Pi SDK 状态，请稍后重试。')
    } finally {
      setPending(false)
    }
  }
  useEffect(() => {
    if (!window.nioma.piSdk) return
    if (!state) void send({ action: 'status' })
    if (!state?.busy) return
    const timer = setTimeout(() => void send({ action: 'status' }), 1500)
    return () => clearTimeout(timer)
  }, [state])

  if (!state) return error ? <p role="alert">{error}</p> : null
  const { current, builtin, installed, selected, latest, policy, removable = [] } = state
  const busy = pending || state.busy
  const newer = latest && latest.localeCompare(current, 'en', { numeric: true }) > 0
  return <>
    <h3>Pi SDK</h3>
    <p>当前 {current} · 内置 {builtin} · npm 官方稳定版 {latest ?? '尚未检查'}</p>
    <div className="settings-actions">
      <Select aria-label="Pi SDK 更新策略" options={policies} value={policy} disabled={busy}
        onChange={value => void send({ action: 'policy', policy: value as PiPolicy })} />
      <Button variant="ghost" disabled={busy} onClick={() => void send({ action: 'check' })}>
        {busy ? '处理中…' : '检查 SDK 更新'}
      </Button>
      {newer && latest !== selected && <Button variant="primary" disabled={busy}
        onClick={() => void send({ action: 'install', version: latest })}>安装 {latest}</Button>}
    </div>
    <p className="muted">开启后会在启动时和每 24 小时检查一次。新版本通过加载检查后，下次启动生效。</p>
    {installed.length > 0 && <>
      <div className="settings-actions">
        <Select aria-label="下次启动使用的 Pi SDK" value={selected} disabled={busy}
          options={[builtin, ...installed].map(value => ({ value, label: value === builtin ? value + '（内置）' : value }))}
          onChange={version => void send({ action: 'select', version })} />
        <Button variant="ghost" disabled={busy || selected === builtin}
          onClick={() => void send({ action: 'select', version: builtin })}>恢复内置版本</Button>
      </div>
      <p className="muted">手动切换版本会关闭自动更新。</p>
    </>}
    <p className="muted">启动后自动清理不高于内置版本的独立副本。手动清理会保留当前、待启用和回滚版本。</p>
    {removable.length > 0 && <div className="settings-actions">
      <Button variant="ghost" disabled={busy} onClick={async () => {
        const ok = await confirm({
          title: '清理旧版 Pi SDK？',
          content: '将从本机删除 ' + removable.join('、') + '，清理后无法直接切回这些版本。',
          tone: 'warn', okText: '确认清理', cancelText: '取消',
        })
        if (ok) await send({ action: 'cleanup', versions: removable })
      }}>清理旧版本（{removable.length}）</Button>
    </div>}
    {state.cleanupMessage && <p role="status">{state.cleanupMessage}</p>}
    {selected !== current && <p role="status">下次启动将使用 Pi SDK {selected}，当前任务不受影响。</p>}
    {(error || state.error) && <p className="alert error" role="alert">{error || state.error}</p>}
  </>
}
