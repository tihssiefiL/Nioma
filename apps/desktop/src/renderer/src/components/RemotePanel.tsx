import { useEffect, useState } from 'react'
import { useSetAtom } from 'jotai'
import { QRCodeSVG } from 'qrcode.react'
import { MOBILE_APP_URL } from '@nioma/protocol'
import type {
  RemoteConfigSnapshot,
  RemoteDevice,
  RemoteNetworkPeer,
  RemotePairingRequest,
} from '@nioma/protocol'
import { Button, Input, Modal, Switch, confirm, notify } from '../ui'
import { settingsSectionAtom } from '../atoms/app-view-atoms'
import { formatIpcError } from '../lib/ipc-error'

function formatAt(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { hour12: false }).slice(5)
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
}

function pathLabel(path: RemoteNetworkPeer['path']): string {
  const suffix = path.rttMs !== undefined ? ` · ${path.rttMs}ms` : ''
  switch (path.mode) {
    case 'direct':
      return path.addr ? `直连 ${path.addr}${suffix}` : `直连${suffix}`
    case 'relay':
      return path.addr ? `中继 ${path.addr}${suffix}` : `中继${suffix}`
    default:
      return '尚未建立连接'
  }
}

/** 调试摘要文本：只包含网络/端点/配对状态与请求结果，不含任务正文、参数与密钥。 */
function debugSummary(snapshot: RemoteConfigSnapshot): string {
  const iso = (at: number): string => new Date(at).toISOString()
  const lines: string[] = [
    `电脑名称：${snapshot.desktopName}`,
    `网络：${snapshot.network}`,
    `端点：${snapshot.endpoints.length} 个`,
    ...snapshot.endpoints.map(
      (endpoint) => `  - [${endpoint.kind}] ${endpoint.endpointId}`,
    ),
    `中继：${snapshot.relays.length === 0 ? '无' : ''}`,
    ...snapshot.relays.map(
      (relay) => `  - ${relay.url} ${relay.connected ? '已连接' : '未连接'}`,
    ),
    `手机线路：${snapshot.peers.length === 0 ? '无在线手机' : ''}`,
    ...snapshot.peers.map(
      (peer) => `  - ${peer.name} ${peer.id.slice(0, 12)} ${pathLabel(peer.path)}`,
    ),
    `配对：${snapshot.pairing ? `有效至 ${iso(snapshot.pairing.expiresAt)}` : '无'}；待确认 ${snapshot.pendingPairings.length} 个`,
    ...snapshot.pendingPairings.map(
      (request) => `  - ${request.name} ${request.fingerprint} 有效期至 ${iso(request.expiresAt)}`,
    ),
    `最近请求（${snapshot.diagnostics.recentRequests.length} 条）：`,
    ...snapshot.diagnostics.recentRequests.map(
      (item) =>
        `  ${iso(item.at)} ${item.ok ? 'OK' : 'ERR'} ${item.method} ${item.deviceName ?? item.deviceId ?? '-'} ${item.durationMs}ms${item.errorCode ? ` ${item.errorCode} ${item.errorMessage ?? ''}` : ''}`,
    ),
  ]
  return lines.join('\n')
}

type NameDialog =
  | { kind: 'desktop'; initial: string }
  | { kind: 'device'; device: RemoteDevice; initial: string }

export function RemotePanel(): React.JSX.Element {
  const setSettingsSection = useSetAtom(settingsSectionAtom)
  const [snapshot, setSnapshot] = useState<RemoteConfigSnapshot | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [confirming, setConfirming] = useState<RemotePairingRequest | null>(null)
  const [nameDialog, setNameDialog] = useState<NameDialog | null>(null)
  const [nameDraft, setNameDraft] = useState('')
  const [nameSaving, setNameSaving] = useState(false)

  async function refresh(): Promise<void> {
    try {
      const next = await window.nioma.remote.status()
      setSnapshot(next)
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
    const off = window.nioma.remote.onChanged(() => void refresh())
    return off
  }, [])

  async function run(action: () => Promise<void>, failureTitle: string): Promise<void> {
    if (saving) return
    setSaving(true)
    setError('')
    try {
      await action()
    } catch (cause) {
      const message = formatIpcError(cause)
      setError(message)
      notify.error({ title: failureTitle, description: message })
    } finally {
      setSaving(false)
    }
  }

  function applySnapshot(next: RemoteConfigSnapshot): void {
    setSnapshot(next)
  }

  async function toggleEnabled(enabled: boolean): Promise<void> {
    if (!snapshot) return
    await run(async () => {
      const next = await window.nioma.remote.saveConfig({
        ...snapshot.config,
        enabled,
      })
      applySnapshot(next)
    }, '保存失败')
  }

  async function copy(text: string, label: string): Promise<void> {
    try {
      await window.nioma.clipboard.write(text)
      notify.success({ title: `已复制${label}` })
    } catch (cause) {
      notify.error({ title: '复制失败', description: formatIpcError(cause) })
    }
  }

  async function openMobileRepo(): Promise<void> {
    const ok = await window.nioma.update.open(MOBILE_APP_URL)
    if (!ok) notify.error({ title: '打开失败', description: '地址校验未通过。' })
  }

  async function startPairing(): Promise<void> {
    await run(async () => {
      applySnapshot(await window.nioma.remote.startPairing())
    }, '生成配对码失败')
  }

  async function cancelPairing(): Promise<void> {
    await run(async () => {
      applySnapshot(await window.nioma.remote.cancelPairing())
    }, '取消配对失败')
  }

  function openConfirm(request: RemotePairingRequest): void {
    setConfirming(request)
  }

  async function confirmPairing(): Promise<void> {
    if (!confirming) return
    await run(async () => {
      const next = await window.nioma.remote.confirmPairing({ requestId: confirming.id })
      applySnapshot(next)
      setConfirming(null)
      notify.success({ title: '设备已配对' })
    }, '确认配对失败')
  }

  function openNameDialog(dialog: NameDialog): void {
    setNameDraft(dialog.initial)
    setNameDialog(dialog)
  }

  async function saveName(): Promise<void> {
    if (!snapshot || !nameDialog || nameSaving) return
    const name = nameDraft.trim()
    if (!name) return
    setNameSaving(true)
    setError('')
    try {
      const next =
        nameDialog.kind === 'desktop'
          ? await window.nioma.remote.saveConfig({ ...snapshot.config, desktopName: name })
          : await window.nioma.remote.renameDevice(nameDialog.device.id, name)
      applySnapshot(next)
      setNameDialog(null)
      notify.success({ title: '名称已更新' })
    } catch (cause) {
      const message = formatIpcError(cause)
      setError(message)
      notify.error({ title: '修改名称失败', description: message })
    } finally {
      setNameSaving(false)
    }
  }

  async function revokeDevice(device: RemoteDevice): Promise<void> {
    const ok = await confirm({
      title: '解除绑定',
      content: `解除「${device.name}」的绑定后，它会立即失去访问权限，后续请求全部被拒绝；重新使用需要重新配对。`,
      okText: '解除绑定',
      tone: 'danger',
    })
    if (!ok) return
    setBusyId(device.id)
    await run(async () => {
      applySnapshot(await window.nioma.remote.revokeDevice(device.id))
    }, '解除绑定失败')
    setBusyId(null)
  }

  if (loading || !snapshot) {
    return (
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>远程连接</h2>
          </div>
        </header>
        {error ? <div className="alert error">{error}</div> : null}
        <p className="muted">正在读取远程连接配置…</p>
      </section>
    )
  }

  return (
    <>
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>远程连接</h2>
            <p className="muted">
              在手机上继续电脑里的对话、查看进度和处理审批。电脑确认一次设备身份后，手机即可访问电脑上的全部项目与对话（含之后新增的项目）；文件与命令审批仍按桌面策略执行，可随时解除绑定。
            </p>
          </div>
          <Switch
            checked={snapshot.config.enabled}
            disabled={saving}
            onChange={(enabled) => void toggleEnabled(enabled)}
          >
            {snapshot.config.enabled ? '已启用' : '未启用'}
          </Switch>
        </header>
        {error ? <div className="alert error">{error}</div> : null}
        <div className="worker-kv">
          <div className="worker-kv-row">
            <span className="worker-kv-label">网络</span>
            <span className="worker-kv-value">
              <span className={snapshot.running ? 'worker-status is-on' : 'worker-status'}>
                {{off:'未启用',connecting:'正在连接',online:'已连接',error:'连接失败'}[snapshot.network]}
              </span>
              {snapshot.error && <span className="worker-access-error">{snapshot.error}</span>}
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">电脑名称</span>
            <span className="worker-kv-value">
              {snapshot.desktopName}
              <Button
                variant="ghost"
                disabled={saving || nameSaving}
                onClick={() => openNameDialog({ kind: 'desktop', initial: snapshot.desktopName })}
              >
                修改名称
              </Button>
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">中继</span>
            <span className="worker-kv-value">
              {snapshot.relays.length === 0
                ? '暂无中继'
                : snapshot.relays
                    .map((relay) => `${relay.url}（${relay.connected ? '已连接' : '未连接'}）`)
                    .join('；')}
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">手机线路</span>
            <span className="worker-kv-value">
              {snapshot.peers.length === 0
                ? '暂无在线手机'
                : snapshot.peers
                    .map((peer) => `${peer.name}（${peer.id.slice(0, 8)}）${pathLabel(peer.path)}`)
                    .join('；')}
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">手机端 App</span>
            <span className="worker-kv-value">
              <code>{MOBILE_APP_URL}</code>
              <Button
                variant="ghost"
                onClick={() => void copy(MOBILE_APP_URL, '手机端 GitHub 地址')}
              >
                复制地址
              </Button>
              <Button variant="ghost" onClick={() => void openMobileRepo()}>
                打开 GitHub
              </Button>
            </span>
          </div>
        </div>
      </section>
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>配对新设备</h2>
            <p className="muted">
              用手机 App 扫描二维码或输入配对码发起配对；核对手机上显示的设备码后，在电脑上确认授权。
            </p>
          </div>
        </header>
        <div
          className={
            snapshot.pendingPairings.length > 0
              ? 'worker-subsection remote-pending'
              : 'worker-subsection'
          }
        >
          <h3>
            等待确认的配对请求
            {snapshot.pendingPairings.length > 0 ? `（${snapshot.pendingPairings.length}）` : ''}
          </h3>
          {snapshot.pendingPairings.length === 0 ? (
            <p className="muted">当前没有等待确认的请求。</p>
          ) : (
            <ul className="remote-list">
              {snapshot.pendingPairings.map((request) => (
                <li key={request.id} className="remote-item">
                  <div className="remote-item-main">
                    <strong>{request.name}</strong>
                    <span className="muted remote-fingerprint">
                      {request.fingerprint}
                    </span>
                    <span className="muted">申请于 {formatTime(request.expiresAt)} 前有效</span>
                  </div>
                  <Button variant="primary" onClick={() => openConfirm(request)}>
                    确认配对
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
        {!snapshot.pairing && snapshot.endpoints.length === 0 ? (
          <p className="muted remote-note">
            请启用远程连接并等待电脑上线，再生成配对二维码。
          </p>
        ) : null}
        {snapshot.pairing ? (
          <div className="remote-pairing">
            <div className="remote-qr-row">
              <div className="remote-qr" role="img" aria-label="配对二维码">
                <QRCodeSVG
                  value={JSON.stringify(snapshot.pairing)}
                  size={220}
                  marginSize={2}
                  level="M"
                  bgColor="#ffffff"
                  fgColor="#000000"
                  title="配对二维码"
                />
              </div>
              <div className="remote-qr-hint">
                <p>用手机 App「扫码配对电脑」扫描左侧二维码。</p>
                <p className="muted">二维码 5 分钟内有效且只能使用一次，不含长期凭据。</p>
                {snapshot.pairing.endpoints?.length === 0 ? (
                  <div className="alert">
                    这个二维码没有可用的连接地址，请等待电脑上线后重新生成。
                  </div>
                ) : null}
              </div>
            </div>
            <div className="worker-kv">
              <div className="worker-kv-row">
                <span className="worker-kv-label">配对码</span>
                <span className="worker-kv-value">
                  <code>{snapshot.pairing.code}</code>
                </span>
              </div>
              <div className="worker-kv-row">
                <span className="worker-kv-label">有效期至</span>
                <span className="worker-kv-value">{formatTime(snapshot.pairing.expiresAt)}</span>
              </div>
            </div>
            <details className="remote-payload-details">
              <summary>二维码载荷（手动粘贴或复制用）</summary>
              <div className="remote-payload-row">
                <code className="remote-payload">{JSON.stringify(snapshot.pairing)}</code>
                <Button
                  variant="ghost"
                  onClick={() => void copy(JSON.stringify(snapshot.pairing), '二维码载荷')}
                >
                  复制
                </Button>
              </div>
            </details>
            <div className="remote-actions">
              <Button variant="ghost" disabled={saving} onClick={() => void cancelPairing()}>
                作废本次配对
              </Button>
            </div>
          </div>
        ) : (
          <div className="remote-actions">
            <Button variant="primary" disabled={saving || !snapshot.running} onClick={() => void startPairing()}>
              生成配对二维码
            </Button>
          </div>
        )}

      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>已配对设备</h2>
            <p className="muted">
              已配对设备与电脑共享同一套项目和对话：可继续对话、发起任务并处理审批；文件写入与命令执行仍遵循桌面审批策略。解除绑定后立即失去访问权限。
            </p>
          </div>
        </header>
        {snapshot.devices.length === 0 ? (
          <p className="muted">还没有已配对设备。</p>
        ) : (
          <ul className="remote-list">
            {snapshot.devices.map((device) => (
              <li key={device.id} className="remote-item">
                <div className="remote-item-main">
                  <strong>{device.name}</strong>
                  <span className="muted remote-fingerprint">{device.fingerprint}</span>
                  <span className="muted">可访问电脑上的全部项目与对话</span>
                  <span className="muted">
                    {device.lastSeenAt ? `最近在线 ${formatAt(device.lastSeenAt)}` : '尚未连接'}
                  </span>
                </div>
                <div className="remote-actions">
                  <Button
                    variant="ghost"
                    disabled={busyId === device.id || nameSaving}
                    onClick={() => openNameDialog({ kind: 'device', device, initial: device.name })}
                  >
                    修改名称
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busyId === device.id}
                    onClick={() => void revokeDevice(device)}
                  >
                    解除绑定
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>调试信息</h2>
            <p className="muted">
              排查连接问题：展示网络状态、端点、配对状态与最近请求的方法、结果、错误码、耗时；不包含任务正文、请求参数与密钥。
            </p>
          </div>
        </header>
        <div className="worker-kv">
          <div className="worker-kv-row">
            <span className="worker-kv-label">配对状态</span>
            <span className="worker-kv-value">
              {snapshot.pairing
                ? `配对码有效至 ${formatTime(snapshot.pairing.expiresAt)}`
                : '没有有效配对码'}
              {`；待确认请求 ${snapshot.pendingPairings.length} 个`}
            </span>
          </div>
        </div>
        {snapshot.diagnostics.recentRequests.length === 0 ? (
          <p className="muted">还没有远程请求记录。</p>
        ) : (
          <ul className="remote-diagnostics-list">
            {snapshot.diagnostics.recentRequests.map((item, index) => (
              <li key={`${item.at}-${index}`} className="remote-diagnostic">
                <span className="muted">{formatTime(item.at)}</span>
                <span className={`remote-diagnostic-result${item.ok ? ' is-ok' : ' is-error'}`}>
                  {item.ok ? '成功' : '失败'}
                </span>
                <code>{item.method}</code>
                <span className="muted">{item.deviceName ?? item.deviceId ?? '未识别设备'}</span>
                {!item.ok && item.errorCode ? (
                  <code className="remote-diagnostic-error">
                    {item.errorCode}
                    {item.errorMessage ? `：${item.errorMessage}` : ''}
                  </code>
                ) : null}
                <span className="muted">{item.durationMs} ms</span>
              </li>
            ))}
          </ul>
        )}
        <div className="remote-actions">
          <Button variant="ghost" onClick={() => void copy(debugSummary(snapshot), '调试信息')}>
            复制调试信息
          </Button>
        </div>
      </section>

      {nameDialog ? (
        <Modal
          open
          onClose={() => {
            if (!nameSaving) setNameDialog(null)
          }}
          title={
            nameDialog.kind === 'desktop'
              ? '修改电脑名称'
              : `修改手机名称：${nameDialog.device.name}`
          }
          size="md"
          closeOnBackdrop={!nameSaving}
          footer={
            <>
              <Button variant="ghost" onClick={() => setNameDialog(null)} disabled={nameSaving}>
                取消
              </Button>
              <Button
                variant="primary"
                onClick={() => void saveName()}
                disabled={nameSaving || !nameDraft.trim()}
              >
                保存
              </Button>
            </>
          }
        >
          <div className="schedule-form">
            <div className="worker-field">
              <span>
                {nameDialog.kind === 'desktop'
                  ? '电脑名称（显示在手机）'
                  : '手机名称（显示在电脑设备列表和手机）'}
              </span>
              <Input
                value={nameDraft}
                onChange={setNameDraft}
                maxLength={40}
                placeholder="最多 40 个字符"
                disabled={nameSaving}
                autoFocus
                aria-label={nameDialog.kind === 'desktop' ? '电脑名称' : '手机名称'}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault()
                    void saveName()
                  }
                }}
              />
            </div>
          </div>
        </Modal>
      ) : null}

      {confirming ? (
        <Modal
          open
          onClose={() => setConfirming(null)}
          title={`确认配对：${confirming.name}`}
          size="md"
          closeOnBackdrop={false}
          footer={
            <>
              <Button variant="ghost" onClick={() => setConfirming(null)} disabled={saving}>
                取消
              </Button>
              <Button variant="primary" onClick={() => void confirmPairing()} disabled={saving}>
                确认配对
              </Button>
            </>
          }
        >
          <div className="schedule-form">
            <div className="worker-field">
              <span>设备指纹</span>
              <code className="remote-fingerprint">{confirming.fingerprint}</code>
            </div>
            <div className="worker-field">
              <span>配对后权限</span>
              <p className="muted">
                确认后这台设备即可访问电脑上的全部项目与对话（包括之后新增的项目），可以发起任务、继续对话并处理审批；文件写入与命令执行仍按桌面策略弹审批。电脑端可随时解除绑定。
              </p>
            </div>
          </div>
        </Modal>
      ) : null}

    </>
  )
}
