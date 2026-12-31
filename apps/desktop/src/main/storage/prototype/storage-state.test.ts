import { setFixtureMode } from '../../test-permissions'
import { randomBytes } from 'node:crypto'
import {
  mkdirSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3-multiple-ciphers'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionLog } from '../../services/session-log'
import { ProjectSessionStore } from '../../services/project-session-store'
import { SearchIndexEngine, type SqliteDriver, type SqliteDatabase } from '../../services/search-index/engine'
import { TEST_KEY, TEST_KEY_ID } from '../../services/search-index/test-fixtures'
import { EncryptedAppendLog } from './encrypted-append-store'
import { EncryptedSessionLogStorage, SessionStorageError } from './encrypted-session-log-storage'
import { EncryptedStore } from './encrypted-store'
import { FileKeyProvider, MockSystemKeyring } from './key-provider'

/**
 * S1–S14：加密会话存储读状态模型、缺失日志恢复语义与搜索索引保留。
 */

const tempDirs: string[] = []
const restores: Array<() => void> = []
function tempDir(prefix = 'nioma-state-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const restore of restores.splice(0).reverse()) {
    try {
      restore()
    } catch {
      /* ignore */
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

interface Fx {
  dir: string
  sessionsDir: string
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  storage: EncryptedSessionLogStorage
  log: SessionLog
}
function fixture(prefix = 'nioma-state-'): Fx {
  const dir = tempDir(prefix)
  const sessionsDir = join(dir, 'sessions')
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring('state-acct', rootKey)
  const provider = new FileKeyProvider({ dataDir: dir, keyring })
  const storage = new EncryptedSessionLogStorage({ rootDir: sessionsDir, provider })
  const log = new SessionLog(sessionsDir, storage)
  return { dir, sessionsDir, keyring, provider, storage, log }
}
function eventsPath(fx: Fx, sessionId: string): string {
  return join(fx.sessionsDir, sessionId, 'events.append.enc')
}
function seedSession(fx: Fx, sessionId: string, turns = 2): void {
  for (let i = 0; i < turns; i += 1) {
    const turnId = `t${i + 1}`
    fx.log.appendTurnStart(sessionId, turnId, `问题 ${turnId}`)
    fx.log.appendTurnEnd(sessionId, {
      id: turnId,
      text: `回答 ${turnId} ALPHA_STATE`,
      status: 'done',
      changes: [],
    })
  }
}

describe('S1–S5 空会话、缺失日志、不可访问与密钥不可用', () => {
  it('S1 真正的新会话合法为空；读取与分页都不报错', () => {
    const fx = fixture()
    expect(fx.storage.getSessionHealth('brand-new').state).toBe('fresh')
    expect(fx.storage.readTextResult('brand-new').state).toBe('fresh')
    expect(fx.storage.readText('brand-new')).toBeNull()
    expect(fx.log.readSession('brand-new').turns).toEqual([])
    const page = fx.log.readRecentTurns('brand-new', 10)
    expect(page.turns).toEqual([])
    expect(page.hasMore).toBe(false)
  })

  it('S2 合法空加密日志（仅创建文件 / 仅 header）与真实空视图一致', () => {
    const fx = fixture()
    const file = eventsPath(fx, 'empty-created')
    const raw = EncryptedAppendLog.open({
      filePath: file,
      sessionId: 'empty-created',
      provider: fx.provider,
      create: true,
    })
    raw.close()
    expect(fx.storage.readTextResult('empty-created').state).toBe('empty')
    expect(fx.log.readSession('empty-created').turns).toEqual([])
    // 只有 header 的日志同样返回空轮次而非缺失错误。
    fx.log.appendTurnStart('header-only', 't1', 'x')
    fx.storage.close()
    const f2 = fixture()
    const f2Storage = f2.storage
    const raw2 = EncryptedAppendLog.open({
      filePath: eventsPath(f2, 'h'),
      sessionId: 'h',
      provider: f2.provider,
      create: true,
    })
    raw2.append({ type: 'session/header', formatVersion: 1, createdAt: Date.now() })
    raw2.close()
    expect(f2Storage.readTextResult('h').state).toBe('available')
    expect(f2Storage.getSessionHealth('h').recordCount).toBe(1)
  })

  it('S3 已有会话日志缺失：明确 missing，SessionLog 不返回空会话，追加不重建空日志', () => {
    const fx = fixture()
    seedSession(fx, 's3', 2)
    fx.storage.close()
    rmSync(eventsPath(fx, 's3'))
    const result = fx.storage.readTextResult('s3')
    expect(result.state).toBe('missing')
    expect(result.error?.code).toBe('SESSION_LOG_MISSING')
    expect(result.error?.recoveryRequired).toBe(true)
    expect(() => fx.storage.readText('s3')).toThrowError(
      expect.objectContaining({ code: 'SESSION_LOG_MISSING' }),
    )
    expect(() => fx.log.readSession('s3')).toThrowError(
      expect.objectContaining({ code: 'SESSION_LOG_MISSING' }),
    )
    expect(() => fx.storage.appendEvent('s3', { type: 'turn/start', turnId: 'x', input: 'y', at: 1 })).toThrowError(
      SessionStorageError,
    )
    expect(existsSync(eventsPath(fx, 's3'))).toBe(false)
  })

  it('S4 已有日志不可访问：报告 unavailable，不误判不存在/空，也不覆盖', () => {
    const fx = fixture()
    seedSession(fx, 's4', 1)
    fx.storage.close()
    const before = statSync(eventsPath(fx, 's4')).size
    setFixtureMode(eventsPath(fx, 's4'), 0o000)
    restores.push(() => setFixtureMode(eventsPath(fx, 's4'), 0o600))
    const result = fx.storage.readTextResult('s4')
    expect(result.state).toBe('unavailable')
    expect(result.error?.code).not.toBe('SESSION_LOG_MISSING')
    expect(() => fx.log.readSession('s4')).toThrowError(SessionStorageError)
    expect(() => fx.storage.appendEvent('s4', { type: 'turn/start', turnId: 'x', input: 'y', at: 1 })).toThrowError(
      SessionStorageError,
    )
    expect(statSync(eventsPath(fx, 's4')).size).toBe(before)
    setFixtureMode(eventsPath(fx, 's4'), 0o600)
    expect(fx.storage.getSessionHealth('s4').state).toBe('available')
  })

  it('S5 密钥暂不可用：报告 locked、不初始化新空日志、解锁后数据完整', () => {
    const fx = fixture()
    seedSession(fx, 's5', 1)
    fx.storage.close()
    const before = readFileSync(eventsPath(fx, 's5'))
    const registryBefore = readFileSync(join(fx.dir, 'prototype-keys.json'), 'utf8')
    fx.keyring.setMode('locked')
    restores.push(() => fx.keyring.setMode('available'))
    const result = fx.storage.readTextResult('s5')
    expect(result.state).toBe('locked')
    expect(result.error?.code).toBe('KEY_UNAVAILABLE')
    expect(result.error?.retryable).toBe(true)
    expect(() => fx.log.readSession('s5')).toThrowError(
      expect.objectContaining({ code: 'KEY_UNAVAILABLE' }),
    )
    // 新会话在密钥不可用时不得创建空日志文件。
    expect(() =>
      fx.storage.appendEvent('new-under-lock', { type: 'turn/start', turnId: 't1', input: 'x', at: 1 }),
    ).toThrowError(expect.objectContaining({ code: 'KEY_UNAVAILABLE' }))
    expect(existsSync(eventsPath(fx, 'new-under-lock'))).toBe(false)
    expect(readFileSync(join(fx.dir, 'prototype-keys.json'), 'utf8')).toBe(registryBefore)
    fx.keyring.setMode('available')
    expect(fx.storage.getSessionHealth('s5').state).toBe('available')
    expect(readFileSync(eventsPath(fx, 's5')).equals(before)).toBe(true)
  })
})

describe('S6–S11 损坏、尾部不完整、格式、generation 与恢复后重开', () => {
  it('S6 加密日志损坏：报告 corrupted/INTEGRITY_FAILED，拒绝读取并在追加时明确失败', () => {
    const fx = fixture()
    seedSession(fx, 's6', 2)
    fx.storage.close()
    const file = eventsPath(fx, 's6')
    const raw = readFileSync(file)
    const headerEnd = raw.indexOf(0x0a) + 1
    const length = raw.readUInt32BE(headerEnd)
    // 翻转第一帧密文中的一字节（认证失败）。
    const offset = headerEnd + 4 + Math.floor(length / 2)
    raw[offset] = raw[offset]! ^ 0xff
    writeFileSync(file, raw)
    const before = raw.length
    const result = fx.storage.readTextResult('s6')
    expect(result.state).toBe('corrupted')
    expect(result.error?.code).toBe('INTEGRITY_FAILED')
    expect(result.error?.recoveryRequired).toBe(true)
    expect(() => fx.log.readSession('s6')).toThrowError(expect.objectContaining({ code: 'INTEGRITY_FAILED' }))
    expect(() => fx.storage.appendEvent('s6', { type: 'turn/start', turnId: 'x', input: 'y', at: 1 })).toThrowError(
      expect.objectContaining({ code: 'INTEGRITY_FAILED' }),
    )
    expect(statSync(file).size).toBe(before)
  })

  it('S7 尾部记录不完整：报告 incomplete，不静默丢弃尾部，后续追加被拒绝', () => {
    const fx = fixture()
    seedSession(fx, 's7', 1)
    fx.storage.close()
    const file = eventsPath(fx, 's7')
    const raw = readFileSync(file)
    const tail = Buffer.alloc(12, 0x7b)
    tail.writeUInt32BE(2048, 0)
    writeFileSync(file, Buffer.concat([raw, tail]))
    const size = statSync(file).size
    const result = fx.storage.readTextResult('s7')
    expect(result.state).toBe('incomplete')
    expect(result.error?.code).toBe('INCOMPLETE_TAIL')
    expect(result.error?.recoveryRequired).toBe(true)
    expect(() => fx.storage.appendEvent('s7', { type: 'turn/start', turnId: 'x', input: 'y', at: 1 })).toThrowError(
      expect.objectContaining({ code: 'INCOMPLETE_TAIL' }),
    )
    expect(statSync(file).size).toBe(size)
  })

  it('S8 格式版本不支持：明确报告 format-unsupported，不迁移也不初始化空日志', () => {
    const fx = fixture()
    seedSession(fx, 's8', 1)
    fx.storage.close()
    const file = eventsPath(fx, 's8')
    const text = readFileSync(file, 'utf8')
    writeFileSync(file, text.replace('"v":1', '"v":999'))
    const result = fx.storage.readTextResult('s8')
    expect(result.state).toBe('format-unsupported')
    expect(result.error?.code).toBe('FORMAT_UNSUPPORTED')
    expect(() => fx.storage.appendEvent('s8', { type: 'turn/start', turnId: 'x', input: 'y', at: 1 })).toThrowError(
      expect.objectContaining({ code: 'FORMAT_UNSUPPORTED' }),
    )
  })

  it('S9 会话元数据/generation 标记存在但日志缺失：不当作新会话', () => {
    const fx = fixture()
    seedSession(fx, 's9', 2)
    fx.storage.close()
    // 整目录删除（模拟 generation/日志丢失）：generation 标记仍证明该会话存在过。
    rmSync(join(fx.sessionsDir, 's9'), { recursive: true, force: true })
    const health = fx.storage.getSessionHealth('s9')
    expect(health.state).toBe('missing')
    expect(() => fx.log.readSession('s9')).toThrowError(
      expect.objectContaining({ code: 'SESSION_LOG_MISSING' }),
    )
    // 项目元数据存在同样不能把缺失日志解释为空会话。
    const store = new ProjectSessionStore(join(fx.dir, 'projects.json'))
    mkdirSync(join(fx.dir, 'p'), { recursive: true })
    const project = store.createProject({ name: 'P', root: join(fx.dir, 'p') })
    store.createSession({ projectId: project.id, id: 's9', title: 'x', channelId: '', modelId: '', mode: 'agent' })
    expect(store.getSession('s9')?.id).toBe('s9')
    expect(() => fx.log.readSession('s9')).toThrowError(SessionStorageError)
  })

  it('S10 读取失败后尝试追加：不自动创建空日志覆盖恢复路径（missing/corrupt/incomplete）', () => {
    const fx = fixture()
    seedSession(fx, 's10', 1)
    fx.storage.close()
    const file = eventsPath(fx, 's10')
    copyFileSync(file, `${file}.bak`)
    rmSync(file)
    expect(fx.storage.readTextResult('s10').state).toBe('missing')
    expect(() => fx.storage.appendEvent('s10', { type: 'turn/start', turnId: 't', input: 'i', at: 1 })).toThrowError(
      SessionStorageError,
    )
    expect(existsSync(file)).toBe(false)
    // 恢复原始文件后重新打开仍完整。
    copyFileSync(`${file}.bak`, file)
    expect(fx.storage.getSessionHealth('s10').state).toBe('available')
    expect(fx.log.readSession('s10').turns).toHaveLength(1)
  })

  it('S11 恢复文件后重新打开（含显式修复尾部）可继续安全追加', () => {
    const fx = fixture()
    seedSession(fx, 's11', 2)
    fx.storage.close()
    const file = eventsPath(fx, 's11')
    const raw = readFileSync(file)
    const tail = Buffer.alloc(10, 0x7b)
    tail.writeUInt32BE(2048, 0)
    writeFileSync(file, Buffer.concat([raw, tail]))
    expect(fx.storage.readTextResult('s11').state).toBe('incomplete')
    // 显式修复：只截断残缺尾部，保留完整记录。
    const repairLog = EncryptedAppendLog.open({
      filePath: file,
      sessionId: 's11',
      provider: fx.provider,
      create: false,
    })
    expect(repairLog.info.incompleteTail).toBeDefined()
    repairLog.repairIncompleteTail()
    repairLog.close()
    expect(fx.storage.readTextResult('s11').state).toBe('available')
    expect(fx.log.readSession('s11').turns).toHaveLength(2)
    fx.log.appendTurnStart('s11', 't3', '恢复后继续')
    fx.log.appendTurnEnd('s11', { id: 't3', text: '继续成功', status: 'done', changes: [] })
    expect(fx.log.readSession('s11').turns.map((t) => t.id)).toEqual(['t1', 't2', 't3'])
  })
})

describe('S12–S14 搜索索引瞬时失败保留与恢复，项目元数据加载失败', () => {
  function setupSearch(fx: Fx, sessionId: string) {
    const dbPath = join(fx.dir, 'index', 'index.db')
    const dbRef: { db: SqliteDatabase | null } = { db: null }
    const driver: SqliteDriver = (filename) => {
      const db = new Database(filename) as unknown as SqliteDatabase
      dbRef.db = db
      return db
    }
    const engine = new SearchIndexEngine({
      dbPath,
      sessionsDir: fx.sessionsDir,
      ledgerPath: join(fx.dir, 'usage-ledger.jsonl'),
      key: TEST_KEY,
      keyId: TEST_KEY_ID,
      driver,
      sessionSource: fx.storage.createSearchSessionSource(),
    })
    return { engine, dbRef }
  }
  function drain(engine: SearchIndexEngine): void {
    let guard = 0
    while (engine.processPendingBatch()) {
      guard += 1
      if (guard > 1000) throw new Error('drain loop')
    }
  }
  function descriptors(sessionId: string) {
    return [{ id: sessionId, title: 'S', projectId: 'p', mode: 'agent' as const }]
  }

  it('S12 索引重建期间文件暂时不可用：保留已有有效索引，不删除全部文档', () => {
    const fx = fixture()
    seedSession(fx, 's12', 2)
    const { engine, dbRef } = setupSearch(fx, 's12')
    engine.syncSessions(['s12'])
    drain(engine)
    const countDocs = (): number =>
      Number(
        (dbRef.db!.prepare('SELECT COUNT(*) AS n FROM session_docs WHERE session_id = ?').get('s12') as { n: number })
          .n,
      )
    expect(countDocs()).toBeGreaterThan(0)
    const before = countDocs()
    // 文件暂时不可读（权限变化）后触发重建。
    setFixtureMode(eventsPath(fx, 's12'), 0o000)
    restores.push(() => {
      try {
        setFixtureMode(eventsPath(fx, 's12'), 0o600)
      } catch {
        /* ignore */
      }
    })
    fx.storage.close()
    engine.touch(['s12'])
    drain(engine)
    expect(countDocs()).toBe(before)
    // 恢复权限后重新索引并恢复正常搜索。
    setFixtureMode(eventsPath(fx, 's12'), 0o600)
    engine.touch(['s12'])
    drain(engine)
    const hits = engine.query({ query: 'ALPHA_STATE', sessions: descriptors('s12') })
    expect(hits.hits.length).toBeGreaterThan(0)
    engine.close()
  })

  it('S13 加密项目元数据加载失败：进入 corrupt 健康态、不返回可写空存储、不覆盖密文', () => {
    const fx = fixture()
    fx.provider.getOrCreateKey('session-events')
    const metaStore = new EncryptedStore({ dir: join(fx.dir, 'meta'), provider: fx.provider, purpose: 'session-events' })
    const persistence = {
      read: () => metaStore.readFileOrNull('projects.json.enc')?.toString('utf8') ?? null,
      write: (text: string) => metaStore.writeFile('projects.json.enc', Buffer.from(text, 'utf8')),
    }
    const store = new ProjectSessionStore(join(fx.dir, 'projects.json'), { persistence })
    mkdirSync(join(fx.dir, 'proj'), { recursive: true })
    const project = store.createProject({ name: '项目', root: join(fx.dir, 'proj') })
    store.createSession({ projectId: project.id, id: 's13', title: '元数据会话', channelId: '', modelId: '', mode: 'agent' })
    const metaPath = join(fx.dir, 'meta', 'projects.json.enc')
    const before = readFileSync(metaPath)
    fx.keyring.setMode('locked')
    restores.push(() => fx.keyring.setMode('available'))
    const broken = new ProjectSessionStore(join(fx.dir, 'projects.json'), { persistence })
    const status = broken.getRecoveryStatus()
    // 第十九轮：密钥不可用有独立于 corrupt 的可重试只读状态（仍绝不返回可写空存储）。
    expect(status.health).toBe('unavailable')
    expect(status.retryable).toBe(true)
    expect(status.readOnly).toBe(true)
    expect(status.message).toContain('钥匙串')
    expect(broken.listAllSessions()).toEqual([])
    mkdirSync(join(fx.dir, 'x'), { recursive: true })
    expect(() =>
      broken.createProject({ name: '不应写入', root: join(fx.dir, 'x') }),
    ).toThrowError(/只读|损坏/)
    expect(readFileSync(metaPath).equals(before)).toBe(true)
  })

  it('S14 搜索读取失败后数据恢复：旧索引保留且恢复后可重新命中', () => {
    const fx = fixture()
    seedSession(fx, 's14', 3)
    const { engine } = setupSearch(fx, 's14')
    engine.syncSessions(['s14'])
    drain(engine)
    const initial = engine.query({ query: 'ALPHA_STATE', sessions: descriptors('s14') })
    expect(initial.hits.length).toBeGreaterThan(0)
    fx.keyring.setMode('locked')
    restores.push(() => fx.keyring.setMode('available'))
    fx.storage.close()
    engine.touch(['s14'])
    drain(engine)
    // 密钥不可用期间查询不崩溃，不返回伪造命中。
    const lockedQuery = engine.query({ query: 'ALPHA_STATE', sessions: descriptors('s14') })
    expect(lockedQuery.hits).toEqual([])
    fx.keyring.setMode('available')
    engine.touch(['s14'])
    drain(engine)
    const recovered = engine.query({ query: 'ALPHA_STATE', sessions: descriptors('s14') })
    expect(recovered.hits.length).toBe(initial.hits.length)
    engine.close()
  })
})
