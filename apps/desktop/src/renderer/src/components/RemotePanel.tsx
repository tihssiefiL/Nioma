import { useEffect, useState } from 'react'
import { useSetAtom } from 'jotai'
import { QRCodeSVG } from 'qrcode.react'
import {
  DEFAULT_REMOTE_PERMISSIONS,
  REMOTE_PERMISSIONS,
  REMOTE_PERMISSION_LABELS,
  type RemoteBridgeClient,
  type RemoteConfigSnapshot,
  type RemoteDevice,
  type RemotePairingRequest,
  type RemotePermission,
} from '@nioma/protocol'
import { Button, CheckboxGroup, Input, Modal, Switch, confirm, notify } from '../ui'
import { settingsSectionAtom } from '../atoms/app-view-atoms'
import { formatIpcError } from '../lib/ipc-error'

function formatAt(at: number): string {
  return new Date(at).toLocaleString('zh-CN', { hour12: false }).slice(5)
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
}

type ConnectorState = 'none' | 'disabled' | 'online' | 'offline'

/** 由快照推导连接状态：是否配置过连接器（存在 Bridge 凭据）、是否启用、Bridge 是否在线。 */
function connectorState(snapshot: RemoteConfigSnapshot): ConnectorState {
  if (snapshot.running && snapshot.bridgeOnline) return 'online'
  if (snapshot.running) return 'offline'
  if (snapshot.bridges.length === 0) return 'none'
  return 'disabled'
}

const CONNECTOR_LABELS: Record<ConnectorState, string> = {
  none: '未配置连接器',
  disabled: '已配置未启用',
  online: '在线',
  offline: '离线',
}

function permissionOptions() {
  return REMOTE_PERMISSIONS.map((permission) => ({
    value: permission,
    label: REMOTE_PERMISSION_LABELS[permission],
  }))
}

/** 调试摘要文本：只包含心跳/端点/配对状态与请求结果，不含任务正文、参数与密钥。 */
function debugSummary(snapshot: RemoteConfigSnapshot): string {
  const iso = (at: number): string => new Date(at).toISOString()
  const lines: string[] = [
    `远程服务：${snapshot.running ? '监听中' : '未监听'} ${snapshot.address}${snapshot.error ? `（${snapshot.error}）` : ''}`,
    `Bridge：${snapshot.bridgeOnline ? '在线' : '离线'}，凭据 ${snapshot.bridges.length} 个`,
    ...snapshot.bridges.map(
      (bridge) =>
        `  - ${bridge.name} (${bridge.id})：${bridge.lastUsedAt ? iso(bridge.lastUsedAt) : '尚未连接'}`,
    ),
    `端点：${snapshot.endpoints.length} 个`,
    ...snapshot.endpoints.map(
      (endpoint) => `  - [${endpoint.kind}] ${endpoint.url} 证书指纹=${endpoint.certFingerprint}`,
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

/**
 * 设置 → 远程连接（移动远控接入层）。
 *
 * 公开 Nioma 只管理连接开关、Bridge 凭据、配对与设备授权；
 * 手机 App、Bridge 与 Relay 在私有仓库。默认关闭，关闭时不监听任何远程端口。
 */
export function RemotePanel(): React.JSX.Element {
  const setSettingsSection = useSetAtom(settingsSectionAtom)
  const [snapshot, setSnapshot] = useState<RemoteConfigSnapshot | null>(null)
  const [portDraft, setPortDraft] = useState('')
  const [bridgeName, setBridgeName] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [bridgeToken, setBridgeToken] = useState<{ name: string; token: string } | null>(null)
  const [confirming, setConfirming] = useState<RemotePairingRequest | null>(null)
  const [confirmProjects, setConfirmProjects] = useState<string[]>([])
  const [confirmPermissions, setConfirmPermissions] = useState<RemotePermission[]>([
    ...DEFAULT_REMOTE_PERMISSIONS,
  ])
  const [editing, setEditing] = useState<RemoteDevice | null>(null)
  const [editProjects, setEditProjects] = useState<string[]>([])
  const [editPermissions, setEditPermissions] = useState<RemotePermission[]>([])

  async function refresh(adoptPort = false): Promise<void> {
    try {
      const next = await window.nioma.remote.status()
      setSnapshot(next)
      setPortDraft((current) => (adoptPort || !current ? String(next.config.port) : current))
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh(true)
    const off = window.nioma.remote.onChanged(() => void refresh(false))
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

  function applySnapshot(next: RemoteConfigSnapshot, adoptPort = true): void {
    setSnapshot(next)
    if (adoptPort) setPortDraft(String(next.config.port))
  }

  async function toggleEnabled(enabled: boolean): Promise<void> {
    if (!snapshot) return
    await run(async () => {
      const port = Number(portDraft)
      const next = await window.nioma.remote.saveConfig({
        ...snapshot.config,
        enabled,
        port: Number.isFinite(port) ? port : snapshot.config.port,
      })
      applySnapshot(next)
    }, '保存失败')
  }

  async function startManagedBridge(): Promise<void> {
    await run(async () => {
      applySnapshot(await window.nioma.remote.startBridge())
    }, '启动 Bridge 失败')
  }

  async function stopManagedBridge(): Promise<void> {
    await run(async () => {
      applySnapshot(await window.nioma.remote.stopBridge())
    }, '停止 Bridge 失败')
  }

  async function savePort(): Promise<void> {
    if (!snapshot) return
    const port = Number(portDraft)
    await run(async () => {
      const next = await window.nioma.remote.saveConfig({ ...snapshot.config, port })
      applySnapshot(next)
      notify.success({ title: '远程连接配置已保存' })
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

  async function createBridge(): Promise<void> {
    await run(async () => {
      const created = await window.nioma.remote.createBridge(bridgeName.trim() || undefined)
      setBridgeName('')
      setBridgeToken({ name: created.client.name, token: created.token })
      await refresh(false)
    }, '生成 Bridge 凭据失败')
  }

  async function revokeBridge(bridge: RemoteBridgeClient): Promise<void> {
    const ok = await confirm({
      title: '撤销 Bridge 凭据',
      content: `撤销「${bridge.name}」后，它立即无法连接本机远程接口。`,
      okText: '撤销凭据',
      tone: 'danger',
    })
    if (!ok) return
    setBusyId(bridge.id)
    await run(async () => {
      applySnapshot(await window.nioma.remote.revokeBridge(bridge.id))
    }, '撤销失败')
    setBusyId(null)
  }

  async function startPairing(): Promise<void> {
    await run(async () => {
      applySnapshot(await window.nioma.remote.startPairing(), false)
    }, '生成配对码失败')
  }

  async function cancelPairing(): Promise<void> {
    await run(async () => {
      applySnapshot(await window.nioma.remote.cancelPairing(), false)
    }, '取消配对失败')
  }

  function openConfirm(request: RemotePairingRequest): void {
    setConfirming(request)
    setConfirmProjects(snapshot?.availableProjects.map((project) => project.id) ?? [])
    setConfirmPermissions([...DEFAULT_REMOTE_PERMISSIONS])
  }

  async function confirmPairing(): Promise<void> {
    if (!confirming) return
    await run(async () => {
      const next = await window.nioma.remote.confirmPairing({
        requestId: confirming.id,
        projectIds: confirmProjects,
        permissions: confirmPermissions,
      })
      applySnapshot(next, false)
      setConfirming(null)
      notify.success({ title: '设备已配对' })
    }, '确认配对失败')
  }

  function openEdit(device: RemoteDevice): void {
    setEditing(device)
    setEditProjects([...device.projectIds])
    setEditPermissions([...device.permissions])
  }

  async function saveDevice(): Promise<void> {
    if (!editing) return
    await run(async () => {
      const next = await window.nioma.remote.updateDevice({
        deviceId: editing.id,
        projectIds: editProjects,
        permissions: editPermissions,
      })
      applySnapshot(next, false)
      setEditing(null)
    }, '保存设备授权失败')
  }

  async function revokeDevice(device: RemoteDevice): Promise<void> {
    const ok = await confirm({
      title: '撤销配对设备',
      content: `撤销「${device.name}」后，它的请求会立即被拒绝；重新使用需要重新扫码配对。`,
      okText: '撤销设备',
      tone: 'danger',
    })
    if (!ok) return
    setBusyId(device.id)
    await run(async () => {
      applySnapshot(await window.nioma.remote.revokeDevice(device.id), false)
    }, '撤销设备失败')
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

  const state = connectorState(snapshot)
  const projectName = (id: string): string =>
    snapshot.availableProjects.find((project) => project.id === id)?.name ?? id

  return (
    <>
      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>远程连接</h2>
            <p className="muted">
              允许已配对的手机通过桌面 Bridge 查看、提交只读 Worker 任务并处理待审批项。默认关闭；
              关闭时不监听远程端口，也不会拨号。手机 App、Bridge 与 Relay 不在本仓库内。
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
            <span className="worker-kv-label">状态</span>
            <span className="worker-kv-value">
              <span
                className={`worker-status${state === 'online' ? ' is-on' : ''}${
                  snapshot.error ? ' is-error' : ''
                }`}
              >
                {CONNECTOR_LABELS[state]}
              </span>
              {snapshot.error ? <span className="worker-access-error">{snapshot.error}</span> : null}
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">本机地址</span>
            <span className="worker-kv-value">
              <code>{snapshot.address}</code>
            </span>
          </div>
          {snapshot.endpoints.length > 0 ? (
            <div className="worker-kv-row">
              <span className="worker-kv-label">Bridge 地址</span>
              <span className="worker-kv-value">
                {snapshot.endpoints.map((endpoint) => (
                  <span key={endpoint.url} className="remote-endpoint">
                    <span className="badge">
                      {endpoint.kind === 'tailscale'
                        ? 'Tailscale'
                        : endpoint.kind === 'lan'
                          ? '局域网'
                          : '中继'}
                    </span>
                    <code>{endpoint.url}</code>
                  </span>
                ))}
              </span>
            </div>
          ) : null}
          <div className="worker-kv-row">
            <span className="worker-kv-label">桌面指纹</span>
            <span className="worker-kv-value">
              <code className="remote-fingerprint">{snapshot.identity.fingerprint}</code>
              <Button
                variant="ghost"
                onClick={() => void copy(snapshot.identity.fingerprint, '桌面指纹')}
              >
                复制
              </Button>
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">监听端口</span>
            <span className="worker-kv-value">
              <Input
                value={portDraft}
                onChange={setPortDraft}
                inputMode="numeric"
                aria-label="远程连接监听端口"
              />
              <Button variant="ghost" disabled={saving} onClick={() => void savePort()}>
                保存
              </Button>
            </span>
          </div>
        </div>
        <p className="muted remote-note">
          首版依赖「外部接管」已启用且项目已授权；手机只能看到设备获准的项目。保存端口后会立即重启本机监听。
        </p>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>桌面 Bridge 凭据</h2>
            <p className="muted">
              Bridge 是单独安装的桌面伴侣进程，用下面的 Token 连接本机地址并转发手机请求。Token 只在生成时显示一次。
            </p>
          </div>
        </header>
        <div className="remote-inline-form">
          <Input
            value={bridgeName}
            onChange={setBridgeName}
            placeholder="Bridge 名称（可选）"
            aria-label="Bridge 名称"
          />
          <Button variant="primary" disabled={saving} onClick={() => void createBridge()}>
            生成 Bridge 凭据
          </Button>
        </div>
        {snapshot.bridges.length === 0 ? (
          <p className="muted">还没有 Bridge 凭据。</p>
        ) : (
          <ul className="remote-list">
            {snapshot.bridges.map((bridge) => (
              <li key={bridge.id} className="remote-item">
                <div className="remote-item-main">
                  <strong>{bridge.name}</strong>
                  <span className="muted">
                    {bridge.lastUsedAt ? `最近使用 ${formatAt(bridge.lastUsedAt)}` : '尚未使用'}
                  </span>
                </div>
                <Button
                  variant="ghost"
                  disabled={busyId === bridge.id}
                  onClick={() => void revokeBridge(bridge)}
                >
                  撤销
                </Button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>托管 Bridge 进程</h2>
            <p className="muted">
              Nioma 可直接启动并管理 desktop-bridge 子进程：启用远程连接且已有 Bridge 凭据时自动启动，退出 Nioma 时自动停止。
            </p>
          </div>
        </header>
        <div className="worker-kv">
          <div className="worker-kv-row">
            <span className="worker-kv-label">进程状态</span>
            <span className="worker-kv-value">
              <span className={`worker-status${snapshot.managedBridge.running ? ' is-on' : ''}`}>
                {snapshot.managedBridge.running
                  ? '运行中'
                  : snapshot.managedBridge.available
                    ? '未运行'
                    : '未找到程序'}
              </span>
              {snapshot.managedBridge.running && snapshot.managedBridge.pid ? (
                <span className="muted">PID {snapshot.managedBridge.pid}</span>
              ) : null}
              {snapshot.bridgeOnline ? <span className="muted">心跳在线</span> : null}
            </span>
          </div>
          {snapshot.managedBridge.binaryPath ? (
            <div className="worker-kv-row">
              <span className="worker-kv-label">程序路径</span>
              <span className="worker-kv-value">
                <code className="remote-payload">{snapshot.managedBridge.binaryPath}</code>
              </span>
            </div>
          ) : null}
        </div>
        {snapshot.managedBridge.error ? <div className="alert error">{snapshot.managedBridge.error}</div> : null}
        <div className="remote-actions">
          <Button
            variant="primary"
            disabled={
              saving ||
              snapshot.managedBridge.running ||
              !snapshot.managedBridge.available ||
              snapshot.bridges.length === 0
            }
            onClick={() => void startManagedBridge()}
          >
            启动 Bridge
          </Button>
          <Button
            variant="ghost"
            disabled={saving || !snapshot.managedBridge.running}
            onClick={() => void stopManagedBridge()}
          >
            停止 Bridge
          </Button>
        </div>
        <p className="muted remote-note">
          可用环境变量 NIOMA_BRIDGE_BIN 指定程序路径。手动停止后本次运行不会自动重启；重新启用远程连接或点「启动 Bridge」可恢复；退出 Nioma 时自动停止。
        </p>
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>配对新设备</h2>
            <p className="muted">
              生成短时一次性二维码载荷（不含长期凭据），手机核对桌面指纹后用新设备私钥签名申请，再在这里显式确认。
            </p>
          </div>
        </header>
        {!snapshot.pairing && snapshot.endpoints.length === 0 ? (
          <p className="muted remote-note">
            当前还没有 Bridge 上报的直连地址：请先启动 desktop-bridge 并确认状态为在线，再生成配对二维码；否则手机扫码后会提示没有连接地址。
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
                    这个配对码里还没有 Bridge 直连地址：请先启动 desktop-bridge 并确认状态为在线，再重新生成配对码；否则手机扫码后会提示没有连接地址。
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
              <div className="worker-kv-row">
                <span className="worker-kv-label">二维码载荷</span>
                <span className="worker-kv-value">
                  <code className="remote-payload">{JSON.stringify(snapshot.pairing)}</code>
                  <Button
                    variant="ghost"
                    onClick={() => void copy(JSON.stringify(snapshot.pairing), '二维码载荷')}
                  >
                    复制
                  </Button>
                </span>
              </div>
            </div>
            <div className="remote-actions">
              <Button variant="ghost" disabled={saving} onClick={() => void cancelPairing()}>
                作废本次配对
              </Button>
            </div>
          </div>
        ) : (
          <div className="remote-actions">
            <Button variant="primary" disabled={saving} onClick={() => void startPairing()}>
              生成配对二维码
            </Button>
          </div>
        )}

        <div className="worker-subsection">
          <h3>等待确认的配对请求</h3>
          {snapshot.pendingPairings.length === 0 ? (
            <p className="muted">当前没有等待确认的请求。</p>
          ) : (
            <ul className="remote-list">
              {snapshot.pendingPairings.map((request) => (
                <li key={request.id} className="remote-item">
                  <div className="remote-item-main">
                    <strong>{request.name}</strong>
                    <span className="muted remote-fingerprint">{request.fingerprint}</span>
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
      </section>

      <section className="settings-block">
        <header className="settings-block-header">
          <div>
            <h2>已配对设备</h2>
            <p className="muted">
              设备默认拥有查看、只读提交、取消自己提交的任务、普通审批与高危审批权限；高危项批准需长按确认，可按设备关闭。可授权项目来自「外部接管」中启用的项目，新建项目需先在「外部接管」里勾选授权。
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
                  <span className="muted">
                    项目：
                    {device.projectIds.length === 0
                      ? '未授权任何项目'
                      : device.projectIds.map(projectName).join('、')}
                  </span>
                  <span className="muted">
                    权限：{device.permissions.map((item) => REMOTE_PERMISSION_LABELS[item]).join('、') || '无'}
                  </span>
                  <span className="muted">
                    {device.lastSeenAt ? `最近在线 ${formatAt(device.lastSeenAt)}` : '尚未连接'}
                  </span>
                </div>
                <div className="remote-actions">
                  <Button variant="ghost" onClick={() => openEdit(device)}>
                    编辑授权
                  </Button>
                  <Button
                    variant="ghost"
                    disabled={busyId === device.id}
                    onClick={() => void revokeDevice(device)}
                  >
                    撤销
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
              排查连接问题：展示 Bridge 心跳、端点、配对状态与最近请求的方法、结果、错误码、耗时；不包含任务正文、请求参数与密钥。
            </p>
          </div>
        </header>
        <div className="worker-kv">
          <div className="worker-kv-row">
            <span className="worker-kv-label">Bridge 心跳</span>
            <span className="worker-kv-value">
              {snapshot.bridges.length === 0
                ? '未创建 Bridge 凭据'
                : snapshot.bridgeOnline
                  ? '在线'
                  : '离线'}
              {snapshot.bridges.map((bridge) => (
                <span key={bridge.id} className="muted">
                  {bridge.name}：{bridge.lastUsedAt ? `最近使用 ${formatAt(bridge.lastUsedAt)}` : '尚未连接'}
                </span>
              ))}
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">配对状态</span>
            <span className="worker-kv-value">
              {snapshot.pairing
                ? `配对码有效至 ${formatTime(snapshot.pairing.expiresAt)}`
                : '没有有效配对码'}
              {`；待确认请求 ${snapshot.pendingPairings.length} 个`}
            </span>
          </div>
          <div className="worker-kv-row">
            <span className="worker-kv-label">Bridge 端点</span>
            <span className="worker-kv-value">
              {snapshot.endpoints.length === 0 ? '无' : `${snapshot.endpoints.length} 个（见上方地址）`}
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

      {bridgeToken ? (
        <Modal
          open
          onClose={() => setBridgeToken(null)}
          title={`${bridgeToken.name} 的 Bridge 凭据`}
          size="sm"
          closeOnBackdrop={false}
          footer={
            <Button variant="primary" onClick={() => setBridgeToken(null)}>
              我已保存
            </Button>
          }
        >
          <div className="schedule-form">
            <div className="alert">Token 只显示这一次，关闭后无法再次查看；丢失请撤销后重新生成。</div>
            <div className="worker-field">
              <span>本机地址</span>
              <code>{snapshot.address}</code>
            </div>
            <div className="worker-field">
              <span>Bridge Token</span>
              <div className="worker-token-row">
                <code className="worker-token">{bridgeToken.token}</code>
                <Button variant="ghost" onClick={() => void copy(bridgeToken.token, 'Bridge Token')}>
                  复制
                </Button>
              </div>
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
              <span>授权项目</span>
              <p className="muted">
                可选项目来自「外部接管」已授权的项目；新建项目需先在「外部接管」里启用并勾选授权。
              </p>
              {snapshot.availableProjects.length === 0 ? (
                <p className="muted">当前没有可供授权的项目。</p>
              ) : (
                <CheckboxGroup
                  options={snapshot.availableProjects.map((project) => ({
                    value: project.id,
                    label: project.name,
                  }))}
                  value={confirmProjects}
                  onChange={setConfirmProjects}
                />
              )}
              <div className="remote-actions">
                <Button variant="ghost" onClick={() => setSettingsSection('worker')}>
                  去「外部接管」设置
                </Button>
              </div>
            </div>
            <div className="worker-field">
              <span>设备权限</span>
              <CheckboxGroup
                options={permissionOptions()}
                value={confirmPermissions}
                onChange={(value) => setConfirmPermissions(value as RemotePermission[])}
              />
            </div>
          </div>
        </Modal>
      ) : null}

      {editing ? (
        <Modal
          open
          onClose={() => setEditing(null)}
          title={`编辑设备授权：${editing.name}`}
          size="md"
          closeOnBackdrop={false}
          footer={
            <>
              <Button variant="ghost" onClick={() => setEditing(null)} disabled={saving}>
                取消
              </Button>
              <Button variant="primary" onClick={() => void saveDevice()} disabled={saving}>
                保存
              </Button>
            </>
          }
        >
          <div className="schedule-form">
            <div className="worker-field">
              <span>授权项目</span>
              <p className="muted">
                可选项目来自「外部接管」已授权的项目；新建项目需先在「外部接管」里启用并勾选授权。
              </p>
              {snapshot.availableProjects.length === 0 ? (
                <p className="muted">当前没有可供授权的项目。</p>
              ) : (
                <CheckboxGroup
                  options={snapshot.availableProjects.map((project) => ({
                    value: project.id,
                    label: project.name,
                  }))}
                  value={editProjects}
                  onChange={setEditProjects}
                />
              )}
              <div className="remote-actions">
                <Button variant="ghost" onClick={() => setSettingsSection('worker')}>
                  去「外部接管」设置
                </Button>
              </div>
            </div>
            <div className="worker-field">
              <span>设备权限</span>
              <CheckboxGroup
                options={permissionOptions()}
                value={editPermissions}
                onChange={(value) => setEditPermissions(value as RemotePermission[])}
              />
            </div>
          </div>
        </Modal>
      ) : null}
    </>
  )
}
