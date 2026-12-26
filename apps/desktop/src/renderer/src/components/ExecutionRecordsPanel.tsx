import { useEffect, useState } from 'react'
import {
  EXECUTION_RETENTION_DAYS,
  EXECUTION_STORAGE_PRESETS_MB,
  MAX_EXECUTION_STORAGE_BYTES,
  MIN_EXECUTION_STORAGE_BYTES,
  type ExecutionRecordSettings,
  type ExecutionRecordStats,
  type ExecutionRetentionDays,
} from '@nioma/protocol'
import { Button, Input, Select, Switch, confirm, notify } from '../ui'
import { formatFileSize } from '../lib/attachments'
import { formatIpcError } from '../lib/ipc-error'
import { notifySettingsSaved } from '../lib/settings-feedback'

const RETENTION_OPTIONS = [
  ...EXECUTION_RETENTION_DAYS.map((days) => ({
    value: days === null ? 'forever' : String(days),
    label: days === null ? '永久保留' : `${days} 天`,
  })),
]

const STORAGE_OPTIONS = [
  ...EXECUTION_STORAGE_PRESETS_MB.map((mb) => ({
    value: String(mb),
    label: mb >= 1024 ? `${mb / 1024} GB` : `${mb} MB`,
  })),
  { value: 'custom', label: '自定义…' },
]

function formatTime(value: number | null | undefined): string {
  if (!value) return '—'
  try {
    return new Date(value).toLocaleString('zh-CN', { hour12: false })
  } catch {
    return String(value)
  }
}

function mbOf(bytes: number): number {
  return Math.round(bytes / (1024 * 1024))
}

/**
 * 设置 → 执行详情。
 *
 * 默认只记录最小化的事件元数据与安全摘要；详细正文开关默认关闭，开启前必须
 * 经过隐私说明确认。关闭详细开关时可选择是否同步清理已有正文；所有破坏性操作
 * 都走公共 confirm 组件。
 */
export function ExecutionRecordsPanel(): React.JSX.Element {
  const [settings, setSettings] = useState<ExecutionRecordSettings | null>(null)
  const [stats, setStats] = useState<ExecutionRecordStats | null>(null)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [customStorageOpen, setCustomStorageOpen] = useState(false)
  const [customStorageMb, setCustomStorageMb] = useState('500')

  async function refresh(): Promise<void> {
    const api = window.nioma.agent
    if (
      typeof api.getExecutionRecordSettings !== 'function' ||
      typeof api.getExecutionRecordStats !== 'function'
    ) {
      setError('执行详情接口不可用')
      setLoading(false)
      return
    }
    try {
      const [nextSettings, nextStats] = await Promise.all([
        api.getExecutionRecordSettings(),
        api.getExecutionRecordStats(),
      ])
      setSettings(nextSettings)
      setStats(nextStats)
      setCustomStorageMb(String(Math.max(1, mbOf(nextSettings.maxStorageBytes))))
      setCustomStorageOpen(
        !(EXECUTION_STORAGE_PRESETS_MB as readonly number[]).includes(
          mbOf(nextSettings.maxStorageBytes),
        ),
      )
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause, '读取执行详情设置失败'))
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  async function save(
    patch: Partial<ExecutionRecordSettings>,
    label: string,
    purgeBodies = false,
  ): Promise<void> {
    const api = window.nioma.agent
    if (typeof api.setExecutionRecordSettings !== 'function') return
    const previous = settings
    if (settings) setSettings({ ...settings, ...patch })
    setError('')
    try {
      const next = await api.setExecutionRecordSettings({
        settings: patch,
        ...(purgeBodies ? { purgeBodies: true } : {}),
      })
      setSettings(next)
      notifySettingsSaved(label)
      await refresh()
    } catch (cause) {
      if (previous) setSettings(previous)
      setError(formatIpcError(cause, '保存执行详情设置失败'))
    }
  }

  async function toggleDetail(
    key: 'saveRequestBodies' | 'saveResponseBodies' | 'saveToolDetails',
    label: string,
    next: boolean,
  ): Promise<void> {
    if (!settings) return
    if (next) {
      const ok = await confirm({
        title: `开启「${label}」`,
        tone: 'warn',
        okText: '已了解并开启',
        cancelText: '取消',
        content: (
          <div className="exec-settings-disclosure">
            <p>开启后，Nioma 会在本机保存更详细的执行内容，可能包含：</p>
            <ul>
              <li>项目源码、文件路径与文件内容</li>
              <li>对话历史、系统提示词、技能与工具定义</li>
              <li>命令输出、工具返回结果与个人信息片段</li>
            </ul>
            <p>
              认证凭据（API Key、Authorization、Cookie、访问令牌等）、图片与二进制内容仍会被强制移除；
              详细正文使用系统安全存储保护的本地加密保存，不会上传或同步。
            </p>
          </div>
        ),
      })
      if (!ok) return
      await save({ [key]: true }, `已开启：${label}`)
      return
    }
    const hasBodies = (stats?.bodyBlobCount ?? 0) > 0
    if (hasBodies) {
      // 两选一：是否同时清理已保存正文；不清理则只停止后续采集。
      const purge = await confirm({
        title: `关闭「${label}」`,
        tone: 'warn',
        okText: '同时清理已有正文',
        cancelText: '保留已有正文',
        content:
          '关闭后立即停止采集该项内容。是否同时清理此前已经保存的详细正文？清理后只保留统计信息与事件摘要。',
      })
      await save({ [key]: false }, `已关闭：${label}`, purge)
      return
    }
    await save({ [key]: false }, `已关闭：${label}`)
  }

  async function runCleanup(): Promise<void> {
    if (busy) return
    const ok = await confirm({
      title: '清理过期记录',
      content: '将按当前保留时间删除已过期的执行详情记录，并检查是否超过最大存储空间。',
      okText: '开始清理',
      tone: 'warn',
    })
    if (!ok) return
    setBusy(true)
    try {
      const result = await window.nioma.agent.cleanupExecutionRecords?.()
      notify.success({
        title: '清理完成',
        description: result
          ? `过期清理 ${result.expired} 条，容量淘汰 ${result.evicted} 条，释放 ${formatFileSize(result.freedBytes)}`
          : undefined,
      })
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause, '清理执行详情失败'))
    } finally {
      setBusy(false)
    }
  }

  async function clearBodies(): Promise<void> {
    if (busy) return
    const ok = await confirm({
      title: '清除全部已保存的详细正文？',
      content: '会删除模型请求/响应正文、工具详细输入输出与大段详情，只保留事件摘要、耗时、Token 与费用统计。此操作不可恢复。',
      okText: '清除正文',
      cancelText: '取消',
      tone: 'danger',
    })
    if (!ok) return
    setBusy(true)
    try {
      const result = await window.nioma.agent.clearExecutionRecordBodies?.()
      notify.success({
        title: '详细正文已清除',
        description: result ? `释放 ${formatFileSize(result.freedBytes)}，统计信息已保留` : undefined,
      })
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause, '清除详细正文失败'))
    } finally {
      setBusy(false)
    }
  }

  async function clearAll(): Promise<void> {
    if (busy) return
    const ok = await confirm({
      title: '清空全部执行详情？',
      content:
        '会删除全部轮次的执行时间线、详细正文与统计，设置本身会保留。此操作不可恢复；正在运行的任务不会被中断，但当前轮次不再继续保存记录。',
      okText: '清空全部记录',
      cancelText: '取消',
      tone: 'danger',
    })
    if (!ok) return
    setBusy(true)
    try {
      const result = await window.nioma.agent.clearAllExecutionRecords?.()
      notify.success({ title: '执行详情已清空', description: result ? `已删除 ${result.removed} 条记录` : undefined })
      await refresh()
    } catch (cause) {
      setError(formatIpcError(cause, '清空执行详情失败'))
    } finally {
      setBusy(false)
    }
  }

  if (loading) {
    return (
      <section className="settings-block">
        <p role="status">正在读取执行详情设置…</p>
      </section>
    )
  }

  const protection = stats?.protection
  const detailDisabled = settings ? !settings.recordTimeline : true

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>执行详情</h2>
          <p className="muted">
            记录每轮对话的执行步骤、工具摘要、Token、耗时与费用，可在助手消息底部「执行详情」中查看。
            默认只保存最小化元数据；详细正文默认不记录，开启后也只保存在本机并加密，不会上传、同步或通过远程接口暴露。
          </p>
        </div>
        <div className="settings-actions">
          <Button variant="ghost" onClick={() => void refresh()} disabled={busy}>
            刷新
          </Button>
        </div>
      </header>

      {error ? <div className="alert error">{error}</div> : null}
      {protection && !protection.available ? (
        <div className="alert error" role="alert">
          <strong>系统安全存储不可用</strong>
          <div>
            {protection.reason ??
              '当前系统安全存储不可用，详细正文不会被保存（不会退回明文存储）；仅保留脱敏的执行摘要与统计。'}
          </div>
        </div>
      ) : null}
      {stats?.readOnly ? (
        <div className="alert error" role="alert">
          执行详情数据版本高于当前应用支持的版本，当前处于只读降级状态；不会覆盖或破坏已有数据。
        </div>
      ) : null}
      {stats?.lastError ? (
        <div className="alert error" role="alert">
          最近一次执行详情存储异常：{stats.lastError}
        </div>
      ) : null}

      {settings ? (
        <>
          <div className="settings-subsection">
            <h3>采集与隐私</h3>
            <div className="setting-rows">
              <div className="setting-row">
                <div className="setting-row-text">
                  <div className="setting-row-title">记录执行时间线</div>
                  <div className="setting-row-hint">
                    总开关。关闭后立即停止新的采集与写入，历史记录仍按保留时间正常清理。
                  </div>
                </div>
                <div className="setting-row-actions">
                  <Switch
                    aria-label="记录执行时间线"
                    checked={settings.recordTimeline}
                    onChange={(checked) =>
                      void save({ recordTimeline: checked }, checked ? '已开启执行详情' : '已关闭执行详情')
                    }
                  >
                    {settings.recordTimeline ? '开启' : '关闭'}
                  </Switch>
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-row-text">
                  <div className="setting-row-title">保存模型请求正文</div>
                  <div className="setting-row-hint">
                    系统提示词、历史消息、工具定义与工具返回等完整请求内容。默认关闭；可能包含项目源码与对话历史。
                  </div>
                </div>
                <div className="setting-row-actions">
                  <Switch
                    aria-label="保存模型请求正文"
                    checked={settings.saveRequestBodies}
                    disabled={detailDisabled}
                    onChange={(checked) => void toggleDetail('saveRequestBodies', '保存模型请求正文', checked)}
                  >
                    {settings.saveRequestBodies ? '开启' : '关闭'}
                  </Switch>
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-row-text">
                  <div className="setting-row-title">保存模型响应正文</div>
                  <div className="setting-row-hint">
                    模型回复文本与思考内容。默认关闭；关闭时仍记录耗时、Token 与工具调用名称等安全摘要。
                  </div>
                </div>
                <div className="setting-row-actions">
                  <Switch
                    aria-label="保存模型响应正文"
                    checked={settings.saveResponseBodies}
                    disabled={detailDisabled}
                    onChange={(checked) => void toggleDetail('saveResponseBodies', '保存模型响应正文', checked)}
                  >
                    {settings.saveResponseBodies ? '开启' : '关闭'}
                  </Switch>
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-row-text">
                  <div className="setting-row-title">保存工具详细输入输出</div>
                  <div className="setting-row-hint">
                    工具参数、执行结果、文件 diff 与交互完整内容。默认关闭；关闭时只保留工具名称、安全摘要、耗时与状态。
                  </div>
                </div>
                <div className="setting-row-actions">
                  <Switch
                    aria-label="保存工具详细输入输出"
                    checked={settings.saveToolDetails}
                    disabled={detailDisabled}
                    onChange={(checked) => void toggleDetail('saveToolDetails', '保存工具详细输入输出', checked)}
                  >
                    {settings.saveToolDetails ? '开启' : '关闭'}
                  </Switch>
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-row-text">
                  <div className="setting-row-title">自动隐藏敏感信息</div>
                  <div className="setting-row-hint">
                    对常见密钥格式、连接字符串、环境变量与敏感字段脱敏。认证凭据、Cookie、访问令牌与媒体二进制始终强制移除。
                  </div>
                </div>
                <div className="setting-row-actions">
                  <Switch
                    aria-label="自动隐藏敏感信息"
                    checked={settings.redactSensitive}
                    onChange={(checked) =>
                      void save({ redactSensitive: checked }, checked ? '已开启敏感信息隐藏' : '已关闭扩展敏感信息隐藏')
                    }
                  >
                    {settings.redactSensitive ? '开启' : '关闭'}
                  </Switch>
                </div>
              </div>
            </div>
            {detailDisabled ? (
              <p className="muted">执行时间线总开关关闭时，详细内容开关不会生效。</p>
            ) : null}
          </div>

          <div className="settings-subsection">
            <h3>保留与存储</h3>
            <div className="setting-rows">
              <div className="setting-row">
                <div className="setting-row-text">
                  <div className="setting-row-title">保留时间</div>
                  <div className="setting-row-hint">超过保留时间的已完成记录会在自动清理或手动清理时删除。</div>
                </div>
                <div className="setting-row-actions">
                  <Select
                    aria-label="保留时间"
                    value={settings.retentionDays === null ? 'forever' : String(settings.retentionDays)}
                    options={RETENTION_OPTIONS}
                    onChange={(value) => {
                      const next: ExecutionRetentionDays = value === 'forever' ? null : (Number(value) as ExecutionRetentionDays)
                      void save({ retentionDays: next }, next === null ? '永久保留执行详情' : `保留 ${next} 天`)
                    }}
                  />
                </div>
              </div>

              <div className="setting-row">
                <div className="setting-row-text">
                  <div className="setting-row-title">最大存储空间</div>
                  <div className="setting-row-hint">
                    超过上限时优先清理最旧的已完成记录；不会清理正在执行的任务。单条记录正文超过上限时会明确标注未保存原因。
                  </div>
                </div>
                <div className="setting-row-actions">
                  <Select
                    aria-label="最大存储空间"
                    value={
                      customStorageOpen
                        ? 'custom'
                        : String(mbOf(settings.maxStorageBytes))
                    }
                    options={STORAGE_OPTIONS}
                    onChange={(value) => {
                      if (value === 'custom') {
                        setCustomStorageOpen(true)
                        setCustomStorageMb(String(Math.max(1, mbOf(settings.maxStorageBytes))))
                        return
                      }
                      setCustomStorageOpen(false)
                      const bytes = Number(value) * 1024 * 1024
                      void save({ maxStorageBytes: bytes }, `最大存储空间 ${value} MB`)
                    }}
                  />
                </div>
              </div>
              {customStorageOpen ? (
                <div className="setting-row">
                  <div className="setting-row-text">
                    <div className="setting-row-title">自定义存储上限（MB）</div>
                    <div className="setting-row-hint">
                      范围 {MIN_EXECUTION_STORAGE_BYTES / (1024 * 1024)} MB –{' '}
                      {MAX_EXECUTION_STORAGE_BYTES / (1024 * 1024)} MB
                    </div>
                  </div>
                  <div className="setting-row-actions">
                    <Input
                      size="sm"
                      type="text"
                      inputMode="numeric"
                      aria-label="自定义存储上限（MB）"
                      value={customStorageMb}
                      onChange={setCustomStorageMb}
                    />
                    <Button
                      onClick={() => {
                        const mb = Number(customStorageMb)
                        if (!Number.isFinite(mb) || mb <= 0) {
                          setError('请输入有效的存储上限（MB）')
                          return
                        }
                        const bytes = Math.min(
                          MAX_EXECUTION_STORAGE_BYTES,
                          Math.max(MIN_EXECUTION_STORAGE_BYTES, Math.round(mb * 1024 * 1024)),
                        )
                        setCustomStorageOpen(false)
                        void save({ maxStorageBytes: bytes }, `最大存储空间 ${mbOf(bytes)} MB`)
                      }}
                    >
                      应用
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          </div>

          <div className="settings-subsection">
            <h3>存储状态</h3>
            {stats ? (
              <>
                <div className="exec-settings-stats">
                  <div className="exec-summary-card">
                    <span className="exec-summary-card-label">当前占用</span>
                    <strong className="exec-summary-card-value">
                      {formatFileSize(stats.bytesUsed)} / {formatFileSize(stats.maxStorageBytes)}
                    </strong>
                  </div>
                  <div className="exec-summary-card">
                    <span className="exec-summary-card-label">记录数量</span>
                    <strong className="exec-summary-card-value">{stats.recordCount}</strong>
                  </div>
                  <div className="exec-summary-card">
                    <span className="exec-summary-card-label">最早记录时间</span>
                    <strong className="exec-summary-card-value">{formatTime(stats.oldestAt)}</strong>
                  </div>
                  <div className="exec-summary-card">
                    <span className="exec-summary-card-label">正文加密</span>
                    <strong className="exec-summary-card-value">
                      {stats.protection.available
                        ? `已保护（${stats.protection.backend}）`
                        : '不可用（不保存正文）'}
                    </strong>
                  </div>
                </div>
                <p className="muted">
                  所有数据保存在本机 Nioma 数据目录，开发与正式环境隔离；仅记录脱敏摘要与受保护的本地正文，不进入普通会话日志，不上传或同步。
                  {stats.lastCleanupAt ? ` 最近清理：${formatTime(stats.lastCleanupAt)}。` : ''}
                </p>
              </>
            ) : (
              <p className="muted">正在读取存储状态…</p>
            )}
            <div className="settings-actions exec-settings-actions">
              <Button variant="ghost" onClick={() => void runCleanup()} disabled={busy}>
                清理过期记录
              </Button>
              <Button variant="ghost" onClick={() => void clearBodies()} disabled={busy}>
                清除已保存正文
              </Button>
              <Button variant="danger" onClick={() => void clearAll()} disabled={busy}>
                清空全部记录
              </Button>
            </div>
          </div>
        </>
      ) : null}
    </section>
  )
}
