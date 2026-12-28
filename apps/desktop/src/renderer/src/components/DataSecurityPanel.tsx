import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  DataSecurityCleanupPreflight,
  DataSecurityCleanupResult,
  DataSecurityDiagnostics,
  DataSecurityInspection,
  DataSecurityMigrationPreflight,
  DataSecurityMigrationProgressEvent,
  DataSecurityMigrationSummary,
  DataSecurityRollbackPreview,
  DataSecurityStatus,
  DataSecurityTaskSnapshot,
} from '@nioma/protocol'
import { formatIpcError } from '../lib/ipc-error'
import { formatFileSize } from '../lib/attachments'
import {
  Button,
  Checkbox,
  Input,
  Progress,
  confirm,
  notify,
} from '../ui'

const MODE_LABEL: Record<string, string> = {
  plaintext: '默认明文存储',
  encrypted: '加密存储（encrypted-experiment）',
  blocked: '启动门禁阻断',
}

const HEALTH_LABEL: Record<string, string> = {
  healthy: '健康',
  'recovery-required': '需要恢复/处理',
  blocked: '已阻断写入',
  error: '异常',
}

const KEYRING_LABEL: Record<string, string> = {
  available: '可用',
  unavailable: '不可用',
  uninitialized: '尚未初始化',
  locked: '已锁定',
  'user-denied': '用户拒绝授权',
  'key-missing': '密钥丢失',
  'insecure-backend': '不安全后端（已拒绝）',
  'identity-mismatch': '安装身份不一致',
  'recovery-needed': '需要恢复',
}

const TASK_STATUS_LABEL: Record<string, string> = {
  queued: '排队中',
  running: '进行中',
  succeeded: '已完成',
  failed: '失败',
  canceled: '已取消',
}

const PHASE_LABEL: Record<string, string> = {
  queued: '等待开始',
  preparing: '准备中',
  scanning: '扫描文件',
  collecting: '读取业务数据',
  staging: '写入恢复暂存区',
  'writing-archive': '写入加密归档',
  'verifying-staging': '校验恢复暂存区',
  'verifying-archive': '校验加密归档',
  'before-commit': '提交前确认',
  published: '已原子发布，正在最终校验',
  'final-verifying': '最终校验',
  completed: '已完成',
  canceling: '正在取消',
  canceled: '已取消',
  failed: '失败',
}

const MIGRATION_STATE_LABEL: Record<string, string> = {
  'not-started': '尚未开始',
  preparing: '准备中',
  copying: '正在写入加密存储',
  verifying: '正在回读验证',
  switching: '正在切换权威',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断（可续跑）',
  'rollback-required': '需要回滚',
  'rolled-back': '已回滚',
  'rollback-partial': '部分回滚（需处理保留项）',
}

const CLEANUP_STATUS_LABEL: Record<string, string> = {
  cleaned: '全部安全清理完成',
  partial: '部分清理完成（保留变化或未识别文件）',
  'nothing-to-clean': '没有需要清理的旧明文',
  blocked: '清理被阻断',
  failed: '清理失败（可安全重试）',
}

const CLEANUP_RETAIN_LABEL: Record<string, string> = {
  unrecognized: '清单外/未识别文件',
  changed: '内容或身份已变化',
  'not-verified': '迁移未验证',
  'ownership-conflict': '归属冲突',
  'type-changed': '类型变化（符号链接等）',
  'not-eligible': '不在清理范围',
  'delete-failed': '删除失败',
  'scope-unsafe': '扫描范围无法安全解析',
}

function percentOf(progress: {
  processedFiles?: number
  totalFiles?: number
  processedBytes?: number
  totalBytes?: number
}): number | undefined {
  if (progress.totalBytes && progress.totalBytes > 0 && progress.processedBytes !== undefined) {
    return Math.min(100, (progress.processedBytes / progress.totalBytes) * 100)
  }
  if (progress.totalFiles && progress.totalFiles > 0 && progress.processedFiles !== undefined) {
    return Math.min(100, (progress.processedFiles / progress.totalFiles) * 100)
  }
  return undefined
}

function taskDescription(task: DataSecurityTaskSnapshot): string | undefined {
  const p = task.progress
  const parts: string[] = []
  if (p.processedFiles !== undefined && p.totalFiles !== undefined) {
    parts.push(`${p.processedFiles}/${p.totalFiles} 个文件`)
  } else if (p.processedFiles !== undefined) {
    parts.push(`${p.processedFiles} 个文件`)
  }
  if (p.processedBytes !== undefined && p.totalBytes !== undefined) {
    parts.push(`${formatFileSize(p.processedBytes)} / ${formatFileSize(p.totalBytes)}`)
  } else if (p.processedBytes !== undefined) {
    parts.push(formatFileSize(p.processedBytes))
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

function migrationDescription(
  summary: DataSecurityMigrationSummary & {
    phase?: string
    totalFiles?: number
    processedFiles?: number
    processedBytes?: number
    totalBytes?: number
  },
): string | undefined {
  const parts: string[] = []
  if (summary.processedFiles !== undefined && (summary.sourceFiles ?? summary.totalFiles) !== undefined) {
    parts.push(`${summary.processedFiles}/${summary.sourceFiles ?? summary.totalFiles} 个文件`)
  } else if (summary.processedFiles !== undefined) {
    parts.push(`${summary.processedFiles} 个文件`)
  }
  if (summary.processedBytes !== undefined && summary.totalBytes !== undefined) {
    parts.push(`${formatFileSize(summary.processedBytes)} / ${formatFileSize(summary.totalBytes)}`)
  } else if (summary.processedBytes !== undefined) {
    parts.push(formatFileSize(summary.processedBytes))
  }
  return parts.length > 0 ? parts.join(' · ') : undefined
}

export function DataSecurityPanel(): React.JSX.Element {
  const [status, setStatus] = useState<DataSecurityStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [tasks, setTasks] = useState<DataSecurityTaskSnapshot[]>([])
  const [migration, setMigration] = useState<
    | (DataSecurityMigrationSummary & {
        phase?: string
        totalFiles?: number
        processedFiles?: number
        processedBytes?: number
        totalBytes?: number
      })
    | null
  >(null)
  const [preflight, setPreflight] = useState<DataSecurityMigrationPreflight | null>(null)
  const [diagnostics, setDiagnostics] = useState<DataSecurityDiagnostics | null>(null)
  const [restoreInspection, setRestoreInspection] = useState<DataSecurityInspection | null>(null)
  const [restoreSuccess, setRestoreSuccess] = useState(false)

  // 敏感口令只保存在组件内存中，不写入持久化、日志或诊断；提交后立即清空。
  const [backupPassphrase, setBackupPassphrase] = useState('')
  const [backupConfirm, setBackupConfirm] = useState('')
  const [backupFile, setBackupFile] = useState('')
  const [restoreFile, setRestoreFile] = useState('')
  const [restorePassphrase, setRestorePassphrase] = useState('')
  const [migrationPassphrase, setMigrationPassphrase] = useState('')
  const [migrationPassphraseConfirm, setMigrationPassphraseConfirm] = useState('')
  const [migrationBackupFile, setMigrationBackupFile] = useState('')
  const [migrationAck, setMigrationAck] = useState(false)

  const [busy, setBusy] = useState<string | null>(null)
  const [cleanupPreflight, setCleanupPreflight] = useState<DataSecurityCleanupPreflight | null>(null)
  const [cleanupResult, setCleanupResult] = useState<DataSecurityCleanupResult | null>(null)
  const [rollbackPreview, setRollbackPreview] = useState<DataSecurityRollbackPreview | null>(null)
  const [initialLoaded, setInitialLoaded] = useState(false)
  const busyRef = useRef(false)
  const migrationRef = useRef<HTMLElement | null>(null)
  const migrationButtonRef = useRef<HTMLButtonElement | null>(null)

  const refresh = useCallback(async () => {
    try {
      const next = await window.nioma.dataSecurity.status()
      setStatus(next)
      setError('')
    } catch (cause) {
      setError(formatIpcError(cause, '读取数据安全状态失败'))
    } finally {
      setLoading(false)
    }
  }, [])

  const refreshTasks = useCallback(async () => {
    try {
      setTasks(await window.nioma.dataSecurity.backupList())
    } catch {
      /* 任务列表读取失败不掩盖状态 */
    }
  }, [])

  useEffect(() => {
    let active = true
    void (async () => {
      await Promise.all([refresh(), refreshTasks()])
      try {
        const latest = await window.nioma.dataSecurity.migrationStatus()
        if (active) setMigration(latest as typeof migration)
      } catch {
        /* ignore */
      }
      if (active) setInitialLoaded(true)
    })()
    const off = window.nioma.dataSecurity.onEvent((event: DataSecurityMigrationProgressEvent) => {
      if (!active) return
      if (event.type === 'task-event' && event.task) {
        const task = event.task
        setTasks((list) => {
          const rest = list.filter((item) => item.taskId !== task.taskId)
          return [task, ...rest]
        })
        if (task.status === 'succeeded' || task.status === 'failed' || task.status === 'canceled') {
          if (task.kind === 'restore' && task.status === 'succeeded') setRestoreSuccess(true)
          void refresh()
        }
      } else if (event.type === 'migration-progress' && event.migration) {
        setMigration(event.migration as typeof migration)
        const state = event.migration.state
        if (['completed', 'failed', 'interrupted', 'rolled-back'].includes(state)) void refresh()
      }
    })
    return () => {
      active = false
      off?.()
    }
  }, [refresh, refreshTasks])

  // 离开页面时释放不再需要的敏感口令状态。
  useEffect(
    () => () => {
      setBackupPassphrase('')
      setBackupConfirm('')
      setRestorePassphrase('')
      setMigrationPassphrase('')
      setMigrationPassphraseConfirm('')
    },
    [],
  )

  async function runAction(key: string, action: () => Promise<void>): Promise<void> {
    if (busyRef.current) return
    busyRef.current = true
    setBusy(key)
    setError('')
    try {
      await action()
    } catch (cause) {
      const message = formatIpcError(cause)
      setError(message)
      notify.error({ title: '操作失败', description: message })
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }

  async function pickBackupSave(): Promise<string | null> {
    const picked = await window.nioma.dataSecurity.pickBackupSave()
    if (picked) setBackupFile(picked)
    return picked
  }

  async function startBackup(): Promise<void> {
    await runAction('backup', async () => {
      if (backupPassphrase.length < 8) throw new Error('备份口令至少 8 个字符')
      if (backupPassphrase !== backupConfirm) throw new Error('两次输入的备份口令不一致')
      let target = backupFile
      if (!target) {
        target = (await pickBackupSave()) ?? ''
        if (!target) return
      }
      const task = await window.nioma.dataSecurity.backupStart({
        passphrase: backupPassphrase,
        archiveFile: target,
      })
      // 口令已交给后台任务，主进程内存立即释放渲染层输入。
      setBackupPassphrase('')
      setBackupConfirm('')
      setTasks((list) => [task, ...list.filter((item) => item.taskId !== task.taskId)])
      notify.info({ title: '已开始创建加密备份', description: '可离开设置页，任务会在后台继续。' })
    })
  }

  async function cancelTask(taskId: string): Promise<void> {
    await runAction(`cancel:${taskId}`, async () => {
      const outcome = await window.nioma.dataSecurity.backupCancel(taskId)
      notify.info({ title: '已请求取消', description: `任务状态：${outcome}` })
    })
  }

  async function inspectRestore(): Promise<void> {
    await runAction('inspect-restore', async () => {
      if (!restoreFile) throw new Error('请先选择加密备份文件')
      if (restorePassphrase.length < 8) throw new Error('请输入恢复口令（至少 8 个字符）')
      const inspection = await window.nioma.dataSecurity.inspectRestore({
        passphrase: restorePassphrase,
        archiveFile: restoreFile,
      })
      setRestoreInspection(inspection)
    })
  }

  async function startRestore(): Promise<void> {
    await runAction('restore', async () => {
      if (!restoreFile || !restoreInspection) throw new Error('请先读取备份信息')
      const task = await window.nioma.dataSecurity.restoreStart({
        passphrase: restorePassphrase,
        archiveFile: restoreFile,
      })
      setRestorePassphrase('')
      setTasks((list) => [task, ...list.filter((item) => item.taskId !== task.taskId)])
      notify.info({ title: '已开始恢复', description: '恢复完成后需要重新授权工作区与凭据。' })
    })
  }

  async function runPreflight(): Promise<void> {
    await runAction('preflight', async () => {
      setPreflight(await window.nioma.dataSecurity.migrationPreflight())
    })
  }

  async function startMigration(resume: boolean): Promise<void> {
    await runAction('migration', async () => {
      if (migrationPassphrase.length < 8) throw new Error('恢复材料口令至少 8 个字符')
      if (migrationPassphrase !== migrationPassphraseConfirm) {
        throw new Error('两次输入的恢复材料口令不一致')
      }
      if (!migrationAck) throw new Error('请先确认已了解迁移影响与旧数据保留策略')
      let target = migrationBackupFile
      if (!target) {
        target = (await window.nioma.dataSecurity.pickMigrationBackupSave()) ?? ''
        if (!target) return
        setMigrationBackupFile(target)
      }
      const started = resume
        ? await window.nioma.dataSecurity.migrationResume({
            passphrase: migrationPassphrase,
            backupFile: target,
          })
        : await window.nioma.dataSecurity.migrationStart({
            passphrase: migrationPassphrase,
            backupFile: target,
          })
      setMigrationPassphrase('')
      setMigrationPassphraseConfirm('')
      if (started) setMigration(started as typeof migration)
      notify.info({ title: resume ? '已恢复迁移' : '已开始加密迁移', description: '可关闭设置页，任务会在主进程继续。' })
    })
  }

  async function cancelMigration(): Promise<void> {
    await runAction('cancel-migration', async () => {
      const accepted = await window.nioma.dataSecurity.migrationCancel()
      notify.info({ title: accepted ? '已请求取消迁移' : '当前没有进行中的迁移' })
    })
  }

  async function rollbackMigration(): Promise<void> {
    // 回滚前展示真实预检：本次迁移创建的数据、将保留的原始数据、归属冲突。
    let previewRaw: DataSecurityRollbackPreview | null = null
    await runAction('rollback-preview', async () => {
      previewRaw = await window.nioma.dataSecurity.migrationRollbackPreview()
      setRollbackPreview(previewRaw as DataSecurityRollbackPreview)
    })
    const preview = previewRaw as DataSecurityRollbackPreview | null
    if (!preview) return
    if (!preview.allowed) {
      notify.error({
        title: '当前不允许执行安全回滚',
        description: preview.reasons.join('；') || '存在归属冲突或缺少归属清单',
      })
      return
    }
    const ok = await confirm({
      title: '回滚未完成的迁移？',
      tone: 'danger',
      okText: '确认安全回滚',
      content: (
        <div data-testid="ds-rollback-preview">
          <p>仅删除本次迁移事务创建、且归属清单校验通过的加密目标文件；原始明文数据保持不变。</p>
          <ul>
            <li>本次迁移创建的目标文件：{preview.createdFiles} 个（{formatFileSize(preview.createdBytes)}）</li>
            <li>将保留的原始明文源文件：{preview.preservedSourceFiles} 个</li>
            <li>归属冲突（变化/未识别/符号链接等）：{preview.conflicts} 项</li>
            <li>归属清单：{preview.ownershipManifestOk ? '可用' : preview.ownershipManifestMessage}</li>
          </ul>
          {preview.conflicts > 0 ? (
            <p>存在归属冲突时回滚只会部分完成，冲突内容会被保留并报告，可稍后重试。</p>
          ) : null}
        </div>
      ),
    })
    if (!ok) return
    await runAction('rollback', async () => {
      const summary = await window.nioma.dataSecurity.migrationRollback()
      setMigration(summary as typeof migration)
      const rb = summary.rollback
      if (rb && !rb.complete) {
        notify.warn({
          title: '回滚部分完成',
          description: `已清理 ${rb.removedFiles} 个文件，保留 ${rb.retained} 项归属冲突/变化内容；可安全重试。`,
        })
      } else {
        notify.success({ title: '已回滚未完成的迁移', description: '源明文数据保持不变。' })
      }
      await refresh()
    })
  }

  async function cleanupLegacy(): Promise<void> {
    // 清理前真实预检：展示数量、可释放空间、变化/未识别文件、恢复材料与存储健康。
    let preflightRaw: DataSecurityCleanupPreflight | null = null
    await runAction('cleanup-preflight', async () => {
      preflightRaw = await window.nioma.dataSecurity.cleanupLegacyPreflight()
      setCleanupPreflight(preflightRaw as DataSecurityCleanupPreflight)
    })
    const preflight = preflightRaw as DataSecurityCleanupPreflight | null
    if (!preflight) return
    const pf: DataSecurityCleanupPreflight = preflight
    if (pf.status === 'blocked') {
      notify.error({
        title: '清理已被阻断',
        description: pf.blockedReasons.join('；') || '当前状态不允许清理旧明文数据',
      })
      return
    }
    if (pf.status === 'nothing-to-clean') {
      notify.info({ title: '没有需要清理的旧明文文件', description: '已迁移且可清理的旧明文文件不存在。' })
      return
    }
    const ok = await confirm({
      title: '清理旧明文数据？',
      tone: 'danger',
      okText: '确认清理可安全清理的文件',
      content: (
        <div data-testid="ds-cleanup-preflight">
          <p>迁移已完成，加密存储是唯一权威。只清理归属清单内、迁移已验证且内容未变化的旧文件。</p>
          <ul>
            <li>已迁移文件：{pf.migratedFiles} 个（已验证 {pf.verifiedFiles} 个）</li>
            <li>可安全清理文件：{pf.safeToCleanFiles} 个（可释放 {formatFileSize(pf.reclaimableBytes)}）</li>
            <li>需要保留的文件：{pf.retainFiles} 个（变化 {pf.changedFiles}、未验证 {pf.notVerifiedFiles}、未识别 {pf.unrecognizedFiles}）</li>
            <li>当前恢复材料：{pf.recoveryMaterial.message}</li>
            <li>加密存储健康：{pf.storageHealth.ok ? '可读' : pf.storageHealth.message}</li>
          </ul>
          {pf.retainFiles > 0 ? (
            <p>保留的文件不会被删除，并会在清理结果中报告。</p>
          ) : null}
        </div>
      ),
    })
    if (!ok) return
    await runAction('cleanup', async () => {
      // 用户确认后重新校验状态（避免预检结果过期）：主进程执行前会再次验证恢复材料与加密权威。
      const latest = await window.nioma.dataSecurity.cleanupLegacyPreflight()
      setCleanupPreflight(latest)
      const result = await window.nioma.dataSecurity.cleanupLegacy(true)
      setCleanupResult(result)
      const label = CLEANUP_STATUS_LABEL[result.status] ?? result.status
      if (result.status === 'cleaned' || result.status === 'nothing-to-clean') {
        notify.success({ title: label, description: result.message })
      } else {
        notify.warn({
          title: label,
          description: `${result.message}${result.retryable ? '（可安全重试）' : ''}`,
        })
      }
      await refresh()
    })
  }

  async function refreshDiagnostics(): Promise<void> {
    await runAction('diagnostics', async () => {
      setDiagnostics(await window.nioma.dataSecurity.diagnostics())
    })
  }

  async function copyDiagnostics(): Promise<void> {
    await runAction('copy-diagnostics', async () => {
      const next = diagnostics ?? (await window.nioma.dataSecurity.diagnostics())
      setDiagnostics(next)
      if (!navigator.clipboard) throw new Error('当前环境不支持剪贴板')
      await navigator.clipboard.writeText(next.text)
      notify.success({ title: '已复制脱敏诊断信息', description: '内容不含口令、密钥、凭据与业务正文。' })
    })
  }

  const backupTask = useMemo(
    () => tasks.find((task) => task.kind === 'export' && (task.status === 'running' || task.status === 'queued')) ?? tasks.find((task) => task.kind === 'export'),
    [tasks],
  )
  const restoreTask = useMemo(
    () => tasks.find((task) => task.kind === 'restore' && (task.status === 'running' || task.status === 'queued')) ?? tasks.find((task) => task.kind === 'restore'),
    [tasks],
  )
  const migrationRunning =
    migration?.state === 'preparing' ||
    migration?.state === 'copying' ||
    migration?.state === 'verifying' ||
    migration?.state === 'switching' ||
    busy === 'migration'

  const issues = useMemo(() => {
    const out: string[] = []
    if (!status) return out
    if (status.requiresRecovery && status.recoveryReason) out.push(`需要恢复：${status.recoveryReason}`)
    if (status.restartRequired) out.push('存储权威已变更：请重启应用以加载新存储')
    if (status.keyring.userAction) out.push(`系统安全存储：${status.keyring.userAction}`)
    if (status.lastMigration?.failure) {
      out.push(`最近迁移失败：${status.lastMigration.failure.message}`)
    }
    if (!status.isolatedTestMode) out.push('正式加密操作尚未通过生产准入，当前仅可查看状态与诊断')
    if (restoreSuccess) out.push('恢复已完成：工作区需重新绑定/重新授权，API Key 等凭据需重新填写')
    for (const task of tasks) {
      if (task.status === 'failed' && task.error) out.push(`后台任务失败：${task.error.message}`)
    }
    return out
  }, [status, restoreSuccess, tasks])

  if (loading && !status) {
    return (
      <section className="settings-block data-security">
        <Progress label="正在读取数据安全状态" busy />
      </section>
    )
  }
  if (!status) {
    return (
      <section className="settings-block data-security">
        <div className="alert error" role="alert">
          {error || '无法读取数据安全状态'}
        </div>
        <Button onClick={() => void refresh()}>重试</Button>
      </section>
    )
  }

  const cap = (id: keyof DataSecurityStatus['capabilities']) => status.capabilities[id]

  return (
    <div className="data-security" data-testid="data-security-panel">
      {error ? (
        <div className="alert error" role="alert">
          {error}
        </div>
      ) : null}
      {status.restartRequired ? (
        <div className="alert warn" role="alert" data-testid="ds-restart-required">
          <strong>需要重启应用</strong>
          <div>
            迁移或恢复已改变存储权威。请重启 Nioma 以加载新的存储，再继续对话、查看附件或执行备份/迁移。
          </div>
        </div>
      ) : null}
      {!status.isolatedTestMode ? (
        <div className="alert warn" role="status" data-testid="production-gate">
          <strong>正式模式：加密/迁移/备份恢复操作已禁用</strong>
          <ul>
            {status.productionReasons.map((reason) => (
              <li key={reason}>{reason}</li>
            ))}
          </ul>
        </div>
      ) : (
        <div className="alert warn" role="status" data-testid="isolated-mode">
          隔离实验模式（isolated-test + 独立临时 HOME + MockKeyring）：可完整执行加密备份、恢复与历史迁移演练；
          真实系统安全存储（Keychain/DPAPI/Secret Service）仍未验证。
        </div>
      )}

      <section className="settings-block" aria-labelledby="ds-status-heading">
        <header className="settings-block-header">
          <div>
            <h2 id="ds-status-heading">存储状态</h2>
            <p className="muted">当前存储模式、唯一权威来源、健康状态与系统安全存储支持情况。</p>
          </div>
          <div className="settings-actions">
            <Button variant="ghost" onClick={() => void refresh()} disabled={busy !== null || loading}>
              刷新状态
            </Button>
          </div>
        </header>
        <dl className="ds-grid" data-testid="ds-status">
          <div>
            <dt>当前存储模式</dt>
            <dd data-testid="ds-storage-mode">{MODE_LABEL[status.storageMode] ?? status.storageMode}</dd>
          </div>
          <div>
            <dt>加密状态</dt>
            <dd>{status.encryptionActive ? '已启用（加密为唯一权威）' : '未启用（默认明文路径）'}</dd>
          </div>
          <div>
            <dt>权威数据源</dt>
            <dd>{status.authority === 'encrypted-experiment' ? 'encrypted-experiment' : status.authority === 'plaintext-config' ? '明文配置目录' : '尚未初始化'}</dd>
          </div>
          <div>
            <dt>存储健康</dt>
            <dd data-testid="ds-health">{HEALTH_LABEL[status.health] ?? status.health}</dd>
          </div>
          <div>
            <dt>系统安全存储</dt>
            <dd data-testid="ds-keyring">
              {KEYRING_LABEL[status.keyring.state] ?? status.keyring.state}（{status.keyring.backendId} / {status.keyring.backend}）
            </dd>
          </div>
          <div>
            <dt>最近备份</dt>
            <dd>
              {status.lastBackup
                ? `${new Date(status.lastBackup.createdAt).toLocaleString()} · ${status.lastBackup.fileCount} 个文件 · ${formatFileSize(status.lastBackup.bytes)} · 已验证`
                : '还没有完成过加密备份'}
            </dd>
          </div>
          <div>
            <dt>最近迁移</dt>
            <dd>
              {status.lastMigration
                ? `${MIGRATION_STATE_LABEL[status.lastMigration.state] ?? status.lastMigration.state}${status.lastMigration.completedAt ? ` · ${new Date(status.lastMigration.completedAt).toLocaleString()}` : ''}`
                : '尚未执行过历史迁移'}
            </dd>
          </div>
          <div>
            <dt>是否需要恢复</dt>
            <dd>{status.requiresRecovery ? `是：${status.recoveryReason ?? '存储状态异常'}` : '否'}</dd>
          </div>
        </dl>
        <p className="muted ds-note">{status.healthMessage}</p>
      </section>

      <section className="settings-block" aria-labelledby="ds-protect-heading">
        <header className="settings-block-header">
          <div>
            <h2 id="ds-protect-heading">数据保护</h2>
            <p className="muted">加密范围、已知保护边界与恢复材料说明。</p>
          </div>
          <div className="settings-actions">
            <Button
              variant="primary"
              disabled={!cap('enableEncryption').allowed}
              title={cap('enableEncryption').reason}
              onClick={() => {
                migrationRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
                migrationButtonRef.current?.focus()
              }}
            >
              开启加密（进入历史迁移）
            </Button>
          </div>
        </header>
        {!cap('enableEncryption').allowed ? (
          <p className="muted ds-disabled-reason" data-testid="enable-encryption-reason">
            {cap('enableEncryption').reason}
          </p>
        ) : null}
        <div className="ds-columns">
          <div>
            <h3>加密范围</h3>
            <ul className="ds-list">
              {status.encryptionScope.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
          <div>
            <h3>已知保护边界</h3>
            <ul className="ds-list">
              {status.protectionBoundaries.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          </div>
        </div>
        <div className={`alert ${status.keyring.available ? 'info' : 'warn'}`} role="status">
          <strong>系统安全存储状态：{KEYRING_LABEL[status.keyring.state] ?? status.keyring.state}</strong>
          <div>{status.keyring.guidance}</div>
          {status.keyring.userAction ? <div>需要处理：{status.keyring.userAction}</div> : null}
        </div>
        <p className="muted ds-note">{status.recoveryMaterialNote}</p>
      </section>

      <section className="settings-block" aria-labelledby="ds-backup-heading">
        <header className="settings-block-header">
          <div>
            <h2 id="ds-backup-heading">数据备份</h2>
            <p className="muted">创建口令加密的可迁移备份；口令不会保存在本地、日志或诊断信息中。</p>
          </div>
        </header>
        {!cap('backup').allowed ? (
          <p className="muted ds-disabled-reason">{cap('backup').reason}</p>
        ) : null}
        <div className="ds-form">
          <label htmlFor="ds-backup-file">备份保存位置</label>
          <div className="ds-row">
            <Input
              id="ds-backup-file"
              value={backupFile}
              readOnly
              placeholder="点击选择保存位置"
              aria-label="备份保存位置"
            />
            <Button
              aria-label="选择备份保存位置"
              onClick={() => void runAction('pick-backup', async () => { await pickBackupSave() })}
              disabled={busy !== null || !cap('backup').allowed}
            >
              选择位置
            </Button>
          </div>
          <label htmlFor="ds-backup-passphrase">设置备份口令（至少 8 个字符）</label>
          <Input
            id="ds-backup-passphrase"
            type="password"
            value={backupPassphrase}
            onChange={setBackupPassphrase}
            placeholder="不会保存，请自行妥善保管"
            autoComplete="new-password"
            disabled={!cap('backup').allowed || busy !== null}
            aria-label="设置备份口令"
          />
          <label htmlFor="ds-backup-confirm">确认备份口令</label>
          <Input
            id="ds-backup-confirm"
            type="password"
            value={backupConfirm}
            onChange={setBackupConfirm}
            placeholder="再次输入备份口令"
            autoComplete="new-password"
            disabled={!cap('backup').allowed || busy !== null}
            aria-label="确认备份口令"
          />
          <div className="ds-actions">
            <Button
              variant="primary"
              onClick={() => void startBackup()}
              disabled={
                busy !== null ||
                !cap('backup').allowed ||
                backupPassphrase.length < 8 ||
                backupConfirm.length < 8
              }
            >
              创建加密备份
            </Button>
            {backupTask && (backupTask.status === 'running' || backupTask.status === 'queued') ? (
              <Button
                variant="ghost"
                onClick={() => void cancelTask(backupTask.taskId)}
                disabled={busy !== null}
              >
                取消备份
              </Button>
            ) : null}
          </div>
        </div>
        {backupTask ? (
          <div className="ds-task" aria-live="polite" data-testid="ds-backup-task">
            <div className="ds-task-head">
              <strong>加密备份任务</strong>
              <span className={`ds-badge ds-badge-${backupTask.status}`}>
                {TASK_STATUS_LABEL[backupTask.status] ?? backupTask.status}
              </span>
            </div>
            <Progress
              label={PHASE_LABEL[backupTask.phase] ?? backupTask.phase}
              value={
                backupTask.status === 'succeeded'
                  ? 100
                  : percentOf(backupTask.progress)
              }
              busy={backupTask.status === 'running' || backupTask.status === 'queued'}
              description={taskDescription(backupTask)}
              tone={
                backupTask.status === 'succeeded'
                  ? 'ok'
                  : backupTask.status === 'failed'
                    ? 'danger'
                    : backupTask.status === 'canceled'
                      ? 'warn'
                      : 'accent'
              }
            />
            {backupTask.error ? <div className="alert error">{backupTask.error.message}</div> : null}
            {backupTask.status === 'succeeded' && backupTask.result ? (
              <p className="muted" data-testid="ds-backup-result">
                备份完成并验证：{backupTask.result.fileCount ?? 0} 个文件 · {formatFileSize(backupTask.result.bytes ?? 0)} · {backupTask.archiveFile}
              </p>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="settings-block" aria-labelledby="ds-restore-heading">
        <header className="settings-block-header">
          <div>
            <h2 id="ds-restore-heading">数据恢复</h2>
            <p className="muted">从加密备份恢复历史数据；恢复后需要在当前安装重新绑定/授权工作区。</p>
          </div>
        </header>
        {!cap('restore').allowed ? (
          <p className="muted ds-disabled-reason">{cap('restore').reason}</p>
        ) : null}
        <div className="ds-form">
          <label htmlFor="ds-restore-file">备份文件</label>
          <div className="ds-row">
            <Input
              id="ds-restore-file"
              value={restoreFile}
              readOnly
              placeholder="点击选择加密备份文件"
              aria-label="恢复备份文件"
            />
            <Button
              onClick={() =>
                void runAction('pick-restore', async () => {
                  const picked = await window.nioma.dataSecurity.pickBackupOpen()
                  if (picked) {
                    setRestoreFile(picked)
                    setRestoreInspection(null)
                  }
                })
              }
              disabled={busy !== null || !cap('restore').allowed}
            >
              选择备份文件
            </Button>
          </div>
          <label htmlFor="ds-restore-passphrase">恢复口令</label>
          <Input
            id="ds-restore-passphrase"
            type="password"
            value={restorePassphrase}
            onChange={setRestorePassphrase}
            placeholder="输入该备份的口令"
            autoComplete="off"
            disabled={busy !== null || !cap('restore').allowed}
            aria-label="恢复口令"
          />
          <div className="ds-actions">
            <Button
              onClick={() => void inspectRestore()}
              disabled={busy !== null || !cap('restore').allowed || !restoreFile || restorePassphrase.length < 8}
            >
              读取备份信息
            </Button>
            <Button
              variant="primary"
              onClick={() => void startRestore()}
              disabled={
                busy !== null ||
                !cap('restore').allowed ||
                !restoreInspection ||
                restoreInspection.target.conflict
              }
            >
              开始恢复
            </Button>
            {restoreTask && (restoreTask.status === 'running' || restoreTask.status === 'queued') ? (
              <Button variant="ghost" onClick={() => void cancelTask(restoreTask.taskId)} disabled={busy !== null}>
                取消恢复
              </Button>
            ) : null}
          </div>
        </div>
        {restoreInspection ? (
          <div className="ds-inspection" data-testid="ds-restore-inspection">
            <h3>备份信息与恢复范围</h3>
            <dl className="ds-grid">
              <div>
                <dt>格式版本</dt>
                <dd>v{restoreInspection.formatVersion}（schema {restoreInspection.storageSchemaVersion}）</dd>
              </div>
              <div>
                <dt>创建时间</dt>
                <dd>{new Date(restoreInspection.createdAt).toLocaleString()}</dd>
              </div>
              <div>
                <dt>文件与大小</dt>
                <dd>{restoreInspection.fileCount} 个文件 · {formatFileSize(restoreInspection.totalBytes)}</dd>
              </div>
              <div>
                <dt>会话 / 附件 / Pi / 变更备份</dt>
                <dd>
                  {restoreInspection.sessions.length} / {restoreInspection.attachments} / {restoreInspection.piTranscripts} /{' '}
                  {restoreInspection.changeBackups}
                </dd>
              </div>
            </dl>
            <p className="muted">权威分类：{restoreInspection.dataCategories.authoritative.join('、')}</p>
            {restoreInspection.target.conflict ? (
              <div className="alert warn" role="alert" data-testid="ds-restore-conflict">
                <strong>目标目录冲突</strong>
                <div>{restoreInspection.target.message}</div>
              </div>
            ) : (
              <div className="alert info" role="status">
                恢复前预检通过：{restoreInspection.target.message}
              </div>
            )}
          </div>
        ) : null}
        {restoreTask ? (
          <div className="ds-task" aria-live="polite" data-testid="ds-restore-task">
            <div className="ds-task-head">
              <strong>恢复任务</strong>
              <span className={`ds-badge ds-badge-${restoreTask.status}`}>
                {TASK_STATUS_LABEL[restoreTask.status] ?? restoreTask.status}
              </span>
            </div>
            <Progress
              label={PHASE_LABEL[restoreTask.phase] ?? restoreTask.phase}
              value={restoreTask.status === 'succeeded' ? 100 : percentOf(restoreTask.progress)}
              busy={restoreTask.status === 'running' || restoreTask.status === 'queued'}
              description={taskDescription(restoreTask)}
              tone={
                restoreTask.status === 'succeeded'
                  ? 'ok'
                  : restoreTask.status === 'failed'
                    ? 'danger'
                    : restoreTask.status === 'canceled'
                      ? 'warn'
                      : 'accent'
              }
            />
            {restoreTask.error ? <div className="alert error">{restoreTask.error.message}</div> : null}
            {restoreTask.status === 'succeeded' ? (
              <div className="alert warn" role="status" data-testid="ds-restore-result">
                恢复完成：{restoreTask.result?.restoredFiles ?? restoreTask.result?.fileCount ?? 0} 个文件
                {restoreTask.result?.sessions !== undefined ? `、${restoreTask.result.sessions} 个会话` : ''}。
                请重启应用以使用恢复后的存储；历史项目与外部引用需要在当前安装重新绑定/重新授权，
                API Key 与远程配对等凭据需要重新填写。
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      <section
        className="settings-block"
        aria-labelledby="ds-migration-heading"
        ref={migrationRef as React.RefObject<HTMLElement>}
        data-testid="ds-migration-section"
      >
        <header className="settings-block-header">
          <div>
            <h2 id="ds-migration-heading">历史迁移</h2>
            <p className="muted">
              将默认明文存储转换为 encrypted-experiment 唯一权威；迁移完成前旧数据保持不变，完成后不会自动销毁旧数据。
            </p>
          </div>
          <div className="settings-actions">
            <Button
              ref={migrationButtonRef as React.RefObject<HTMLButtonElement>}
              onClick={() => void runPreflight()}
              disabled={busy !== null}
            >
              迁移前检查
            </Button>
          </div>
        </header>
        {!cap('migrate').allowed ? (
          <p className="muted ds-disabled-reason">{cap('migrate').reason}</p>
        ) : null}
        {preflight ? (
          <div className="ds-inspection" data-testid="ds-migration-preflight">
            <h3>迁移前检查结果</h3>
            {preflight.canMigrate ? (
              <div className="alert info" role="status">
                检查通过，可以开始迁移。
              </div>
            ) : (
              <div className="alert warn" role="alert">
                暂不能迁移：{preflight.reasons.join('；')}
              </div>
            )}
            <dl className="ds-grid">
              <div>
                <dt>当前存储模式</dt>
                <dd>{MODE_LABEL[preflight.checks.currentMode] ?? preflight.checks.currentMode}</dd>
              </div>
              <div>
                <dt>预计数据大小</dt>
                <dd>
                  {preflight.checks.sourceFiles} 个文件 · {formatFileSize(preflight.checks.sourceBytes)}
                </dd>
              </div>
              <div>
                <dt>空间要求 / 可用空间</dt>
                <dd>
                  {formatFileSize(preflight.checks.requiredBytes)} / {formatFileSize(preflight.checks.availableBytes)}
                </dd>
              </div>
              <div>
                <dt>系统安全存储</dt>
                <dd>{preflight.checks.keyringMessage}</dd>
              </div>
              <div>
                <dt>活跃写入检查</dt>
                <dd>{preflight.checks.activeWrites ? '检测到活跃写入，请稍后重试' : '无活跃写入'}</dd>
              </div>
              <div>
                <dt>目标目录</dt>
                <dd>
                  {preflight.checks.targetOccupied
                    ? preflight.checks.resumable
                      ? '存在未完成迁移，可续跑或回滚'
                      : '已有数据（不可覆盖）'
                    : '无冲突'}
                </dd>
              </div>
            </dl>
            <h3>迁移步骤</h3>
            <ol className="ds-steps">
              {preflight.steps.map((step) => (
                <li key={step.id}>
                  <strong>{step.title}</strong>
                  <div className="muted">{step.detail}</div>
                </li>
              ))}
            </ol>
          </div>
        ) : null}
        <div className="ds-form">
          <label htmlFor="ds-migration-backup">迁移前恢复材料保存位置（必需）</label>
          <div className="ds-row">
            <Input
              id="ds-migration-backup"
              value={migrationBackupFile}
              readOnly
              placeholder="点击选择恢复材料保存位置"
              aria-label="迁移前恢复材料保存位置"
            />
            <Button
              aria-label="选择恢复材料保存位置"
              onClick={() =>
                void runAction('pick-migration-backup', async () => {
                  const picked = await window.nioma.dataSecurity.pickMigrationBackupSave()
                  if (picked) setMigrationBackupFile(picked)
                })
              }
              disabled={busy !== null || !cap('migrate').allowed}
            >
              选择位置
            </Button>
          </div>
          <label htmlFor="ds-migration-passphrase">恢复材料口令（至少 8 个字符）</label>
          <Input
            id="ds-migration-passphrase"
            type="password"
            value={migrationPassphrase}
            onChange={setMigrationPassphrase}
            placeholder="恢复材料加密口令"
            autoComplete="new-password"
            disabled={busy !== null || migrationRunning}
            aria-label="迁移恢复材料口令"
          />
          <label htmlFor="ds-migration-passphrase-confirm">确认恢复材料口令</label>
          <Input
            id="ds-migration-passphrase-confirm"
            type="password"
            value={migrationPassphraseConfirm}
            onChange={setMigrationPassphraseConfirm}
            placeholder="再次输入口令"
            autoComplete="new-password"
            disabled={busy !== null || migrationRunning}
            aria-label="确认迁移恢复材料口令"
          />
          <Checkbox
            checked={migrationAck}
            onChange={(checked) => setMigrationAck(checked)}
            disabled={busy !== null || migrationRunning}
          >
            我已了解：迁移前会创建并验证加密恢复材料；迁移完成前旧明文数据保持不变，完成后不会自动删除旧数据。
          </Checkbox>
          <div className="ds-actions">
            <Button
              variant="primary"
              onClick={() => void startMigration(false)}
              disabled={
                busy !== null ||
                !cap('migrate').allowed ||
                migrationRunning ||
                migrationPassphrase.length < 8 ||
                migrationPassphraseConfirm.length < 8 ||
                !migrationAck
              }
            >
              开始迁移
            </Button>
            {migration?.state === 'interrupted' || migration?.state === 'failed' ? (
              <>
                <Button
                  onClick={() => void startMigration(true)}
                  disabled={
                    busy !== null ||
                    !cap('migrate').allowed ||
                    migrationPassphrase.length < 8 ||
                    migrationPassphraseConfirm.length < 8 ||
                    !migrationAck
                  }
                >
                  恢复未完成迁移
                </Button>
                <Button variant="danger" onClick={() => void rollbackMigration()} disabled={busy !== null}>
                  回滚未完成迁移
                </Button>
              </>
            ) : null}
            {migrationRunning ? (
              <Button variant="ghost" onClick={() => void cancelMigration()} disabled={busy !== null}>
                取消迁移
              </Button>
            ) : null}
          </div>
        </div>
        {migration ? (
          <div className="ds-task" aria-live="polite" data-testid="ds-migration-task">
            <div className="ds-task-head">
              <strong>迁移报告</strong>
              <span className={`ds-badge`}>
                {MIGRATION_STATE_LABEL[migration.state] ?? migration.state}
              </span>
            </div>
            <Progress
              label={
                migration.phase && MIGRATION_STATE_LABEL[migration.phase]
                  ? MIGRATION_STATE_LABEL[migration.phase]!
                  : MIGRATION_STATE_LABEL[migration.state] ?? migration.state
              }
              value={migration.state === 'completed' ? 100 : percentOf(migration)}
              busy={migrationRunning}
              description={
                migrationDescription(migration) ??
                (migration.backupPath
                  ? `恢复材料：${migration.backupPath}（${migration.backupVerified ? '已验证' : '未验证'}）`
                  : undefined)
              }
              tone={
                migration.state === 'completed'
                  ? 'ok'
                  : migration.state === 'failed'
                    ? 'danger'
                    : migration.state === 'interrupted' || migration.state === 'rolled-back'
                      ? 'warn'
                      : 'accent'
              }
            />
            {migration.failure ? (
              <div className="alert error" role="alert" data-testid="ds-migration-failure">
                失败原因：{migration.failure.message}（{migration.failure.code}）
              </div>
            ) : null}
            {migration.state === 'completed' ? (
              <div className="alert info" role="status" data-testid="ds-migration-result">
                迁移完成：加密存储已是唯一权威；旧明文数据仍保留，需明确确认后才能清理。
                {migration.backupPath ? <div>迁移前恢复材料：{migration.backupPath}</div> : null}
                {migration.verificationOk ? <div>回读验证：全部通过</div> : null}
                <div className="ds-actions">
                  {cap('cleanupLegacy').allowed ? (
                    <Button variant="danger" onClick={() => void cleanupLegacy()} disabled={busy !== null}>
                      清理旧明文数据
                    </Button>
                  ) : (
                    <span className="muted">{cap('cleanupLegacy').reason}</span>
                  )}
                </div>
              </div>
            ) : null}
            {migration.state === 'rolled-back' || migration.state === 'rollback-partial' ? (
              <div
                className={`alert ${migration.state === 'rolled-back' ? 'info' : 'warn'}`}
                role="status"
                data-testid="ds-rollback-result"
              >
                {migration.state === 'rolled-back'
                  ? '回滚已完成：本次迁移创建的加密目标内容已全部清理，原始明文数据保持不变。'
                  : `回滚部分完成：已清理 ${migration.rollback?.removedFiles ?? 0} 个文件，保留 ${migration.rollback?.retained ?? 0} 项归属冲突/变化内容（保留内容不会被删除，可安全重试）。`}
                {rollbackPreview && rollbackPreview.conflictDetails.length > 0 ? (
                  <ul>
                    {rollbackPreview.conflictDetails.slice(0, 10).map((item) => (
                      <li key={item.rel}>
                        {item.rel}：{item.reason}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {cleanupResult ? (
              <div
                className={`alert ${cleanupResult.status === 'cleaned' || cleanupResult.status === 'nothing-to-clean' ? 'info' : cleanupResult.status === 'partial' ? 'warn' : 'error'}`}
                role="status"
                data-testid="ds-cleanup-result"
                data-cleanup-status={cleanupResult.status}
              >
                <strong>{CLEANUP_STATUS_LABEL[cleanupResult.status] ?? cleanupResult.status}</strong>
                <div>{cleanupResult.message}</div>
                <ul>
                  <li>已清理文件：{cleanupResult.removed} 个（目录 {cleanupResult.removedDirectories} 个，释放 {formatFileSize(cleanupResult.bytesFreed)}）</li>
                  <li>保留文件：{cleanupResult.retained.length} 个</li>
                  <li>发生变化的文件：{cleanupResult.changedFiles} 个</li>
                  <li>未识别文件：{cleanupResult.unrecognizedFiles} 个</li>
                  <li>清理失败（可安全重试）：{cleanupResult.retryable ? '是' : '否'}</li>
                </ul>
                {cleanupResult.retained.length > 0 ? (
                  <ul data-testid="ds-cleanup-retained">
                    {cleanupResult.retained.slice(0, 20).map((item) => (
                      <li key={`${item.rel}-${item.reason}`}>
                        {item.rel}：{CLEANUP_RETAIN_LABEL[item.reason] ?? item.reason}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </div>
            ) : null}
            {cleanupPreflight && !cleanupResult ? (
              <div className="alert info" role="status" data-testid="ds-cleanup-preflight-summary">
                清理预检：可安全清理 {cleanupPreflight.safeToCleanFiles} 个 / 需保留 {cleanupPreflight.retainFiles} 个
                （变化 {cleanupPreflight.changedFiles}、未验证 {cleanupPreflight.notVerifiedFiles}、未识别{' '}
                {cleanupPreflight.unrecognizedFiles}）
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      <section className="settings-block" aria-labelledby="ds-diagnostics-heading">
        <header className="settings-block-header">
          <div>
            <h2 id="ds-diagnostics-heading">诊断信息</h2>
            <p className="muted">存储健康检测与脱敏诊断结果；可直接复制给支持人员，不含口令、密钥、凭据与正文。</p>
          </div>
          <div className="settings-actions">
            <Button onClick={() => void refreshDiagnostics()} disabled={busy !== null}>
              运行健康检测
            </Button>
            <Button variant="ghost" onClick={() => void copyDiagnostics()} disabled={busy !== null}>
              复制脱敏诊断信息
            </Button>
          </div>
        </header>
        {issues.length > 0 ? (
          <div className="alert warn" role="status" data-testid="ds-issues">
            <strong>需要你处理的问题</strong>
            <ul>
              {issues.map((issue) => (
                <li key={issue}>{issue}</li>
              ))}
            </ul>
          </div>
        ) : (
          <p className="muted">当前没有需要用户处理的问题。</p>
        )}
        {diagnostics ? (
          <pre className="ds-diagnostics" data-testid="ds-diagnostics-text">
            {diagnostics.text}
          </pre>
        ) : (
          <p className="muted">点击「运行健康检测」查看脱敏诊断结果。</p>
        )}
      </section>
    </div>
  )
}

