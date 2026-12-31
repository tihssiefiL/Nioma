import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { AttachmentService } from '../../services/attachment-service'
import { MemoryStore } from '../../services/memory-store'
import { ProjectSessionStore } from '../../services/project-session-store'
import { ProjectTodoStore } from '../../services/project-todo-store'
import { SessionLog } from '../../services/session-log'
import { SessionTaskStore } from '../../services/session-task-store'
import { UiPrefsStore } from '../../services/ui-prefs-store'
import { UsageLedger } from '../../services/usage-ledger'

/**
 * 明文副本覆盖验证（M9 第一阶段）：用合成标记走一遍现有未改造的存储服务写入，
 * 扫描应用控制的持久化文件，记录测试标记仍以明文出现在哪些文件里。
 *
 * 这是「加密原型尚未接入生产路径」的客观证据：仅加密 SQLite 索引不能覆盖
 * 会话日志、项目/会话元数据、长期记忆、任务、附件与偏好等主要用户内容。
 * 只使用隔离临时目录与合成标记，不读取任何真实用户数据。
 */

const MARKER = 'MARKER_PLAINTEXT_9f3c7a'

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-plaintext-coverage-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function scanForMarker(root: string, marker: string): string[] {
  const hits: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) {
        const data = readFileSync(full)
        if (data.includes(Buffer.from(marker, 'utf8'))) hits.push(relative(root, full).replaceAll('\\', '/'))
      }
    }
  }
  walk(root)
  return hits.sort()
}

describe('加密覆盖范围：现有存储服务的明文副本（合成标记追踪）', () => {
  it('正常业务流程写入后，标记仍出现在哪些持久化文件（现状基线）', () => {
    const dataDir = tempDir()
    const sessionsDir = join(dataDir, 'sessions')
    mkdirSync(sessionsDir, { recursive: true })

    // 1. 项目/会话元数据
    const projectDir = join(dataDir, 'project-root')
    mkdirSync(projectDir, { recursive: true })
    const projects = new ProjectSessionStore(join(dataDir, 'projects.json'), { sessionsDir })
    const project = projects.createProject({ name: `项目 ${MARKER}`, root: projectDir })
    const session = projects.createSession({
      projectId: project.id,
      title: `会话 ${MARKER}`,
      channelId: 'ch',
      modelId: 'mock-model',
      id: 'sess-1',
    })

    // 2. 会话日志 + 思考过程（Markdown sidecar）
    const sessionLog = new SessionLog(sessionsDir)
    sessionLog.appendTurnStart(session.id, 'turn-1', `用户输入 ${MARKER}`)
    sessionLog.appendTurnEnd(session.id, {
      id: 'turn-1',
      text: `助手回复 ${MARKER}`,
      status: 'done',
      changes: [],
      thinking: `思考过程 ${MARKER}`,
    })

    // 3. 长期记忆
    const memory = new MemoryStore(join(dataDir, 'memory.json'))
    memory.add({ text: `长期记忆 ${MARKER}`, source: 'user' })

    // 4. 用量账本
    const ledger = new UsageLedger({
      ledgerPath: join(dataDir, 'usage-ledger.jsonl'),
      metaPath: join(dataDir, 'usage-ledger.meta.json'),
    })
    ledger.append({
      turnId: 'turn-1',
      sessionId: session.id,
      source: 'user',
      status: 'done',
      at: 1,
      input: 10,
      output: 20,
      cacheRead: 0,
      cacheWrite: 0,
    })

    // 5. 会话任务计划与项目待办
    const tasks = new SessionTaskStore(sessionsDir)
    tasks.plan(session.id, [`步骤 ${MARKER}`])
    const todos = new ProjectTodoStore(join(dataDir, 'todos.json'), sessionsDir)
    todos.add(undefined, `待办 ${MARKER}`)

    // 6. 界面偏好与草稿
    const prefs = new UiPrefsStore(join(dataDir, 'ui.json'))
    prefs.setComposerDraft('sess-1', `草稿 ${MARKER}`)

    // 7. 附件（粘贴文本 + 文件副本）
    const attachments = new AttachmentService(sessionsDir)
    attachments.createText(session.id, `粘贴附件 ${MARKER}`)

    const hits = scanForMarker(dataDir, MARKER)
    // 这组断言同时证明扫描覆盖了每个服务实际写入的文件（含会话目录与项目文件）。
    expect(ledger.exists()).toBe(true)
    // 现状：除搜索索引（派生且已加密）之外，主要用户内容文件全部为明文。
    const expectedPlaintext = [
      'projects.json',
      'sessions/sess-1/events.jsonl',
      'sessions/sess-1/thinking/turn-1.md',
      'memory.json',
      'sessions/sess-1/tasks.json',
      'todos.json',
      'ui.json',
    ]
    for (const rel of expectedPlaintext) {
      expect(hits, `缺少对 ${rel} 的明文覆盖记录`).toContain(rel)
    }
    // 附件正文副本在会话上传目录下以明文保存（attachments.json 只存元数据，不含正文）。
    expect(hits.some((rel) => rel.startsWith('sessions/sess-1/uploads/'))).toBe(true)
    // 截图/诊断类文件未在此流程产生；此断言仅确保扫描是真实有效的。
    expect(hits.length).toBeGreaterThanOrEqual(expectedPlaintext.length)
  })

  it('加密原型存储相同内容后，扫描不到任何明文标记（原型覆盖路径）', async () => {
    const { FileKeyProvider, MockSystemKeyring } = await import('./key-provider')
    const { EncryptedStore } = await import('./encrypted-store')
    const dataDir = tempDir()
    const provider = new FileKeyProvider({
      dataDir,
      keyring: new MockSystemKeyring('acct-coverage'),
    })
    provider.getOrCreateKey('storage')
    const store = new EncryptedStore({ dir: join(dataDir, 'encrypted'), provider })
    store.writeJson('projects.enc', { project: `项目 ${MARKER}`, session: `会话 ${MARKER}` })
    store.writeJsonl('sessions/sess-1/events.enc', [
      { type: 'turn/start', input: `用户输入 ${MARKER}` },
      { type: 'turn/end', text: `助手回复 ${MARKER}` },
    ])
    store.writeJson('memory.enc', { entries: [`长期记忆 ${MARKER}`] })
    store.writeFile('attachments/a.bin', Buffer.from(`附件 ${MARKER}`))
    expect(scanForMarker(join(dataDir, 'encrypted'), MARKER)).toEqual([])
    // 写出的确实是密文信封，并且只有密钥注册表携带包装后的密钥。
    const registry = readFileSync(join(dataDir, 'prototype-keys.json'), 'utf8')
    expect(registry).toContain('wrappedKey')
    expect(registry).not.toContain(MARKER)
    void writeFileSync
  })
})
