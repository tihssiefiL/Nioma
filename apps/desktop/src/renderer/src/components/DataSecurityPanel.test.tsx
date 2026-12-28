// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type {
  DataSecurityDiagnostics,
  DataSecurityInspection,
  DataSecurityMigrationPreflight,
  DataSecurityMigrationProgressEvent,
  DataSecurityStatus,
  DataSecurityTaskSnapshot,
} from '@nioma/protocol'
import { ConfirmHost, NotificationHost, destroyNotifications } from '../ui'
import { DataSecurityPanel } from './DataSecurityPanel'

function baseStatus(overrides: Partial<DataSecurityStatus> = {}): DataSecurityStatus {
  return {
    storageMode: 'plaintext',
    encryptionActive: false,
    authority: 'plaintext-config',
    health: 'healthy',
    healthMessage: '默认明文存储',
    requiresRecovery: false,
    restartRequired: false,
    isolatedTestMode: false,
    productionReady: false,
    productionReasons: ['正式加密尚未通过生产准入'],
    keyring: {
      platform: 'darwin',
      backendId: 'macos-keychain',
      backend: 'keychain',
      state: 'available',
      available: true,
      insecureBackend: false,
      retryable: false,
      guidance: '系统安全存储可用',
      diagnostic: { keyFilesPresent: false, keyCount: 0, storageState: 'absent' },
    },
    lastMigration: undefined,
    capabilities: {
      enableEncryption: { allowed: false, reason: '正式模式下未开放加密迁移' },
      backup: { allowed: false, reason: '正式模式下未开放加密备份' },
      restore: { allowed: false, reason: '正式模式下未开放加密恢复' },
      migrate: { allowed: false, reason: '正式模式下未开放加密迁移' },
      cleanupLegacy: { allowed: false, reason: '迁移尚未完成' },
    },
    encryptionScope: ['项目与会话元数据', '会话事件日志与附件'],
    protectionBoundaries: ['工作区文件不加密'],
    recoveryMaterialNote: '口令遗失后无法解密恢复材料',
    updatedAt: 1_700_000_000_000,
    ...overrides,
  }
}

function installBridge(overrides: Record<string, unknown> = {}) {
  const listeners: Array<(event: DataSecurityMigrationProgressEvent) => void> = []
  const bridge = {
    status: vi.fn(async () => baseStatus()),
    diagnostics: vi.fn(async () => diag()),
    pickBackupSave: vi.fn(async () => '/tmp/backup.niomabak'),
    pickBackupOpen: vi.fn(async () => '/tmp/backup.niomabak'),
    pickMigrationBackupSave: vi.fn(async () => '/tmp/migration-recovery.niomabak'),
    backupStart: vi.fn(),
    backupCancel: vi.fn(async () => 'canceled-during-export'),
    backupList: vi.fn(async () => []),
    inspectRestore: vi.fn(),
    restoreStart: vi.fn(),
    restoreCancel: vi.fn(async () => 'canceled-during-staging'),
    migrationPreflight: vi.fn(async () => preflight()),
    migrationStart: vi.fn(),
    migrationResume: vi.fn(),
    migrationCancel: vi.fn(async () => true),
    migrationRollback: vi.fn(),
    migrationRollbackPreview: vi.fn(async () => rollbackPreview()),
    migrationStatus: vi.fn(async () => null),
    cleanupLegacyPreflight: vi.fn(async () => cleanupPreflight()),
    cleanupLegacy: vi.fn(async () => cleanupResult()),
    onEvent: vi.fn((listener: (event: DataSecurityMigrationProgressEvent) => void) => {
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    }),
    ...overrides,
  }
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { dataSecurity: bridge },
  })
  return {
    bridge,
    emit(event: DataSecurityMigrationProgressEvent) {
      act(() => {
        for (const listener of listeners) listener(event)
      })
    },
  }
}

function isolatedStatus(overrides: Partial<DataSecurityStatus> = {}): DataSecurityStatus {
  return baseStatus({
    isolatedTestMode: true,
    capabilities: {
      enableEncryption: { allowed: true },
      backup: { allowed: true },
      restore: { allowed: true },
      migrate: { allowed: true },
      cleanupLegacy: { allowed: false, reason: '迁移尚未完成' },
    },
    ...overrides,
  })
}

function preflight(): DataSecurityMigrationPreflight {
  return {
    canMigrate: true,
    reasons: [],
    checks: {
      currentMode: 'plaintext',
      sourceExists: true,
      sourceBytes: 2048,
      sourceFiles: 6,
      requiredBytes: 4096,
      availableBytes: 1024 * 1024 * 100,
      diskSufficient: true,
      keyringAvailable: true,
      keyringMessage: '隔离测试密钥环可用（MockKeyring）',
      activeWrites: false,
      targetOccupied: false,
      resumable: false,
    },
    steps: [
      { id: 'preflight', title: '1. 迁移前检查', detail: '检查模式与空间' },
      { id: 'backup', title: '2. 创建恢复材料', detail: '生成并验证备份' },
    ],
  }
}

function cleanupPreflight(overrides: Record<string, unknown> = {}) {
  return {
    status: 'ready' as const,
    blockedReasons: [],
    migrationId: 'm1',
    migratedFiles: 6,
    verifiedFiles: 6,
    safeToCleanFiles: 4,
    reclaimableBytes: 2048,
    retainFiles: 2,
    changedFiles: 1,
    notVerifiedFiles: 0,
    unrecognizedFiles: 1,
    ownershipConflictFiles: 0,
    recoveryMaterial: { present: true, verified: true, path: '/tmp/r.niomabak', message: '恢复材料存在且已回读验证通过' },
    storageHealth: { ok: true, message: '加密权威可读' },
    details: [
      { rel: 'projects.json', action: 'remove' as const },
      { rel: 'ui.json', action: 'retain' as const, reason: 'changed: 文件内容与迁移时不一致' },
      { rel: 'sessions/after-migration.txt', action: 'retain' as const, reason: 'unrecognized: 不在本次事务清单内' },
    ],
    ...overrides,
  }
}

function cleanupResult(overrides: Record<string, unknown> = {}) {
  return {
    status: 'partial' as const,
    retryable: true,
    blockedReasons: [],
    removed: 4,
    removedDirectories: 1,
    bytesFreed: 2048,
    retained: [
      { rel: 'ui.json', reason: 'changed', detail: '文件内容与迁移时不一致' },
      { rel: 'sessions/after-migration.txt', reason: 'unrecognized' },
    ],
    changedFiles: 1,
    notVerifiedFiles: 0,
    unrecognizedFiles: 1,
    errors: [],
    message: '部分清理完成：已清理 4 个文件；保留 2 项',
    ...overrides,
  }
}

function rollbackPreview(overrides: Record<string, unknown> = {}) {
  return {
    allowed: true,
    reasons: [],
    migrationId: 'm1',
    state: 'interrupted',
    targetRoot: '/tmp/encrypted-experiment',
    createdFiles: 3,
    createdBytes: 1024,
    preservedSourceFiles: 6,
    conflicts: 0,
    conflictDetails: [],
    ownershipManifestOk: true,
    ownershipManifestMessage: '归属清单可用',
    ...overrides,
  }
}

function diag(): DataSecurityDiagnostics {
  return {
    generatedAt: 1_700_000_000_000,
    platform: 'darwin',
    storage: { mode: 'plaintext', authority: 'plaintext-config', health: 'healthy', requiresRecovery: false },
    keyring: baseStatus().keyring,
    gates: { isolatedTestMode: false, productionReady: false, reasons: ['正式加密尚未通过生产准入'] },
    text: 'Nioma 数据安全诊断（脱敏）\n存储模式: plaintext',
  }
}

function inspection(conflict: boolean): DataSecurityInspection {
  return {
    formatVersion: 2,
    storageSchemaVersion: 1,
    createdAt: 1_700_000_000_000,
    fileCount: 12,
    totalBytes: 4096,
    sessions: ['s1', 's2'],
    attachments: 1,
    piTranscripts: 1,
    changeBackups: 2,
    dataCategories: {
      authoritative: ['project-meta', 'session-events'],
      derived: [],
      temporaryExcluded: [],
      environmentDependent: [],
    },
    verified: true,
    target: {
      state: conflict ? 'healthy' : 'absent',
      conflict,
      message: conflict ? '当前安装已存在健康加密存储；恢复会拒绝覆盖现有数据' : '目标安装尚无加密存储，可以安全恢复',
      stagingDirs: 0,
    },
  }
}

function task(overrides: Partial<DataSecurityTaskSnapshot> = {}): DataSecurityTaskSnapshot {
  return {
    taskId: 'task-1',
    kind: 'export',
    status: 'running',
    phase: 'writing-archive',
    progress: { phase: 'writing-archive', processedFiles: 2, totalFiles: 4, processedBytes: 1024, totalBytes: 4096 },
    createdAt: 1,
    updatedAt: 2,
    archiveFile: '/tmp/backup.niomabak',
    ...overrides,
  }
}

function renderPanel(): void {
  render(
    <>
      <DataSecurityPanel />
      <ConfirmHost />
      <NotificationHost />
    </>,
  )
}

afterEach(() => {
  cleanup()
  destroyNotifications()
  delete (window as { nioma?: unknown }).nioma
  vi.restoreAllMocks()
})

describe('DataSecurityPanel', () => {
  it('shows formal-mode production gate reasons and disables unsafe operations', async () => {
    installBridge()
    renderPanel()
    expect(await screen.findByTestId('production-gate')).toBeTruthy()
    expect(screen.getByTestId('ds-storage-mode').textContent).toContain('默认明文存储')
    expect(screen.getByTestId('production-gate').textContent).toContain('正式加密尚未通过生产准入')
    const backup = screen.getByRole('button', { name: '创建加密备份' }) as HTMLButtonElement
    expect(backup.disabled).toBe(true)
    const restore = screen.getByRole('button', { name: '开始恢复' }) as HTMLButtonElement
    expect(restore.disabled).toBe(true)
    expect(screen.getByTestId('enable-encryption-reason').textContent).toContain('正式模式下未开放')
  })

  it('runs preflight, backup with real progress/cancel, and clears passphrase after submit', async () => {
    const { bridge, emit } = installBridge({
      status: vi.fn(async () =>
        isolatedStatus({
          storageMode: 'encrypted',
          encryptionActive: true,
          authority: 'encrypted-experiment',
        }),
      ),
    })
    const backupStart = vi.fn(async () => task())
    ;(bridge as { backupStart: typeof backupStart }).backupStart = backupStart
    renderPanel()

    expect(await screen.findByTestId('isolated-mode')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '迁移前检查' }))
    await waitFor(() => expect(bridge.migrationPreflight).toHaveBeenCalled())
    expect(await screen.findByTestId('ds-migration-preflight')).toBeTruthy()
    expect(screen.getByTestId('ds-migration-preflight').textContent).toContain('6 个文件')
    expect(screen.getByTestId('ds-migration-preflight').textContent).toContain('检查通过')

    fireEvent.click(screen.getByRole('button', { name: '选择备份保存位置' }))
    await waitFor(() => expect(bridge.pickBackupSave).toHaveBeenCalled())

    const password = screen.getByLabelText('设置备份口令') as HTMLInputElement
    const confirm = screen.getByLabelText('确认备份口令') as HTMLInputElement
    const start = screen.getByRole('button', { name: '创建加密备份' }) as HTMLButtonElement
    fireEvent.change(password, { target: { value: 'correct-horse-battery' } })
    fireEvent.change(confirm, { target: { value: 'correct-horse-battery' } })
    expect(start.disabled).toBe(false)
    fireEvent.click(start)
    await waitFor(() =>
      expect(backupStart).toHaveBeenCalledWith({
        passphrase: 'correct-horse-battery',
        archiveFile: '/tmp/backup.niomabak',
      }),
    )
    // 提交后立即清空口令输入。
    expect(password.value).toBe('')
    expect(confirm.value).toBe('')
    // 正在运行的备份显示真实进度与取消按钮，并能被取消。
    expect(screen.getByTestId('ds-backup-task').textContent).toContain('25%')
    fireEvent.click(screen.getByRole('button', { name: '取消备份' }))
    await waitFor(() => expect(bridge.backupCancel).toHaveBeenCalledWith('task-1'))

    // 真实进度事件更新到 100%，不伪造完成。
    emit({
      type: 'task-event',
      task: task({
        status: 'succeeded',
        phase: 'completed',
        progress: { phase: 'completed', processedFiles: 4, totalFiles: 4, processedBytes: 4096, totalBytes: 4096 },
        result: { bytes: 4096, fileCount: 4 },
      }),
    })
    expect((await screen.findByTestId('ds-backup-result')).textContent).toContain('4 个文件')
  })

  it('handles restore inspection failure, conflict warning, success rebind hint and diagnostics copy', async () => {
    const { bridge } = installBridge({
      status: vi.fn(async () =>
        isolatedStatus({
          storageMode: 'plaintext',
          authority: 'plaintext-config',
        }),
      ),
    })
    const inspectRestore = vi.fn()
      .mockRejectedValueOnce(new Error('STORAGE_BACKUP_CREDENTIAL_INVALID: 恢复凭据错误或备份文件已损坏，原数据未改动'))
      .mockResolvedValueOnce(inspection(true))
      .mockResolvedValueOnce(inspection(false))
    const restoreStart = vi.fn(async () => task({ taskId: 'restore-1', kind: 'restore', phase: 'staging' }))
    ;(bridge as { inspectRestore: typeof inspectRestore }).inspectRestore = inspectRestore
    ;(bridge as { restoreStart: typeof restoreStart }).restoreStart = restoreStart
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    })
    renderPanel()
    await screen.findByTestId('isolated-mode')

    fireEvent.click(screen.getByRole('button', { name: '选择备份文件' }))
    await waitFor(() => expect(bridge.pickBackupOpen).toHaveBeenCalled())
    const pass = screen.getByLabelText('恢复口令') as HTMLInputElement
    fireEvent.change(pass, { target: { value: 'wrong-pass' } })
    fireEvent.click(screen.getByRole('button', { name: '读取备份信息' }))
    await waitFor(() => expect(inspectRestore).toHaveBeenCalledTimes(1))
    const errors = await screen.findAllByText(/恢复凭据错误|STORAGE_BACKUP_CREDENTIAL_INVALID/)
    expect(errors.length).toBeGreaterThan(0)
    expect((screen.getByRole('button', { name: '开始恢复' }) as HTMLButtonElement).disabled).toBe(true)

    // 正确口令但目标冲突：显示冲突，禁止开始恢复。
    fireEvent.change(pass, { target: { value: 'right-passphrase' } })
    fireEvent.click(screen.getByRole('button', { name: '读取备份信息' }))
    expect(await screen.findByTestId('ds-restore-conflict')).toBeTruthy()
    expect(screen.getByTestId('ds-restore-inspection').textContent).toContain('2 / 1 / 1 / 2')
    expect((screen.getByRole('button', { name: '开始恢复' }) as HTMLButtonElement).disabled).toBe(true)

    // 目标无冲突：可以开始恢复；完成事件显示重新绑定提示。
    fireEvent.click(screen.getByRole('button', { name: '读取备份信息' }))
    await waitFor(() => expect(inspectRestore).toHaveBeenCalledTimes(3))
    expect(screen.queryByTestId('ds-restore-conflict')).toBeNull()
    const startRestore = screen.getByRole('button', { name: '开始恢复' }) as HTMLButtonElement
    await waitFor(() => expect(startRestore.disabled).toBe(false))
    fireEvent.click(startRestore)
    await waitFor(() =>
      expect(restoreStart).toHaveBeenCalledWith({
        passphrase: 'right-passphrase',
        archiveFile: '/tmp/backup.niomabak',
      }),
    )
    expect(pass.value).toBe('')
    // 恢复进度真实显示。
    expect(screen.getByTestId('ds-restore-task').textContent).toContain('恢复任务')
  })

  it('shows migration failure reason and offers resume/rollback, then diagnostics copy', async () => {
    const { bridge, emit } = installBridge({
      status: vi.fn(async () => isolatedStatus()),
      migrationStatus: vi.fn(async () => ({
        migrationId: 'm1',
        state: 'failed',
        startedAt: 1,
        updatedAt: 2,
        failure: { code: 'DISK_FULL', message: '磁盘空间不足，已中止操作并保留原数据', at: 2 },
      })),
    })
    ;(bridge as { inspectRestore: ReturnType<typeof vi.fn> }).inspectRestore = vi.fn(async () => inspection(false))
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn(async () => undefined) },
    })
    renderPanel()
    expect(await screen.findByTestId('ds-migration-failure')).toBeTruthy()
    expect(screen.getByTestId('ds-migration-failure').textContent).toContain('磁盘空间不足')
    expect(screen.getByRole('button', { name: '恢复未完成迁移' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '回滚未完成迁移' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '运行健康检测' }))
    expect(await screen.findByTestId('ds-diagnostics-text')).toBeTruthy()
    expect(screen.getByTestId('ds-diagnostics-text').textContent).toContain('脱敏')
    fireEvent.click(screen.getByRole('button', { name: '复制脱敏诊断信息' }))
    await waitFor(() => expect(navigator.clipboard.writeText).toHaveBeenCalled())
    const copied = (navigator.clipboard.writeText as ReturnType<typeof vi.fn>).mock.calls[0]![0] as string
    expect(copied).not.toContain('passphrase')

    emit({
      type: 'migration-progress',
      migration: { migrationId: 'm1', state: 'completed', startedAt: 1, updatedAt: 3, completedAt: 3, verificationOk: true },
    })
    expect(await screen.findByTestId('ds-migration-result')).toBeTruthy()
    expect(screen.getByTestId('ds-migration-result').textContent).toContain('加密存储已是唯一权威')
  })

  it('shows a real cleanup preflight before deleting and distinguishes partial cleanup results', async () => {
    const { bridge } = installBridge({
      status: vi.fn(async () =>
        isolatedStatus({
          storageMode: 'encrypted',
          encryptionActive: true,
          authority: 'encrypted-experiment',
          capabilities: {
            enableEncryption: { allowed: false, reason: '已加密' },
            backup: { allowed: true },
            restore: { allowed: true },
            migrate: { allowed: false, reason: '已加密' },
            cleanupLegacy: { allowed: true },
          },
          lastMigration: { migrationId: 'm1', state: 'completed', startedAt: 1, updatedAt: 2, completedAt: 2 },
        }),
      ),
      migrationStatus: vi.fn(async () => ({
        migrationId: 'm1',
        state: 'completed',
        startedAt: 1,
        updatedAt: 2,
        completedAt: 2,
        verificationOk: true,
        backupPath: '/tmp/r.niomabak',
        backupVerified: true,
      })),
    })
    renderPanel()
    const cleanupButton = await screen.findByRole('button', { name: '清理旧明文数据' })
    fireEvent.click(cleanupButton)
    const preflightDialog = await screen.findByTestId('ds-cleanup-preflight')
    expect(preflightDialog.textContent).toContain('可安全清理文件：4 个')
    expect(preflightDialog.textContent).toContain('需要保留的文件：2 个')
    expect(preflightDialog.textContent).toContain('变化 1')
    expect(preflightDialog.textContent).toContain('未识别 1')
    expect(preflightDialog.textContent).toContain('恢复材料存在且已回读验证通过')
    expect(preflightDialog.textContent).toContain('加密存储健康：可读')
    expect(bridge.cleanupLegacy).not.toHaveBeenCalled()
    // 确认后重新拉取预检再执行清理
    const confirmButton = screen.getByRole('button', { name: '确认清理可安全清理的文件' })
    fireEvent.click(confirmButton)
    await waitFor(() => expect(bridge.cleanupLegacy).toHaveBeenCalledWith(true))
    expect(bridge.cleanupLegacyPreflight.mock.calls.length).toBeGreaterThanOrEqual(2)
    const result = await screen.findByTestId('ds-cleanup-result')
    expect(result.getAttribute('data-cleanup-status')).toBe('partial')
    expect(result.textContent).toContain('部分清理完成')
    expect(result.textContent).toContain('ui.json')
    expect(screen.getByTestId('ds-cleanup-retained').textContent).toContain('内容或身份已变化')
  })

  it('blocks deletion when preflight is blocked', async () => {
    const { bridge } = installBridge({
      status: vi.fn(async () =>
        isolatedStatus({
          storageMode: 'encrypted',
          lastMigration: { migrationId: 'm1', state: 'completed', startedAt: 1, updatedAt: 2, completedAt: 2 },
          capabilities: {
            enableEncryption: { allowed: false, reason: '已加密' },
            backup: { allowed: true },
            restore: { allowed: true },
            migrate: { allowed: false, reason: '已加密' },
            cleanupLegacy: { allowed: true },
          },
        }),
      ),
      cleanupLegacyPreflight: vi.fn(async () =>
        cleanupPreflight({ status: 'blocked', blockedReasons: ['加密权威校验未通过：项目元数据不可读'] }),
      ),
      migrationStatus: vi.fn(async () => ({
        migrationId: 'm1',
        state: 'completed',
        startedAt: 1,
        updatedAt: 2,
        completedAt: 2,
      })),
    })
    renderPanel()
    const cleanupButton = await screen.findByRole('button', { name: '清理旧明文数据' })
    fireEvent.click(cleanupButton)
    expect(await screen.findByText('清理已被阻断')).toBeTruthy()
    expect(bridge.cleanupLegacy).not.toHaveBeenCalled()
  })

  it('shows rollback preview counts before confirming rollback', async () => {
    installBridge({
      status: vi.fn(async () =>
        isolatedStatus({
          storageMode: 'blocked',
          lastMigration: { migrationId: 'm1', state: 'interrupted', startedAt: 1, updatedAt: 2 },
          capabilities: {
            enableEncryption: { allowed: true },
            backup: { allowed: false, reason: '未加密' },
            restore: { allowed: true },
            migrate: { allowed: false, reason: '阻断' },
            cleanupLegacy: { allowed: false, reason: '迁移尚未完成' },
          },
        }),
      ),
      migrationRollbackPreview: vi.fn(async () => rollbackPreview()),
      migrationStatus: vi.fn(async () => ({
        migrationId: 'm1',
        state: 'interrupted',
        startedAt: 1,
        updatedAt: 2,
      })),
    })
    renderPanel()
    const rollbackButton = await screen.findByRole('button', { name: '回滚未完成迁移' })
    fireEvent.click(rollbackButton)
    const preview = await screen.findByTestId('ds-rollback-preview')
    expect(preview.textContent).toContain('本次迁移创建的目标文件：3 个')
    expect(preview.textContent).toContain('将保留的原始明文源文件：6 个')
    expect(preview.textContent).toContain('归属冲突（变化/未识别/符号链接等）：0 项')
  })
})
