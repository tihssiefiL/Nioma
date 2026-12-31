import { setFixtureMode } from '../test-permissions'
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BackupError,
  createEncryptedArchive,
  readEncryptedArchive,
} from './prototype/backup'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { AttachmentService } from '../services/attachment-service'
import { UiPrefsStore } from '../services/ui-prefs-store'
import { EncryptedPiTranscriptStore } from './pi-session-encryption'
import { createEncryptedChangeBackupStore } from './change-backup'
import { SessionLog } from '../services/session-log'
import {
  EXPERIMENT_RECOVERY_FORMAT,
  EXPERIMENT_RECOVERY_VERSION,
  exportExperimentRecoveryArchive,
  finalizeCommittedRestoreJournal,
  hasIncompleteRestore,
  inspectExperimentRestoreState,
  recoverCommittedRestore,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'
import { cleanupOrphanStagingDirs, restoreLockPath } from './experiment-restore-journal'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    try {
      setFixtureMode(dir, 0o700)
    } catch {
      /* ignore */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function scan(root: string, markers: string[]): string[] {
  const hits: string[] = []
  if (!existsSync(root)) return hits
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name)
      let st
      try {
        st = statSync(full)
      } catch {
        continue
      }
      if (st.isDirectory()) walk(full)
      else if (st.isFile()) {
        const text = readFileSync(full).toString('utf8')
        if (markers.some((m) => text.includes(m))) hits.push(full)
      }
    }
  }
  walk(root)
  return hits
}

const now = () => 1_700_000_000_000
const PASSPHRASE = 'r23-recovery-passphrase'

interface Install {
  home: string
  root: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  bundle: ReturnType<typeof createEncryptedExperimentStorage>
}

function createInstall(prefix: string, salt: string, rootKey?: Buffer): Install {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(`r23-acct-${salt}`, rootKey ?? randomBytes(32))
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  createInitialStorageState({ rootDir: root, installationId: provider.instanceId, now })
  const bundle = createEncryptedExperimentStorage({ rootDir: root, provider, now })
  return { home, root, keyring, provider, bundle }
}

function freshTarget(prefix: string, salt: string, rootKey?: Buffer): {
  home: string
  root: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
} {
  const home = tempDir(prefix)
  const root = join(home, 'encrypted-experiment')
  const keyring = new MockSystemKeyring(`r23-acct-${salt}`, rootKey ?? randomBytes(32))
  const provider = new FileKeyProvider({
    dataDir: join(root, 'keys'),
    keyring,
    namespace: 'experiment',
  })
  return { home, root, keyring, provider }
}

function seedProject(
  install: Install,
  nonce: string,
): { projectId: string; sessionId: string; projectRoot: string } {
  const projectRoot = tempDir('nioma-r23-project-')
  const store = install.bundle.projectStoreFactory(install.home)
  const project = store.createProject({ name: `R23_PROJECT_${nonce}`, root: projectRoot })
  const session = store.createSession({
    projectId: project.id,
    id: `r23-session-${nonce}`,
    title: `R23_SESSION_${nonce}`,
    channelId: '',
    modelId: '',
    mode: 'agent',
  })
  return { projectId: project.id, sessionId: session.id, projectRoot }
}

function exportArchive(install: Install, nonce: string): {
  archive: string
  manifest: Awaited<ReturnType<typeof exportExperimentRecoveryArchive>>['manifest']
} {
  const archive = join(install.home, `recovery-${nonce}.niomabak`)
  const result = exportExperimentRecoveryArchive({
    rootDir: install.root,
    provider: install.provider,
    outputFile: archive,
    passphrase: PASSPHRASE,
    now,
  })
  return { archive, manifest: result.manifest }
}

function rebuildArchive(
  sourceArchive: string,
  mutate: (
    files: Record<string, Buffer>,
    manifest: Record<string, unknown>,
    format: Record<string, unknown>,
  ) => void,
  prefix = 'nioma-r23-tamper-',
): string {
  const { files } = readEncryptedArchive(sourceArchive, PASSPHRASE)
  const manifest = JSON.parse(files['manifest.json']!.toString('utf8')) as Record<string, unknown>
  const format = JSON.parse(files['format.json']!.toString('utf8')) as Record<string, unknown>
  mutate(files, manifest, format)
  // 重新计算 manifest 文件清单（除非 mutate 有意留下不一致）
  const required = Object.keys(files)
    .filter((path) => path !== 'manifest.json' && path !== 'format.json')
    .sort()
    .map((path) => ({
      path,
      bytes: files[path]!.length,
      sha256: sha256(files[path]!),
    }))
  manifest.requiredFiles = required
  manifest.fileCount = required.length
  manifest.totalBytes = required.reduce((sum, entry) => sum + entry.bytes, 0)
  files['manifest.json'] = Buffer.from(JSON.stringify(manifest), 'utf8')
  if (format.v === EXPERIMENT_RECOVERY_VERSION) {
    format.manifestSha256 = sha256(files['manifest.json']!)
  }
  files['format.json'] = Buffer.from(JSON.stringify(format), 'utf8')
  const targetDir = tempDir(prefix)
  const output = join(targetDir, 'tampered.niomabak')
  createEncryptedArchive({
    files,
    outputFile: output,
    passphrase: PASSPHRASE,
    sourceInstanceId: 'tamper-test',
    now,
  })
  return output
}

function expectBackupError(fn: () => unknown, code: string): BackupError {
  let caught: unknown
  try {
    fn()
  } catch (error) {
    caught = error
  }
  expect(caught).toBeInstanceOf(BackupError)
  const error = caught as BackupError
  expect(error.code).toBe(code)
  return error
}

describe('round23 backup/restore integrity', () => {
  it('P0 attachment blob silently missing: export rejects instead of reporting success (reproduced loss)', () => {
    const nonce = randomBytes(4).toString('hex')
    const installA = createInstall('nioma-r23-attloss-a-', `a-${nonce}`)
    const { sessionId } = seedProject(installA, nonce)
    const service = new AttachmentService(
      join(installA.home, 'sessions'),
      undefined,
      installA.bundle.attachmentsPersistence,
    )
    const attachment = service.createText(sessionId, `R23_ATTACH_${nonce}`)
    // 外部复现步骤：保留附件 metadata，仅删除加密正文分块文件。
    installA.bundle.attachmentsPersistence.deleteBlob(sessionId, attachment.id)
    expect(() => service.readContent(sessionId, attachment.id)).toThrow()

    const archive = join(installA.home, 'recovery.niomabak')
    expectBackupError(
      () =>
        exportExperimentRecoveryArchive({
          rootDir: installA.root,
          provider: installA.provider,
          outputFile: archive,
          passphrase: PASSPHRASE,
          now,
        }),
      'ATTACHMENT_BLOB_MISSING',
    )
    expect(existsSync(archive)).toBe(false)
  })

  it('rejects invalid attachment metadata/id and content length mismatch on export', () => {
    const nonce = randomBytes(4).toString('hex')
    const installA = createInstall('nioma-r23-attmeta-a-', `m-${nonce}`)
    const { sessionId } = seedProject(installA, nonce)
    const service = new AttachmentService(
      join(installA.home, 'sessions'),
      undefined,
      installA.bundle.attachmentsPersistence,
    )
    const attachment = service.createText(sessionId, `R23_ATTACH_${nonce}`)

    // 非法附件 ID：不得静默跳过
    installA.bundle.attachmentsPersistence.writeMetadata(sessionId, {
      version: 1,
      items: [
        {
          id: '../../evil',
          name: 'evil.txt',
          mimeType: 'text/plain',
          size: 1,
          kind: 'file',
          source: 'upload',
          createdAt: 1,
        },
      ],
    } as never)
    expectBackupError(
      () =>
        exportExperimentRecoveryArchive({
          rootDir: installA.root,
          provider: installA.provider,
          outputFile: join(installA.home, 'x.niomabak'),
          passphrase: PASSPHRASE,
          now,
        }),
      'ATTACHMENT_ID_INVALID',
    )

    // 元数据结构异常
    installA.bundle.attachmentsPersistence.writeMetadata(sessionId, {
      version: 1,
      items: 'not-an-array',
    } as never)
    expectBackupError(
      () =>
        exportExperimentRecoveryArchive({
          rootDir: installA.root,
          provider: installA.provider,
          outputFile: join(installA.home, 'x.niomabak'),
          passphrase: PASSPHRASE,
          now,
        }),
      'ATTACHMENT_META_INVALID',
    )

    // 正文长度与登记不一致
    installA.bundle.attachmentsPersistence.writeMetadata(sessionId, {
      version: 1,
      items: [
        {
          id: attachment.id,
          name: attachment.name,
          mimeType: attachment.mimeType,
          size: attachment.size,
          kind: attachment.kind,
          source: attachment.source,
          createdAt: attachment.createdAt,
        },
      ],
    } as never)
    installA.bundle.attachmentsPersistence.writeBlob(sessionId, attachment.id, Buffer.from('short'))
    expectBackupError(
      () =>
        exportExperimentRecoveryArchive({
          rootDir: installA.root,
          provider: installA.provider,
          outputFile: join(installA.home, 'x.niomabak'),
          passphrase: PASSPHRASE,
          now,
        }),
      'ATTACHMENT_CONTENT_MISMATCH',
    )
  })

  it('roundtrip: manifest v2, pi transcript, change-backups, thinking/events, no temp data or plaintext', () => {
    const nonce = randomBytes(4).toString('hex')
    const markers = {
      project: `R23_PROJECT_${nonce}`,
      session: `R23_SESSION_${nonce}`,
      task: `R23_TASK_${nonce}`,
      analysis: `R23_ANALYSIS_${nonce}`,
      shell: `R23_SHELL_${nonce}`,
      todo: `R23_TODO_${nonce}`,
      schedule: `R23_SCHEDULE_${nonce}`,
      attachment: `R23_ATTACH_${nonce}`,
      event: `R23_EVENT_${nonce}`,
      thinking: `R23_THINKING_${nonce}`,
      reference: `R23_REF_${nonce}`,
      ui: `R23_UI_${nonce}`,
      transcript: `R23_TRANSCRIPT_${nonce}`,
      changeBackup: `R23_CHANGEBACKUP_${nonce}`,
      spool: `R23_SPOOL_${nonce}`,
      remote: `R23_REMOTE_${nonce}`,
    }
    const allMarkers = Object.values(markers)
    const installA = createInstall('nioma-r23-full-a-', `full-${nonce}`)
    const { projectId, sessionId } = seedProject(installA, nonce)
    const bundleA = installA.bundle
    bundleA.taskStoreFactory().plan(sessionId, [markers.task])
    bundleA.analysisPersistence.write({
      sessionId,
      stage: 'analyzing',
      requirement: markers.analysis,
      expertIds: [],
      expertsSnapshot: [],
      proposals: [],
      versions: [],
      rounds: 1,
      createdAt: 1,
      updatedAt: 2,
    } as never)
    bundleA.shellHistoryPersistence.write(sessionId, {
      sessionId,
      entries: [
        {
          id: 'cmd-1',
          seq: 1,
          command: markers.shell,
          source: 'bash',
          status: 'ok',
          startedAt: 1,
          output: markers.shell,
        },
      ],
      truncated: false,
      nextSeq: 2,
    } as never)
    bundleA.memoryPersistence.write(JSON.stringify({ version: 2, items: [] }))
    bundleA.todoStoreFactory().add(projectId, markers.todo)
    bundleA.scheduleStoreFactory().create({
      title: markers.schedule,
      projectId,
      prompt: markers.schedule,
      kind: 'interval',
      intervalMinutes: 5,
    })
    const attachmentService = new AttachmentService(
      join(installA.home, 'sessions'),
      undefined,
      bundleA.attachmentsPersistence,
    )
    const attachment = attachmentService.createText(sessionId, markers.attachment)
    bundleA.sessionLog.appendRawEvents(sessionId, [
      { type: 'turn/start', sessionId, turnId: 'turn-1', at: 1 },
      { type: 'turn/end', sessionId, turnId: 'turn-1', at: 2, text: markers.event },
    ])
    bundleA.sessionLog.appendThinkingForRecovery(sessionId, 'turn-1', markers.thinking)
    bundleA.referenceStorage.writeJson(`${sessionId}.json`, {
      version: 1,
      items: [{ id: 'ref-1', path: `/tmp/${markers.reference}`, name: 'ref', kind: 'file', createdAt: 1 }],
    })
    new UiPrefsStore(join(installA.home, 'ui.json'), bundleA.uiPrefsStorage).setComposerDraft(
      'new:general',
      markers.ui,
    )

    // Pi transcript：多轮 + 工具调用 + 分支（parentId 回指）
    const transcriptA = new EncryptedPiTranscriptStore({
      rootDir: installA.root,
      provider: installA.provider,
      now,
    })
    const header = {
      type: 'session' as const,
      id: sessionId,
      cwd: '/tmp/project',
      timestamp: '2026-12-27T00:00:00.000Z',
    }
    const entries = [
      { type: 'message', id: 'e1', parentId: null, timestamp: 't1', role: 'user', content: markers.transcript },
      { type: 'message', id: 'e2', parentId: 'e1', timestamp: 't2', role: 'assistant', content: 'ok' },
      {
        type: 'message',
        id: 'e3',
        parentId: 'e1',
        timestamp: 't3',
        role: 'assistant',
        content: 'branch',
        forkOf: 'e2',
      },
    ]
    transcriptA.writeNewTranscript(sessionId, header as never, entries as never)

    // 文件撤销备份（加密 change-backups）：镜像到 rootDir/change-backups
    const workspaceFile = join(installA.home, 'workspace-file.txt')
    writeFileSync(workspaceFile, markers.changeBackup, 'utf8')
    const changeStoreA = createEncryptedChangeBackupStore({
      rootDir: installA.root,
      configDir: installA.home,
      provider: installA.provider,
    })
    const backupDirA = changeStoreA.directoryFor(join(installA.home, 'change-backups-src', 'run-1'))
    const backupPathA = changeStoreA.writeFile(backupDirA, 'file.bak', markers.changeBackup)
    changeStoreA.writeJournal(backupDirA, [{ path: workspaceFile, action: 'modify', at: 1 }])

    // 临时运行态：不应被导出/恢复
    mkdirSync(join(installA.root, 'runtime-event-spool'), { recursive: true })
    writeFileSync(join(installA.root, 'runtime-event-spool', 'events.jsonl'), `{"spool":"${markers.spool}"}\n`)
    bundleA.remoteAttachmentsStorage.writeText('pending/upload.bin', markers.remote)

    expect(
      scan(
        installA.root,
        allMarkers.filter((m) => m !== markers.spool && m !== markers.remote),
      ),
    ).toEqual([])
    const { archive, manifest } = exportArchive(installA, nonce)
    expect(manifest.format).toBe(EXPERIMENT_RECOVERY_FORMAT)
    expect(manifest.version).toBe(EXPERIMENT_RECOVERY_VERSION)
    expect(manifest.sessions).toEqual([sessionId])
    expect(manifest.attachments).toHaveLength(1)
    expect(manifest.attachments[0]!.attachmentId).toBe(attachment.id)
    expect(manifest.piTranscripts).toEqual([
      expect.objectContaining({ sessionId, entries: 3 }),
    ])
    expect(manifest.changeBackups.length).toBeGreaterThanOrEqual(2)
    expect(manifest.dataCategories.authoritative).toContain('pi-transcripts')
    expect(manifest.dataCategories.authoritative).toContain('change-backups')
    expect(manifest.dataCategories.temporaryExcluded).toContain('runtime-event-spool')
    expect(manifest.dataCategories.environmentDependent).toContain(
      'credentials-api-key-oauth-remote-pairing-device-identity',
    )

    // 归档不含 keys/state，且不含临时数据
    const inspected = readEncryptedArchive(archive, PASSPHRASE)
    const paths = Object.keys(inspected.files)
    expect(paths.some((path) => path.startsWith('keys/') || path.startsWith('state/'))).toBe(false)
    expect(paths.some((path) => path.includes('runtime-event-spool'))).toBe(false)
    expect(paths.some((path) => path.includes('remote-uploads'))).toBe(false)
    expect(paths).toContain('manifest.json')
    expect(paths).toContain('pi-transcripts/' + sessionId + '.json')
    expect(paths).toContain('thinking/' + sessionId + '.json')
    try {
      bundleA.storage.close?.()
    } catch {
      /* ignore */
    }

    // 全新安装 B（新 keyring / 新安装身份）
    const targetB = freshTarget('nioma-r23-full-b-', `fullb-${nonce}`)
    const restored = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    expect(restored.sessions).toEqual([sessionId])
    expect(restored.verified.attachmentsBlobs).toBe(1)
    expect(restored.verified.piTranscripts).toBe(1)
    expect(restored.verified.changeBackups).toBeGreaterThanOrEqual(2)
    expect(restored.restoredFiles).toBeGreaterThan(0)
    expect(restored.restoredFiles).toBe(manifest.fileCount)
    expect(targetB.provider.instanceId).not.toBe(installA.provider.instanceId)

    const bundleB = createEncryptedExperimentStorage({
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    expect(bundleB.taskStoreFactory().list(sessionId)[0]?.text).toBe(markers.task)
    expect(
      (bundleB.analysisPersistence.read(sessionId) as { kind: 'ok'; state: { requirement: string } })
        .state.requirement,
    ).toBe(markers.analysis)
    expect(JSON.stringify(bundleB.shellHistoryPersistence.read(sessionId))).toContain(markers.shell)
    expect(bundleB.todoStoreFactory().list(projectId).some((i) => i.text === markers.todo)).toBe(true)
    expect(bundleB.scheduleStoreFactory().list().some((s) => s.prompt === markers.schedule)).toBe(true)
    const restoredAttachments = new AttachmentService(
      join(targetB.home, 'sessions'),
      undefined,
      bundleB.attachmentsPersistence,
    )
    expect(restoredAttachments.readContent(sessionId, attachment.id).data.toString()).toBe(
      markers.attachment,
    )
    const events = bundleB.sessionLog.readRawEventsStrict(sessionId)
    expect(events.kind).toBe('ok')
    if (events.kind === 'ok') expect(JSON.stringify(events.events)).toContain(markers.event)
    expect(bundleB.sessionLog.readThinking(sessionId, 'turn-1')?.text).toBe(markers.thinking)
    expect(JSON.stringify(bundleB.referenceStorage.readJson(`${sessionId}.json`))).toContain(
      markers.reference,
    )
    expect(
      new UiPrefsStore(join(targetB.home, 'ui.json'), bundleB.uiPrefsStorage).get().composerDrafts?.[
        'new:general'
      ],
    ).toBe(markers.ui)
    // Pi transcript 在新安装中重新保护并可读出相同内容
    const transcriptB = bundleB.getStateSummary()
    expect(transcriptB.rootDir).toBe(targetB.root)
    const restoredTranscript = new EncryptedPiTranscriptStore({
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    }).readTranscript(sessionId)
    expect(restoredTranscript?.header).toMatchObject({ id: sessionId, cwd: '/tmp/project' })
    expect(restoredTranscript?.entries.map((e) => e.id)).toEqual(['e1', 'e2', 'e3'])
    expect(restoredTranscript?.entries[2]?.parentId).toBe('e1')
    expect(JSON.stringify(restoredTranscript?.entries[0])).toContain(markers.transcript)
    // change-backups 恢复后可读
    const changeStoreB = createEncryptedChangeBackupStore({
      rootDir: targetB.root,
      configDir: targetB.home,
      provider: targetB.provider,
    })
    const restoredBackupPath = join(
      targetB.root,
      'change-backups',
      backupPathA.slice(join(installA.root, 'change-backups').length + 1),
    )
    const readBack = changeStoreB.readText(restoredBackupPath)
    expect(readBack).toEqual({ state: 'ok', text: markers.changeBackup })
    const restoredJournal = changeStoreB.readJournal(join(restoredBackupPath, '..', 'journal.json'))
    expect(JSON.stringify(restoredJournal)).toContain(JSON.stringify(workspaceFile).slice(1, -1))
    // 工作区未授权文件不会被自动创建/修改
    expect(readFileSync(workspaceFile, 'utf8')).toBe(markers.changeBackup)

    // 临时数据未恢复
    expect(existsSync(join(targetB.root, 'runtime-event-spool'))).toBe(false)
    expect(existsSync(join(targetB.root, 'remote-uploads'))).toBe(false)
    expect(scan(targetB.root, allMarkers)).toEqual([])
    expect(scan(targetB.root, [markers.spool])).toEqual([])
    expect(scan(targetB.root, [markers.remote])).toEqual([])
  })

  it('rejects archives with missing/corrupted attachment content, unsupported version, tampered manifest and keys/state paths', () => {
    const nonce = randomBytes(4).toString('hex')
    const installA = createInstall('nioma-r23-attarc-a-', `arc-${nonce}`)
    const { sessionId } = seedProject(installA, nonce)
    const service = new AttachmentService(
      join(installA.home, 'sessions'),
      undefined,
      installA.bundle.attachmentsPersistence,
    )
    const attachment = service.createText(sessionId, `R23_ATTACH_ARC_${nonce}`)
    const { archive } = exportArchive(installA, nonce)
    try {
      installA.bundle.storage.close?.()
    } catch {
      /* ignore */
    }

    // 归档缺少必需正文
    const missingBlob = rebuildArchive(archive, (files, manifest) => {
      const blobPath = `attachments/blob/${sessionId}/${attachment.id}.bin`
      delete files[blobPath]
      manifest.attachments = (manifest.attachments as Array<{ sessionId: string }>).filter(
        (a) => a.sessionId !== sessionId,
      )
    })
    const t1 = freshTarget('nioma-r23-attarc-1-', `arc1-${nonce}`)
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: missingBlob,
          passphrase: PASSPHRASE,
          rootDir: t1.root,
          provider: t1.provider,
          now,
        }),
      'ATTACHMENT_BLOB_MISSING',
    )
    expect(existsSync(t1.root)).toBe(false)

    // 附件正文长度不符/内容损坏（manifest 一致但元数据长度不一致）
    const truncated = rebuildArchive(archive, (files, manifest) => {
      const blobPath = `attachments/blob/${sessionId}/${attachment.id}.bin`
      files[blobPath] = Buffer.from('X')
      const list = manifest.attachments as Array<Record<string, unknown>>
      list[0]!.sha256 = sha256(Buffer.from('X'))
    })
    const t2 = freshTarget('nioma-r23-attarc-2-', `arc2-${nonce}`)
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: truncated,
          passphrase: PASSPHRASE,
          rootDir: t2.root,
          provider: t2.provider,
          now,
        }),
      'ATTACHMENT_CONTENT_MISMATCH',
    )
    expect(existsSync(t2.root)).toBe(false)

    // 不支持的归档版本
    const unsupported = rebuildArchive(archive, (_files, _manifest, format) => {
      format.v = 99
    })
    const t3 = freshTarget('nioma-r23-attarc-3-', `arc3-${nonce}`)
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: unsupported,
          passphrase: PASSPHRASE,
          rootDir: t3.root,
          provider: t3.provider,
          now,
        }),
      'VERSION_UNSUPPORTED',
    )

    // manifest 被篡改（会话清单与归档不一致）
    const tampered = rebuildArchive(archive, (_files, manifest) => {
      manifest.sessions = ['forged-session']
    })
    const t4 = freshTarget('nioma-r23-attarc-4-', `arc4-${nonce}`)
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: tampered,
          passphrase: PASSPHRASE,
          rootDir: t4.root,
          provider: t4.provider,
          now,
        }),
      'MANIFEST_INVALID',
    )

    // 归档包含 keys/ 路径
    const keysArchive = rebuildArchive(archive, (files) => {
      files['keys/master.json'] = Buffer.from('{}', 'utf8')
    })
    const t5 = freshTarget('nioma-r23-attarc-5-', `arc5-${nonce}`)
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: keysArchive,
          passphrase: PASSPHRASE,
          rootDir: t5.root,
          provider: t5.provider,
          now,
        }),
      'INTEGRITY_FAILED',
    )

    // 未知/清单外路径
    const extraArchive = tempDir('nioma-r23-extra-')
    const raw = readEncryptedArchive(archive, PASSPHRASE).files
    raw['mystery/data.bin'] = Buffer.from('x')
    const extraPath = join(extraArchive, 'extra.niomabak')
    createEncryptedArchive({
      files: raw,
      outputFile: extraPath,
      passphrase: PASSPHRASE,
      sourceInstanceId: 'x',
      now,
    })
    const t6 = freshTarget('nioma-r23-attarc-6-', `arc6-${nonce}`)
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: extraPath,
          passphrase: PASSPHRASE,
          rootDir: t6.root,
          provider: t6.provider,
          now,
        }),
      'INTEGRITY_FAILED',
    )
  })

  it('continues Pi transcript after cross-install restore and preserves chain/branches', () => {
    const nonce = randomBytes(4).toString('hex')
    const installA = createInstall('nioma-r23-pi-a-', `pi-${nonce}`)
    const { sessionId } = seedProject(installA, nonce)
    const storeA = new EncryptedPiTranscriptStore({
      rootDir: installA.root,
      provider: installA.provider,
      now,
    })
    const header = { type: 'session' as const, id: sessionId, cwd: '/tmp/p', timestamp: 't0' }
    const entries = [
      { type: 'message', id: 'm1', parentId: null, timestamp: 't1', role: 'user', content: 'u1' },
      { type: 'message', id: 'm2', parentId: 'm1', timestamp: 't2', role: 'assistant', content: 'a1' },
      { type: 'toolResult', id: 'm3', parentId: 'm2', timestamp: 't3', toolCallId: 'call-1', content: 'r' },
    ]
    storeA.writeNewTranscript(sessionId, header as never, entries as never)
    const before = storeA.readTranscript(sessionId)!
    const { archive } = exportArchive(installA, nonce)
    try {
      installA.bundle.storage.close?.()
    } catch {
      /* ignore */
    }

    const targetB = freshTarget('nioma-r23-pi-b-', `pib-${nonce}`)
    restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const storeB = new EncryptedPiTranscriptStore({
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    })
    const after = storeB.readTranscript(sessionId)!
    expect(after.header).toEqual(before.header)
    expect(after.entries).toEqual(before.entries)
    expect(after.chain).toBe(before.chain)

    // 恢复后继续对话：追加新 entry 并提交
    const writer = storeB.openExistingWriter(sessionId, after)
    writer.appendEntry({
      type: 'message',
      id: 'm4',
      parentId: 'm3',
      timestamp: 't4',
      role: 'assistant',
      content: 'after-restore',
    } as never)
    writer.commit('m4')
    writer.close()
    const continued = new EncryptedPiTranscriptStore({
      rootDir: targetB.root,
      provider: targetB.provider,
      now,
    }).readTranscript(sessionId)!
    expect(continued.entries.map((e) => e.id)).toEqual(['m1', 'm2', 'm3', 'm4'])
    expect(continued.entries[3]?.parentId).toBe('m3')
  })

  it('fault injection: pre-commit failures clean staging and leave target untouched; retry succeeds', () => {
    const nonce = randomBytes(4).toString('hex')
    const installA = createInstall('nioma-r23-fault-a-', `fault-${nonce}`)
    const { sessionId } = seedProject(installA, nonce)
    const service = new AttachmentService(
      join(installA.home, 'sessions'),
      undefined,
      installA.bundle.attachmentsPersistence,
    )
    service.createText(sessionId, `R23_FAULT_${nonce}`)
    const { archive, manifest } = exportArchive(installA, nonce)
    try {
      installA.bundle.storage.close?.()
    } catch {
      /* ignore */
    }

    const steps = [
      'staging-created',
      'initialized',
      'meta-written',
      'sessions-written',
      'attachments-written',
      'stores-written',
      'verifying',
      'verified',
      'before-commit',
    ] as const
    for (const step of steps) {
      const target = freshTarget(`nioma-r23-fault-${step}-`, `${step}-${nonce}`)
      expect(() =>
        restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: PASSPHRASE,
          rootDir: target.root,
          provider: target.provider,
          now,
          hooks: {
            onStep(current) {
              if (current === step) throw new Error(`injected failure at ${step}`)
            },
          },
        }),
      ).toThrow()
      expect(existsSync(target.root)).toBe(false)
      // 恢复目标被其他用户数据占用时拒绝（R14）
      if (step === 'before-commit') {
        expect(inspectExperimentRestoreState(target.root).stagingDirs).toEqual([])
        // 重试成功
        const retried = restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: PASSPHRASE,
          rootDir: target.root,
          provider: target.provider,
          now,
        })
        expect(retried.sessions).toEqual([sessionId])
        expect(retried.restoredFiles).toBe(manifest.fileCount)
        expect(inspectExperimentRestoreState(target.root).target).toBe('healthy')
      }
    }

    // 注入 ENOSPC/EACCES 同类的 IO 错误 → 映射为 RESTORE_IO_FAILED 并清理
    const targetIo = freshTarget('nioma-r23-fault-io-', `io-${nonce}`)
    const error = expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: PASSPHRASE,
          rootDir: targetIo.root,
          provider: targetIo.provider,
          now,
          hooks: {
            onStep(step) {
              if (step === 'sessions-written') {
                const ioError = new Error('no space left on device') as NodeJS.ErrnoException
                ioError.code = 'ENOSPC'
                throw ioError
              }
            },
          },
        }),
      'RESTORE_IO_FAILED',
    )
    expect(error.message).toContain('ENOSPC')
    expect(existsSync(targetIo.root)).toBe(false)
  })

  it('R12/R13 lock conflict, stale lock recovery, R11 key unavailable/locked, R10 EACCES and R14 target appears data', () => {
    const nonce = randomBytes(4).toString('hex')
    const installA = createInstall('nioma-r23-lock-a-', `lock-${nonce}`)
    const { sessionId } = seedProject(installA, nonce)
    const { archive } = exportArchive(installA, nonce)
    try {
      installA.bundle.storage.close?.()
    } catch {
      /* ignore */
    }

    // R12 目标被其他进程占用
    const occupied = freshTarget('nioma-r23-lock-busy-', `busy-${nonce}`)
    mkdirSync(occupied.home, { recursive: true })
    writeFileSync(
      restoreLockPath(occupied.root),
      JSON.stringify({ pid: process.pid, restoreId: 'other', startedAt: Date.now() }),
    )
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: PASSPHRASE,
          rootDir: occupied.root,
          provider: occupied.provider,
          now,
        }),
      'RESTORE_IN_PROGRESS',
    )
    expect(existsSync(occupied.root)).toBe(false)

    // 陈旧锁（进程已不存在）自动清理后可恢复
    const stale = freshTarget('nioma-r23-lock-stale-', `stale-${nonce}`)
    mkdirSync(stale.home, { recursive: true })
    writeFileSync(
      restoreLockPath(stale.root),
      JSON.stringify({ pid: 999999, restoreId: 'dead', startedAt: Date.now() }),
    )
    const staleRestored = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: stale.root,
      provider: stale.provider,
      now,
    })
    expect(staleRestored.sessions).toEqual([sessionId])

    // R11 密钥不可用/锁定：不创建目标，解锁后可重试
    const locked = freshTarget('nioma-r23-lock-key-', `key-${nonce}`)
    locked.keyring.setMode('locked')
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: PASSPHRASE,
          rootDir: locked.root,
          provider: locked.provider,
          now,
        }),
      'KEY_UNAVAILABLE',
    )
    expect(existsSync(locked.root)).toBe(false)
    locked.keyring.setMode('available')
    const unlocked = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase: PASSPHRASE,
      rootDir: locked.root,
      provider: locked.provider,
      now,
    })
    expect(unlocked.sessions).toEqual([sessionId])

    // R10 EACCES：父目录不可写
    const deniedHome = tempDir('nioma-r23-lock-eacces-')
    const deniedRoot = join(deniedHome, 'encrypted-experiment')
    const deniedProvider = new FileKeyProvider({
      dataDir: join(deniedRoot, 'keys'),
      keyring: new MockSystemKeyring(`eacces-${nonce}`, randomBytes(32)),
      namespace: 'experiment',
    })
    setFixtureMode(deniedHome, 0o500)
    try {
      expectBackupError(
        () =>
          restoreExperimentRecoveryArchive({
            archiveFile: archive,
            passphrase: PASSPHRASE,
            rootDir: deniedRoot,
            provider: deniedProvider,
            now,
          }),
        'RESTORE_IO_FAILED',
      )
    } finally {
      setFixtureMode(deniedHome, 0o700)
    }
    expect(existsSync(deniedRoot)).toBe(false)

    // R14 恢复期间目标目录出现其他用户数据：拒绝提交且不删除用户数据
    const racing = freshTarget('nioma-r23-lock-race-', `race-${nonce}`)
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: PASSPHRASE,
          rootDir: racing.root,
          provider: racing.provider,
          now,
          hooks: {
            onStep(step) {
              if (step === 'before-commit') {
                mkdirSync(racing.root, { recursive: true })
                writeFileSync(join(racing.root, 'user-data.txt'), 'do-not-delete')
              }
            },
          },
        }),
      'RESTORE_CONFLICT',
    )
    expect(readFileSync(join(racing.root, 'user-data.txt'), 'utf8')).toBe('do-not-delete')
    expect(readdirSync(racing.root)).toEqual(['user-data.txt'])
    expect(cleanupOrphanStagingDirs(racing.root)).toBeDefined()

    // 已有数据的目标直接拒绝且不删除
    const existing = freshTarget('nioma-r23-lock-existing-', `exist-${nonce}`)
    mkdirSync(existing.root, { recursive: true })
    writeFileSync(join(existing.root, 'mine.txt'), 'keep')
    expectBackupError(
      () =>
        restoreExperimentRecoveryArchive({
          archiveFile: archive,
          passphrase: PASSPHRASE,
          rootDir: existing.root,
          provider: existing.provider,
          now,
        }),
      'RESTORE_CONFLICT',
    )
    expect(readFileSync(join(existing.root, 'mine.txt'), 'utf8')).toBe('keep')
  })

  it('crash semantics: child process forced exit at each restore stage never yields a healthy half-install', () => {
    const nonce = randomBytes(4).toString('hex')
    const rootKey = randomBytes(32)
    const installA = createInstall('nioma-r23-crash-a-', `crash-${nonce}`, rootKey)
    const { sessionId } = seedProject(installA, nonce)
    const service = new AttachmentService(
      join(installA.home, 'sessions'),
      undefined,
      installA.bundle.attachmentsPersistence,
    )
    service.createText(sessionId, `R23_CRASH_${nonce}`)
    new EncryptedPiTranscriptStore({
      rootDir: installA.root,
      provider: installA.provider,
      now,
    }).writeNewTranscript(
      sessionId,
      { type: 'session', id: sessionId, cwd: '/tmp/crash' } as never,
      [{ type: 'message', id: 'c1', parentId: null, content: 'hi' }] as never,
    )
    const { archive } = exportArchive(installA, nonce)
    try {
      installA.bundle.storage.close?.()
    } catch {
      /* ignore */
    }

    const childScript = join(
      __dirname,
      '__fixtures__',
      'restore-crash-child.ts',
    )
    const bunBin = process.env.NIOMA_BUN_BIN ?? 'bun'
    const preCommitSteps = [
      'staging-created',
      'meta-written',
      'sessions-written',
      'attachments-written',
      'pi-transcripts-written',
      'verifying',
      'before-commit',
    ]
    for (const step of preCommitSteps) {
      const target = freshTarget(
        `nioma-r23-crash-${step}-`,
        `crash-${step}-${nonce}`,
        Buffer.from(rootKey),
      )
      const result = spawnSync(
        bunBin,
        ['run', childScript, archive, PASSPHRASE, target.root, step, rootKey.toString('hex')],
        { encoding: 'utf8', timeout: 60_000 },
      )
      expect(result.status).toBe(86)
      // 目标未被创建（或仍为空），不存在健康假象
      expect(existsSync(target.root)).toBe(false)
      const inspection = inspectExperimentRestoreState(target.root)
      expect(inspection.target).toBe('absent')
      expect(inspection.stagingDirs.length).toBeGreaterThan(0)
      expect(hasIncompleteRestore(target.root)).toBe(false)
      // 重试：清孤儿 staging 后恢复成功
      const retried = restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: PASSPHRASE,
        rootDir: target.root,
        provider: target.provider,
        now,
      })
      expect(retried.sessions).toEqual([sessionId])
      expect(inspectExperimentRestoreState(target.root).stagingDirs).toEqual([])
      expect(inspectExperimentRestoreState(target.root).target).toBe('healthy')
    }

    // R8 提交后、清理前被终止：目标已提交但事务日志保留，视为已提交待清理而非损坏
    const committed = freshTarget(
      'nioma-r23-crash-committed-',
      `commit-${nonce}`,
      Buffer.from(rootKey),
    )
    const result = spawnSync(
      bunBin,
      [
        'run',
        childScript,
        archive,
        PASSPHRASE,
        committed.root,
        'after-commit-before-cleanup',
        rootKey.toString('hex'),
      ],
      { encoding: 'utf8', timeout: 60_000 },
    )
    expect(result.status).toBe(86)
    expect(existsSync(committed.root)).toBe(true)
    // 第二十四轮：发布后、最终验证前被终止不能视为健康安装（状态为 verification-pending）
    const inspection = inspectExperimentRestoreState(committed.root)
    expect(inspection.target).toBe('verification-pending')
    expect(hasIncompleteRestore(committed.root)).toBe(true)
    // 显式恢复路径：重新最终验证后变为健康（与崩溃子进程相同的系统钥匙串账户）
    const crashProvider = new FileKeyProvider({
      dataDir: join(committed.root, 'keys'),
      keyring: new MockSystemKeyring('r23-crash-account', Buffer.from(rootKey)),
      namespace: 'experiment',
    })
    const recovered = recoverCommittedRestore({
      rootDir: committed.root,
      provider: crashProvider,
      archiveFile: archive,
      passphrase: PASSPHRASE,
      now,
    })
    expect(recovered.recovered).toBe(true)
    expect(hasIncompleteRestore(committed.root)).toBe(false)
    const openBundle = createEncryptedExperimentStorage({
      rootDir: committed.root,
      provider: crashProvider,
      now,
    })
    expect(openBundle.taskPersistence.read(sessionId).kind).not.toBe('error')
    expect(finalizeCommittedRestoreJournal(committed.root, now)).toBe(false)
    expect(inspectExperimentRestoreState(committed.root).target).toBe('healthy')
    expect(existsSync(join(committed.root, 'state', 'restore-journal.json'))).toBe(false)
  }, 120_000)

  it('audit: damaged session event lines are detected by strict reader instead of silently skipped', () => {
    const dir = tempDir('nioma-r23-events-')
    const log = new SessionLog(dir)
    const sessionId = 'damaged-session'
    mkdirSync(join(dir, sessionId), { recursive: true })
    writeFileSync(
      join(dir, sessionId, 'events.jsonl'),
      `${JSON.stringify({ type: 'turn/start', turnId: 't1' })}\n{broken-json\n`,
      'utf8',
    )
    const strict = log.readRawEventsStrict(sessionId)
    expect(strict.kind).toBe('damaged')
    if (strict.kind === 'damaged') {
      expect(strict.damagedLines).toEqual([2])
    }
    expect(log.readRawEventsStrict('missing-session').kind).toBe('missing')

    // 加密业务文档损坏时导出必须显式失败（不静默当作缺失）
    const nonce = randomBytes(4).toString('hex')
    const installA = createInstall('nioma-r23-corrupt-a-', `corrupt-${nonce}`)
    const { sessionId: sid } = seedProject(installA, nonce)
    installA.bundle.taskStoreFactory().plan(sid, ['task'])
    const taskFile = join(installA.root, 'tasks', `${sid}.json.enc`)
    expect(existsSync(taskFile)).toBe(true)
    writeFileSync(taskFile, '{"v":1,"alg":"aes-256-gcm","iv":"AAAA","tag":"AAAA","ct":"AAAA"}\n')
    expectBackupError(
      () =>
        exportExperimentRecoveryArchive({
          rootDir: installA.root,
          provider: installA.provider,
          outputFile: join(installA.home, 'corrupt.niomabak'),
          passphrase: PASSPHRASE,
          now,
        }),
      'INTEGRITY_FAILED',
    )
  })
})
