import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BackupError, readEncryptedArchive } from './prototype/backup'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { createEncryptedExperimentStorage } from './encrypted-experiment'
import { AttachmentService } from '../services/attachment-service'
import { UiPrefsStore } from '../services/ui-prefs-store'
import {
  exportExperimentRecoveryArchive,
  restoreExperimentRecoveryArchive,
} from './experiment-recovery'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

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

describe('round22 encrypted experiment cross-install recovery prototype', () => {
  it('exports passphrase archive, restores to new install/new keyring, continues reads+writes, and rejects wrong/corrupt/conflict', () => {
    const nonce = randomBytes(4).toString('hex')
    const markers = {
      project: `R22_REC_PROJECT_${nonce}`,
      session: `R22_REC_SESSION_${nonce}`,
      task: `R22_REC_TASK_${nonce}`,
      analysis: `R22_REC_ANALYSIS_${nonce}`,
      shell: `R22_REC_SHELL_${nonce}`,
      todo: `R22_REC_TODO_${nonce}`,
      schedule: `R22_REC_SCHEDULE_${nonce}`,
      attachment: `R22_REC_ATTACH_${nonce}`,
      event: `R22_REC_EVENT_${nonce}`,
      reference: `R22_REC_REF_${nonce}`,
      ui: `R22_REC_UI_${nonce}`,
    }
    const allMarkers = Object.values(markers)
    const homeA = tempDir('nioma-r22-rec-a-')
    const rootA = join(homeA, 'encrypted-experiment')
    const projectRoot = tempDir('nioma-r22-rec-project-')
    const keyringA = new MockSystemKeyring('rec-acct-a', randomBytes(32))
    const providerA = new FileKeyProvider({
      dataDir: join(rootA, 'keys'),
      keyring: keyringA,
      namespace: 'experiment',
    })
    const now = () => 1_700_000_000_000
    createInitialStorageState({ rootDir: rootA, installationId: providerA.instanceId, now })
    const bundleA = createEncryptedExperimentStorage({ rootDir: rootA, provider: providerA, now })

    const seededStore = bundleA.projectStoreFactory(homeA)
    const project = seededStore.createProject({ name: markers.project, root: projectRoot })
    const session = seededStore.createSession({
      projectId: project.id,
      id: 'rec-session',
      title: markers.session,
      channelId: '',
      modelId: '',
      mode: 'agent',
    })
    bundleA.taskStoreFactory().plan(session.id, [markers.task])
    bundleA.analysisPersistence.write({
      sessionId: session.id,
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
    bundleA.shellHistoryPersistence.write(session.id, {
      sessionId: session.id,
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
    bundleA.todoStoreFactory().add(project.id, markers.todo)
    bundleA.scheduleStoreFactory().create({
      title: markers.schedule,
      projectId: project.id,
      prompt: markers.schedule,
      kind: 'interval',
      intervalMinutes: 5,
    })
    const attachmentService = new AttachmentService(
      join(homeA, 'sessions'),
      undefined,
      bundleA.attachmentsPersistence,
    )
    const attachment = attachmentService.createText(session.id, markers.attachment)
    bundleA.sessionLog.appendRawEvents(session.id, [
      { type: 'turn/start', sessionId: session.id, turnId: 'turn-1', at: 1 },
      { type: 'turn/end', sessionId: session.id, turnId: 'turn-1', at: 2, text: markers.event },
    ])
    bundleA.referenceStorage.writeJson(`${session.id}.json`, {
      version: 1,
      items: [{ id: 'ref-1', path: `/tmp/${markers.reference}`, name: 'ref', kind: 'file', createdAt: 1 }],
    })
    new UiPrefsStore(join(homeA, 'ui.json'), bundleA.uiPrefsStorage).setComposerDraft(
      'new:general',
      markers.ui,
    )

    // 导出前扫描源目录无明文
    expect(scan(rootA, allMarkers)).toEqual([])

    const archive = join(homeA, 'recovery.niomabak')
    const passphrase = 'r22-recovery-passphrase'
    const exported = exportExperimentRecoveryArchive({
      rootDir: rootA,
      provider: providerA,
      outputFile: archive,
      passphrase,
      now,
    })
    expect(exported.sessions).toContain(session.id)
    // 归档材料不含源安装密钥/状态，且不含业务明文（口令加密）
    const inspected = readEncryptedArchive(archive, passphrase)
    expect(Object.keys(inspected.files).some((path) => path.startsWith('keys/') || path.startsWith('state/'))).toBe(false)
    expect(scan(homeA, allMarkers)).toEqual([])
    try {
      bundleA.storage.close?.()
    } catch {
      /* ignore */
    }

    // 新临时 home + 全新 MockKeyring/安装身份
    const homeB = tempDir('nioma-r22-rec-b-')
    const rootB = join(homeB, 'encrypted-experiment')
    const keyringB = new MockSystemKeyring('rec-acct-b', randomBytes(32))
    const providerB = new FileKeyProvider({
      dataDir: join(rootB, 'keys'),
      keyring: keyringB,
      namespace: 'experiment',
    })
    const restored = restoreExperimentRecoveryArchive({
      archiveFile: archive,
      passphrase,
      rootDir: rootB,
      provider: providerB,
      now,
    })
    expect(restored.sessions).toContain(session.id)
    expect(providerB.instanceId).not.toBe(providerA.instanceId)

    const bundleB = createEncryptedExperimentStorage({ rootDir: rootB, provider: providerB, now })
    expect(bundleB.taskStoreFactory().list(session.id)[0]?.text).toBe(markers.task)
    expect(bundleB.analysisPersistence.read(session.id)).toMatchObject({ kind: 'ok' })
    expect(
      (bundleB.analysisPersistence.read(session.id) as { kind: 'ok'; state: { requirement: string } }).state.requirement,
    ).toBe(markers.analysis)
    expect(bundleB.shellHistoryPersistence.read(session.id)).toMatchObject({ kind: 'ok' })
    expect(bundleB.todoStoreFactory().list(project.id).some((i) => i.text === markers.todo)).toBe(true)
    expect(bundleB.scheduleStoreFactory().list().some((s) => s.prompt === markers.schedule)).toBe(true)
    const restoredAttachments = new AttachmentService(
      join(homeB, 'sessions'),
      undefined,
      bundleB.attachmentsPersistence,
    )
    expect(restoredAttachments.readContent(session.id, attachment.id).data.toString()).toBe(markers.attachment)
    const events = bundleB.sessionLog.readRawEvents(session.id) ?? []
    expect(JSON.stringify(events)).toContain(markers.event)
    expect(JSON.stringify(bundleB.referenceStorage.readJson(`${session.id}.json`))).toContain(markers.reference)
    expect(
      new UiPrefsStore(join(homeB, 'ui.json'), bundleB.uiPrefsStorage).get().composerDrafts?.['new:general'],
    ).toBe(markers.ui)
    expect(scan(rootB, allMarkers)).toEqual([])

    // 恢复后的新环境继续读写
    const next = bundleB.taskStoreFactory().plan(session.id, [`${markers.task} 追加步骤`])
    expect(next.some((i) => i.text.includes('追加步骤'))).toBe(true)
    bundleB.todoStoreFactory().add(project.id, `${markers.todo} 追加`)
    const reread = createEncryptedExperimentStorage({ rootDir: rootB, provider: providerB, now })
    expect(reread.taskStoreFactory().list(session.id).some((i) => i.text.includes('追加步骤'))).toBe(true)

    // 错误口令拒绝，目标不创建
    const homeWrong = tempDir('nioma-r22-rec-wrong-')
    const rootWrong = join(homeWrong, 'encrypted-experiment')
    const providerWrong = new FileKeyProvider({
      dataDir: join(rootWrong, 'keys'),
      keyring: new MockSystemKeyring('rec-acct-w', randomBytes(32)),
      namespace: 'experiment',
    })
    expect(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase: 'wrong-passphrase-123',
        rootDir: rootWrong,
        provider: providerWrong,
        now,
      }),
    ).toThrow(BackupError)
    expect(existsSync(rootWrong)).toBe(false)

    // 损坏备份拒绝，目标不创建
    const corruptArchive = join(homeA, 'corrupt.niomabak')
    const raw = JSON.parse(readFileSync(archive, 'utf8')) as { ciphertext: string }
    raw.ciphertext = Buffer.from('C'.repeat(32)).toString('base64')
    writeFileSync(corruptArchive, JSON.stringify(raw))
    const homeCorrupt = tempDir('nioma-r22-rec-corrupt-')
    const rootCorrupt = join(homeCorrupt, 'encrypted-experiment')
    const providerCorrupt = new FileKeyProvider({
      dataDir: join(rootCorrupt, 'keys'),
      keyring: new MockSystemKeyring('rec-acct-c', randomBytes(32)),
      namespace: 'experiment',
    })
    expect(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: corruptArchive,
        passphrase,
        rootDir: rootCorrupt,
        provider: providerCorrupt,
        now,
      }),
    ).toThrow(BackupError)
    expect(existsSync(rootCorrupt)).toBe(false)

    // 已有数据的安装拒绝覆盖，原数据不变
    const taskBefore = JSON.stringify(bundleB.taskStoreFactory().list(session.id))
    expect(() =>
      restoreExperimentRecoveryArchive({
        archiveFile: archive,
        passphrase,
        rootDir: rootB,
        provider: providerB,
        now,
      }),
    ).toThrow(BackupError)
    expect(JSON.stringify(bundleB.taskStoreFactory().list(session.id))).toBe(taskBefore)
  })
})
