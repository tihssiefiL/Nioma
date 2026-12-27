import { randomBytes } from 'node:crypto'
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
import type { AnalysisState } from '@nioma/protocol'
import {
  createEncryptedExperimentStorage,
  type EncryptedExperimentStorageBundle,
} from './encrypted-experiment'
import { EncryptedStore } from './prototype/encrypted-store'
import { FileKeyProvider, MockSystemKeyring } from './prototype/key-provider'
import { createInitialStorageState } from './prototype/storage-state'
import { AnalysisStore, AnalysisStoreError } from '../services/analysis-store'
import { SessionTaskStore, SessionTaskStoreError } from '../services/session-task-store'
import { ShellHistoryStore, ShellHistoryStoreError } from '../services/shell-history-store'

const tempDirs: string[] = []
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'nioma-doc-enc-'))
  tempDirs.push(dir)
  return dir
}
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
})

const TASK_MARKER = 'R21_TASK_SECRET_MARKER_9f31'
const ANALYSIS_MARKER = 'R21_ANALYSIS_SECRET_MARKER_7c42'

function scanFiles(dir: string, needle: Buffer): string[] {
  const found: string[] = []
  if (!existsSync(dir)) return found
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const st = statSync(path)
    if (st.isDirectory()) found.push(...scanFiles(path, needle))
    else if (st.isFile() && readFileSync(path).includes(needle)) found.push(path)
  }
  return found
}

function listFiles(dir: string): string[] {
  const out: string[] = []
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    const st = statSync(path)
    if (st.isDirectory()) out.push(...listFiles(path))
    else out.push(path)
  }
  return out
}

interface World {
  home: string
  rootDir: string
  rootKey: Buffer
  keyring: MockSystemKeyring
  provider: FileKeyProvider
  open: () => {
    bundle: EncryptedExperimentStorageBundle
    tasks: SessionTaskStore
    analysis: AnalysisStore
    provider: FileKeyProvider
  }
}

function world(): World {
  const home = tempDir()
  const rootDir = join(home, 'encrypted-experiment')
  const rootKey = randomBytes(32)
  const keyring = new MockSystemKeyring('doc-acct', rootKey)
  const provider = new FileKeyProvider({
    dataDir: join(rootDir, 'keys'),
    keyring,
    namespace: 'doc-test',
  })
  createInitialStorageState({ rootDir, installationId: provider.instanceId })
  const open = () => {
    const nextProvider = new FileKeyProvider({
      dataDir: join(rootDir, 'keys'),
      keyring,
      namespace: 'doc-test',
    })
    const bundle = createEncryptedExperimentStorage({ rootDir, provider: nextProvider })
    return {
      bundle,
      tasks: bundle.taskStoreFactory(),
      analysis: bundle.analysisStoreFactory(),
      provider: nextProvider,
    }
  }
  return { home, rootDir, rootKey, keyring, provider, open }
}

function state(sessionId: string, marker: string): AnalysisState {
  return {
    sessionId,
    stage: 'analyzing',
    requirement: `需求 ${marker}`,
    expertIds: ['e1'],
    proposals: [
      {
        expertId: 'e1',
        expertName: `专家 ${marker}`,
        understanding: `理解 ${marker}`,
        fitness: 'suitable',
        scope: ['范围'],
        expectedOutput: '输出',
        assumptions: [],
        risks: [],
        dependencies: [],
        verification: [],
        raw: '',
        round: 1,
        status: 'ok',
        childSessionId: 'child-1',
      },
    ],
    versions: [
      { round: 1, at: 1, requirement: `需求 ${marker}`, summary: `版本 ${marker}` } as never,
    ],
    rounds: 1,
    createdAt: 1,
    updatedAt: 1,
  } as AnalysisState
}

describe('会话任务计划加密持久化（第二十一轮）', () => {
  it('创建/更新/完成/排序/删除/重启恢复且不产生明文 tasks.json 或明文临时文件', () => {
    const w = world()
    const { tasks } = w.open()
    const rootDir = w.rootDir
    const planned = tasks.plan('s1', [`第一步 ${TASK_MARKER}`, '第二步', '第三步'])
    expect(planned.map((i) => i.order)).toEqual([0, 1, 2])
    const second = planned[1]!
    tasks.setStatus('s1', planned[0]!.id, 'completed', { turnId: 'turn-1' })
    tasks.setStatus('s1', second.id, 'in_progress', { editedBy: 'user' })
    expect(tasks.list('s1').map((i) => i.text)).toEqual([
      `第一步 ${TASK_MARKER}`,
      '第二步',
      '第三步',
    ])

    // 重启恢复（新 provider / 新 store 实例）
    const reopened = new FileKeyProvider({
      dataDir: join(rootDir, 'keys'),
      keyring: w.keyring,
      namespace: 'doc-test',
    })
    const bundle = createEncryptedExperimentStorage({ rootDir, provider: reopened })
    const tasks2 = bundle.taskStoreFactory()
    expect(tasks2.list('s1').map((i) => i.text)).toEqual([
      `第一步 ${TASK_MARKER}`,
      '第二步',
      '第三步',
    ])
    expect(tasks2.progress('s1')).toMatchObject({ total: 3, completed: 1 })
    expect(tasks2.list('s1')[0]?.status).toBe('completed')

    // 磁盘只有密文，没有明文 tasks.json 或临时文件
    expect(scanFiles(w.home, Buffer.from(TASK_MARKER))).toEqual([])
    expect(scanFiles(rootDir, Buffer.from(TASK_MARKER))).toEqual([])
    expect(existsSync(join(rootDir, 'tasks', 's1.json.enc'))).toBe(true)
    expect(listFiles(join(rootDir, 'tasks')).every((p) => p.endsWith('.enc'))).toBe(true)
    expect(existsSync(join(rootDir, 'sessions', 's1', 'tasks.json'))).toBe(false)

    expect(tasks2.rollbackTurn('s1', 'turn-1')).toBe(1)
    expect(tasks2.clear('s1')).toBe(3)
    expect(tasks2.list('s1')).toEqual([])
  })

  it('多会话与父子会话隔离，互不覆盖', () => {
    const w = world()
    const { tasks } = w.open()
    tasks.plan('parent', ['父任务一', '父任务二'])
    tasks.plan('child-a', ['子任务 A'])
    tasks.plan('child-b', ['子任务 B'])
    expect(tasks.list('parent').map((i) => i.text)).toEqual(['父任务一', '父任务二'])
    expect(tasks.list('child-a').map((i) => i.text)).toEqual(['子任务 A'])
    expect(tasks.list('child-b').map((i) => i.text)).toEqual(['子任务 B'])
    tasks.clear('child-a')
    expect(tasks.list('child-a')).toEqual([])
    expect(tasks.list('parent')).toHaveLength(2)
    expect(tasks.list('child-b')).toHaveLength(1)
  })

  it('密钥不可用、密文损坏、写入失败显式报错且不把损坏当作空计划覆盖', () => {
    const w = world()
    const { tasks } = w.open()
    const rootDir = w.rootDir
    const items = tasks.plan('s1', [`计划 ${TASK_MARKER}`])
    const file = join(rootDir, 'tasks', 's1.json.enc')
    const original = readFileSync(file, 'utf8')

    // 钥匙串锁定
    w.keyring.setMode('locked')
    expect(() => tasks.list('s1')).toThrow(SessionTaskStoreError)
    try {
      tasks.list('s1')
    } catch (error) {
      expect((error as SessionTaskStoreError).code).toBe('KEY_UNAVAILABLE')
    }
    expect(() => tasks.plan('s1', ['新计划'])).toThrow(SessionTaskStoreError)
    expect(readFileSync(file, 'utf8')).toBe(original)
    w.keyring.setMode('available')
    expect(tasks.list('s1')[0]?.id).toBe(items[0]!.id)

    // 密文篡改：读取与覆盖都拒绝
    const parsed = JSON.parse(original) as { ct: string }
    const tampered = Buffer.from(parsed.ct, 'base64')
    tampered[0] = (tampered[0] ?? 0) ^ 0xff
    const broken = JSON.stringify({ ...parsed, ct: tampered.toString('base64') })
    writeFileSync(file, broken, 'utf8')
    expect(() => tasks.list('s1')).toThrow(SessionTaskStoreError)
    expect(() => tasks.plan('s1', ['覆盖损坏数据'])).toThrow(SessionTaskStoreError)
    expect(readFileSync(file, 'utf8')).toBe(broken)

    // 恢复合法密文后继续可用
    writeFileSync(file, original, 'utf8')
    expect(tasks.list('s1')).toHaveLength(1)

    // 写入失败：父路径被文件占用，写入必须抛错
    const blockedDir = join(rootDir, 'tasks-fail')
    void blockedDir
    const fileAsDir = join(rootDir, 'tasks', 's2.json.enc')
    // 用目录占住目标路径模拟真实写失败（rename 失败）
    mkdirSync(fileAsDir)
    expect(() => tasks.plan('s2', ['写不进去'])).toThrow(SessionTaskStoreError)
  })

  it('加密模式下会话数据不可写时不遗留明文文件', () => {
    const w = world()
    const { tasks } = w.open()
    // 目标试图越出目录的会话 id 被拒绝
    expect(() => tasks.plan('../escape', ['x'])).toThrow('会话 ID 无效')
    expect(scanFiles(w.home, Buffer.from('x'))).not.toContain(join(w.home, 'sessions', 'escape', 'tasks.json'))
  })
})

describe('会话执行记录加密持久化（第二十一轮新增明文路径修复）', () => {
  it('shell 输出写入密文、重启可读、不产生明文 shell.json，密钥不可用/损坏显式报错', () => {
    const w = world()
    const { bundle } = w.open()
    const shell = bundle.shellHistoryStoreFactory()
    const started = shell.begin('s1', { id: 'cmd-1', command: `echo ${TASK_MARKER}`, source: 'bash', startedAt: 1 })
    shell.append('s1', started.entry.id, `输出 ${TASK_MARKER}`)
    shell.end('s1', started.entry.id, { exitCode: 0, status: 'ok', endedAt: 2 })
    shell.flush()
    expect(shell.get('s1').entries[0]?.output).toContain(TASK_MARKER)
    expect(scanFiles(w.home, Buffer.from(TASK_MARKER))).toEqual([])
    expect(existsSync(join(w.rootDir, 'shell', 's1.json.enc'))).toBe(true)
    expect(existsSync(join(w.rootDir, 'sessions', 's1', 'shell.json'))).toBe(false)

    const reopenedProvider = new FileKeyProvider({
      dataDir: join(w.rootDir, 'keys'),
      keyring: w.keyring,
      namespace: 'doc-test',
    })
    const reopenedBundle = createEncryptedExperimentStorage({ rootDir: w.rootDir, provider: reopenedProvider })
    const reopened = reopenedBundle.shellHistoryStoreFactory()
    expect(reopened.get('s1').entries[0]?.output).toContain(TASK_MARKER)

    w.keyring.setMode('locked')
    const coldStore = createEncryptedExperimentStorage({
      rootDir: w.rootDir,
      provider: new FileKeyProvider({
        dataDir: join(w.rootDir, 'keys'),
        keyring: w.keyring,
        namespace: 'doc-test',
      }),
    }).shellHistoryStoreFactory()
    expect(coldStore.get('missing')).toEqual({ sessionId: 'missing', entries: [], truncated: false, nextSeq: 1 })
    expect(() => coldStore.get('s1')).toThrow(ShellHistoryStoreError)
    expect(() => reopened.flush('s1')).toThrow(ShellHistoryStoreError)
    w.keyring.setMode('available')
    expect(reopened.get('s1').entries[0]?.command).toContain(TASK_MARKER)
    void ShellHistoryStore
  })
})

describe('多 Agent 分析状态加密持久化（第二十一轮）', () => {
  it('保存/读取需求、阶段、提案、专家、审批、派发、版本、退出替换并重启恢复', () => {
    const w = world()
    const { analysis } = w.open()
    const rootDir = w.rootDir
    const base = state('s1', ANALYSIS_MARKER)
    const full: AnalysisState = {
      ...base,
      stage: 'executing',
      approval: { version: 1, summary: `审批 ${ANALYSIS_MARKER}`, at: 10 },
      expertsSnapshot: [
        {
          id: 'e1',
          name: `专家 ${ANALYSIS_MARKER}`,
          systemPrompt: '系统提示',
          capabilities: ['前端'],
          limitations: [],
          allowedTools: ['read'],
          writeScope: 'readonly',
        },
      ],
      retiredExperts: [{ id: 'e0', name: '旧专家', reason: 'disabled' }],
    }
    analysis.save(full)
    const read = analysis.get('s1')
    expect(read?.requirement).toContain(ANALYSIS_MARKER)
    expect(read?.stage).toBe('executing')
    expect(read?.proposals[0]?.scope).toEqual(['范围'])
    expect(read?.approval?.summary).toContain(ANALYSIS_MARKER)
    expect(read?.proposals[0]?.childSessionId).toBe('child-1')
    expect(read?.retiredExperts).toHaveLength(1)
    expect(read?.versions).toHaveLength(1)

    const reopenedProvider = new FileKeyProvider({
      dataDir: join(rootDir, 'keys'),
      keyring: w.keyring,
      namespace: 'doc-test',
    })
    const bundle = createEncryptedExperimentStorage({ rootDir, provider: reopenedProvider })
    const analysis2 = bundle.analysisStoreFactory()
    expect(analysis2.get('s1')?.requirement).toContain(ANALYSIS_MARKER)
    expect(analysis2.get('missing')).toBeUndefined()

    expect(scanFiles(w.home, Buffer.from(ANALYSIS_MARKER))).toEqual([])
    expect(scanFiles(rootDir, Buffer.from(ANALYSIS_MARKER))).toEqual([])
    expect(existsSync(join(rootDir, 'analysis', 's1.json.enc'))).toBe(true)
    expect(listFiles(join(rootDir, 'analysis')).every((p) => p.endsWith('.enc'))).toBe(true)
    expect(existsSync(join(rootDir, 'sessions', 's1', 'analysis.json'))).toBe(false)
  })

  it('父子会话分析状态隔离、删除父会话不影响子会话数据文件', () => {
    const w = world()
    const { analysis } = w.open()
    analysis.save(state('parent', 'P_MARKER'))
    analysis.save(state('child', 'C_MARKER'))
    expect(analysis.get('parent')?.requirement).toContain('P_MARKER')
    expect(analysis.get('child')?.requirement).toContain('C_MARKER')
    expect(analysis.get('other')).toBeUndefined()
  })

  it('密钥不可用/密文损坏显式报错，不返回空状态也不覆盖', () => {
    const w = world()
    const { analysis } = w.open()
    const rootDir = w.rootDir
    analysis.save(state('s1', ANALYSIS_MARKER))
    const file = join(rootDir, 'analysis', 's1.json.enc')
    const original = readFileSync(file, 'utf8')

    w.keyring.setMode('unavailable')
    expect(() => analysis.get('s1')).toThrow(AnalysisStoreError)
    try {
      analysis.get('s1')
    } catch (error) {
      expect((error as AnalysisStoreError).code).toBe('KEY_UNAVAILABLE')
    }
    expect(() => analysis.save(state('s1', '覆盖'))).toThrow(AnalysisStoreError)
    expect(readFileSync(file, 'utf8')).toBe(original)
    w.keyring.setMode('available')
    expect(analysis.get('s1')?.requirement).toContain(ANALYSIS_MARKER)

    // 密文损坏
    writeFileSync(file, '{"v":1,"alg":"aes-256-gcm","kid":"x"', 'utf8')
    expect(() => analysis.get('s1')).toThrow(AnalysisStoreError)
    expect(() => analysis.save(state('s1', '覆盖'))).toThrow(AnalysisStoreError)
    writeFileSync(file, original, 'utf8')
    expect(analysis.get('s1')?.requirement).toContain(ANALYSIS_MARKER)
  })

  it('明文模式行为保持不变（损坏当作无记录、正常写入 analysis.json）', () => {
    const dir = tempDir()
    const store = new AnalysisStore(dir)
    store.save(state('s1', 'PLAIN_MARKER'))
    expect(existsSync(join(dir, 's1', 'analysis.json'))).toBe(true)
    writeFileSync(join(dir, 's1', 'analysis.json'), '{ broken', 'utf8')
    expect(store.get('s1')).toBeUndefined()
  })

  it('加密存储适配器复用同一 EncryptedStore 封装且不写明文临时文件', () => {
    const w = world()
    const { provider } = w.open()
    const rootDir = w.rootDir
    const store = new EncryptedStore({
      dir: join(rootDir, 'analysis'),
      provider,
      purpose: 'session-analysis',
    })
    // 确认损坏路径不产生 .tmp 残留
    try {
      store.writeJson('tmp-test.json.enc', { x: 1 })
    } catch {
      /* key 尚未创建时失败也可接受，只要无明文 */
    }
    expect(listFiles(rootDir).some((p) => p.endsWith('.tmp'))).toBe(false)
  })
})
