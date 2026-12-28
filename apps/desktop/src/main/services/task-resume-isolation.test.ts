/**
 * 第二十轮 P0：跨项目历史任务恢复隔离（H1–H15）。
 *
 * 走真实 ProjectSessionStore + SessionTaskStore + 主进程 task host 入口
 * （createTaskHostHandler，即 index.ts 实际执行恢复的处理器），不依赖模型工具描述。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createTaskHostHandler } from './task-host'
import { ProjectSessionStore } from './project-session-store'
import { SessionTaskStore, type SessionTaskStoreShape } from './session-task-store'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function makeEnv(onNotify?: (sessionId: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'nioma-r20-resume-'))
  dirs.push(root)
  const projectRootA = join(root, 'project-a')
  const projectRootB = join(root, 'project-b')
  mkdirSync(projectRootA, { recursive: true })
  mkdirSync(projectRootB, { recursive: true })
  const projects = new ProjectSessionStore(join(root, 'projects.json'))
  const projectA = projects.createProject({ name: '项目 A', root: projectRootA })
  const projectB = projects.createProject({ name: '项目 B', root: projectRootB })
  const tasks = new SessionTaskStore(join(root, 'sessions'))
  const notifications: Array<{ sessionId: string; at: number }> = []
  const host = createTaskHostHandler({
    projectStore: projects,
    taskStore: tasks,
    notify: (sessionId) => {
      notifications.push({ sessionId, at: Date.now() })
      onNotify?.(sessionId)
    },
  })

  const session = (
    projectId: string,
    id: string,
    extra: Record<string, unknown> = {},
  ) =>
    projects.createSession({
      projectId,
      title: id,
      channelId: 'c1',
      modelId: 'm1',
      id,
      ...extra,
    })

  return { root, projects, tasks, host, notifications, projectA, projectB, session }
}

type Host = ReturnType<typeof makeEnv>['host']

function resumeFrom(host: Host, targetSessionId: string, sourceSessionId: string, runId = 'run-target') {
  return host({
    kind: 'request',
    id: 'r',
    method: 'taskList',
    payload: { sessionId: targetSessionId, runId, resumeFrom: sourceSessionId },
  } as never) as {
    items: Array<{ id: string; text: string; status: string; resumedFromSessionId?: string; sourceTaskId?: string }>
    resume?: { ok: boolean; code?: string; message?: string; alreadyResumed?: boolean; sourceChanged?: boolean; conflict?: { kind: string } }
  }
}

describe('P0 跨项目历史任务恢复隔离 H1–H15', () => {
  it('H1 同一项目两个正常 Agent 会话之间恢复计划：复制步骤、保留来源、源计划不变', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-b')
    env.tasks.plan('s-a', ['实现登录', '补测试'], { runId: 'run-a', goal: '登录任务' })
    env.tasks.setStatus('s-a', env.tasks.list('s-a')[0]!.id, 'completed', { runId: 'run-a' })

    const response = resumeFrom(env.host, 's-b', 's-a', 'run-b2')
    expect(response.resume?.ok).toBe(true)
    expect(response.items.map((i) => i.text)).toEqual(['实现登录', '补测试'])
    expect(response.items.map((i) => i.status)).toEqual(['completed', 'pending'])
    expect(response.items.every((i) => i.resumedFromSessionId === 's-a')).toBe(true)
    expect(response.items.every((i) => typeof i.sourceTaskId === 'string')).toBe(true)
    // 源计划保留且未被修改
    expect(env.tasks.list('s-a').map((i) => i.status)).toEqual(['completed', 'pending'])
    expect(env.tasks.list('s-a')[0]!.resumedFromSessionId).toBeUndefined()
    // 目标本轮已绑定
    expect(env.tasks.planForRun('s-b', 'run-b2')).toHaveLength(2)
    // 桌面 + Remote 通知
    expect(env.notifications.map((n) => n.sessionId)).toEqual(['s-b'])
  })

  it('H2 项目 A 不允许读取或接管项目 B 的任务计划（history 与 resumeFrom 一致）', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectB.id, 's-b')
    env.tasks.plan('s-b', ['项目 B 私有步骤'])
    const before = JSON.stringify(env.tasks.list('s-a'))

    const history = env.host({
      kind: 'request',
      id: 'h',
      method: 'taskList',
      payload: { sessionId: 's-a', history: true },
    } as never) as { projectHistory: Array<{ sessionId: string }> }
    expect(history.projectHistory.map((h) => h.sessionId)).not.toContain('s-b')

    const rejected = resumeFrom(env.host, 's-a', 's-b')
    expect(rejected.resume?.ok).toBe(false)
    expect(rejected.resume?.code).toBe('TASK_RESUME_CROSS_PROJECT')
    expect(rejected.items).toEqual([])
    expect(JSON.stringify(env.tasks.list('s-a'))).toBe(before)
    expect(env.notifications).toHaveLength(0)
  })

  it('H3 普通 Chat 会话与项目 Agent 会话不互通', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-agent')
    env.session(env.projectA.id, 's-chat', { mode: 'chat' })
    env.tasks.plan('s-agent', ['Agent 步骤'])
    env.tasks.plan('s-chat', ['聊天里残留的步骤'])

    const historyChat = env.host({
      kind: 'request',
      id: 'h',
      method: 'taskList',
      payload: { sessionId: 's-chat', history: true },
    } as never) as { projectHistory: unknown[] }
    expect(historyChat.projectHistory).toEqual([])

    const chatToAgent = resumeFrom(env.host, 's-chat', 's-agent')
    expect(chatToAgent.resume?.ok).toBe(false)
    expect(chatToAgent.resume?.code).toBe('TASK_RESUME_NOT_PROJECT_AGENT')

    const agentToChat = resumeFrom(env.host, 's-agent', 's-chat')
    expect(agentToChat.resume?.ok).toBe(false)
    expect(agentToChat.resume?.code).toBe('TASK_RESUME_NOT_PROJECT_AGENT')

    // 项目 Agent 的 history 也不应看到 chat 会话的计划
    env.tasks.clear('s-agent')
    const historyAgent = env.host({
      kind: 'request',
      id: 'h2',
      method: 'taskList',
      payload: { sessionId: 's-agent', history: true },
    } as never) as { projectHistory: Array<{ sessionId: string }> }
    expect(historyAgent.projectHistory.map((h) => h.sessionId)).not.toContain('s-chat')
    expect(env.notifications).toHaveLength(0)
  })

  it('H4 已删除会话不可恢复，也不出现在历史任务中', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-b')
    env.tasks.plan('s-b', ['旧任务'])
    env.projects.removeSession('s-b')

    const history = env.host({
      kind: 'request',
      id: 'h',
      method: 'taskList',
      payload: { sessionId: 's-a', history: true },
    } as never) as { projectHistory: Array<{ sessionId: string }> }
    expect(history.projectHistory).toEqual([])

    const rejected = resumeFrom(env.host, 's-a', 's-b')
    expect(rejected.resume?.ok).toBe(false)
    expect(rejected.resume?.code).toBe('TASK_RESUME_SOURCE_SESSION_NOT_FOUND')
    expect(env.tasks.list('s-a')).toEqual([])
    expect(env.notifications).toHaveLength(0)
  })

  it('H5 已归档会话不可作为恢复来源，也不能作为恢复目标', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-b')
    env.session(env.projectA.id, 's-c')
    env.tasks.plan('s-b', ['归档任务'])
    env.projects.setSessionArchived('s-b', true)
    env.projects.setSessionArchived('s-c', true)

    const history = env.host({
      kind: 'request',
      id: 'h',
      method: 'taskList',
      payload: { sessionId: 's-a', history: true },
    } as never) as { projectHistory: Array<{ sessionId: string }> }
    expect(history.projectHistory.map((h) => h.sessionId)).not.toContain('s-b')

    const fromArchived = resumeFrom(env.host, 's-a', 's-b')
    expect(fromArchived.resume?.ok).toBe(false)
    expect(fromArchived.resume?.code).toBe('TASK_RESUME_SOURCE_ARCHIVED')

    const toArchived = resumeFrom(env.host, 's-c', 's-a')
    expect(toArchived.resume?.ok).toBe(false)
    expect(toArchived.resume?.code).toBe('TASK_RESUME_TARGET_ARCHIVED')
    expect(env.tasks.list('s-c')).toEqual([])
    expect(env.notifications).toHaveLength(0)
  })

  it('H6 父 Agent 与子 Agent 不互相恢复计划', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-parent')
    env.session(env.projectA.id, 's-child', { origin: 'child', parentSessionId: 's-parent', childWriteScope: 'readonly' })
    env.tasks.plan('s-parent', ['父任务步骤'])
    env.tasks.plan('s-child', ['子任务步骤'])

    const childFromParent = resumeFrom(env.host, 's-child', 's-parent')
    expect(childFromParent.resume?.ok).toBe(false)
    expect(childFromParent.resume?.code).toBe('TASK_RESUME_CHILD_SESSION')
    const parentFromChild = resumeFrom(env.host, 's-parent', 's-child')
    expect(parentFromChild.resume?.ok).toBe(false)
    expect(parentFromChild.resume?.code).toBe('TASK_RESUME_CHILD_SESSION')

    const history = env.host({
      kind: 'request',
      id: 'h',
      method: 'taskList',
      payload: { sessionId: 's-parent', history: true },
    } as never) as { projectHistory: Array<{ sessionId: string }> }
    expect(history.projectHistory).toEqual([])
    expect(env.tasks.list('s-parent').map((i) => i.text)).toEqual(['父任务步骤'])
    expect(env.tasks.list('s-child').map((i) => i.text)).toEqual(['子任务步骤'])
  })

  it('H7 不同父任务下的子 Agent 之间也不能互相恢复', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-parent-1')
    env.session(env.projectA.id, 's-parent-2')
    env.session(env.projectA.id, 's-child-1', { origin: 'child', parentSessionId: 's-parent-1' })
    env.session(env.projectA.id, 's-child-2', { origin: 'child', parentSessionId: 's-parent-2' })
    env.tasks.plan('s-child-1', ['任务一'])
    env.tasks.plan('s-child-2', ['任务二'])

    const cross = resumeFrom(env.host, 's-child-1', 's-child-2')
    expect(cross.resume?.ok).toBe(false)
    expect(cross.resume?.code).toBe('TASK_RESUME_CHILD_SESSION')
    const history = env.host({
      kind: 'request',
      id: 'h',
      method: 'taskList',
      payload: { sessionId: 's-child-1', history: true },
    } as never) as { projectHistory: unknown[] }
    expect(history.projectHistory).toEqual([])
    expect(env.notifications).toHaveLength(0)
  })

  it('H8 不属于当前可访问范围的历史会话（外部接管会话 / 项目不存在）被拒绝', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-worker', { workerTaskId: 'task-1' })
    env.tasks.plan('s-worker', ['外部任务步骤'])

    const rejected = resumeFrom(env.host, 's-a', 's-worker')
    expect(rejected.resume?.ok).toBe(false)
    expect(rejected.resume?.code).toBe('TASK_RESUME_SOURCE_NOT_ACCESSIBLE')

    // 源会话所属项目已不存在（登记表里查不到）
    const hostWithoutProject = createTaskHostHandler({
      projectStore: {
        getSession: (id) => env.projects.getSession(id),
        listSessions: (projectId) => env.projects.listSessions(projectId),
        getProject: () => undefined,
      },
      taskStore: env.tasks,
      notify: () => undefined,
    })
    const missingProject = hostWithoutProject({
      kind: 'request',
      id: 'r',
      method: 'taskList',
      payload: { sessionId: 's-a', resumeFrom: 's-worker2' },
    } as never) as { resume?: { ok: boolean; code?: string } }
    expect(missingProject.resume?.ok).toBe(false)
  })

  it('H9 目标会话已有未完成任务时结构化拒绝，绝不静默覆盖', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-b')
    env.tasks.plan('s-a', ['旧会话步骤'])
    env.tasks.plan('s-b', ['目标现有步骤一', '目标现有步骤二'], { runId: 'run-target' })
    const before = JSON.stringify(env.tasks.list('s-b'))

    const rejected = resumeFrom(env.host, 's-b', 's-a')
    expect(rejected.resume?.ok).toBe(false)
    expect(rejected.resume?.code).toBe('TASK_RESUME_TARGET_HAS_OPEN_PLAN')
    expect(rejected.resume?.conflict).toMatchObject({ kind: 'target-open-plan', total: 2, open: 2 })
    expect(JSON.stringify(env.tasks.list('s-b'))).toBe(before)
    expect(env.tasks.list('s-a').map((i) => i.text)).toEqual(['旧会话步骤'])
    expect(env.notifications).toHaveLength(0)
  })

  it('H10 目标会话已有已完成计划时同样拒绝覆盖', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-b')
    env.tasks.plan('s-a', ['旧会话步骤'])
    const targetPlan = env.tasks.plan('s-b', ['已经交付的步骤'])
    env.tasks.setStatus('s-b', targetPlan[0]!.id, 'completed')
    const before = JSON.stringify(env.tasks.list('s-b'))

    const rejected = resumeFrom(env.host, 's-b', 's-a')
    expect(rejected.resume?.ok).toBe(false)
    expect(rejected.resume?.code).toBe('TASK_RESUME_TARGET_HAS_COMPLETED_PLAN')
    expect(rejected.resume?.conflict).toMatchObject({ kind: 'target-completed-plan', completed: 1 })
    expect(JSON.stringify(env.tasks.list('s-b'))).toBe(before)
    expect(env.notifications).toHaveLength(0)
  })

  it('H11 用户仅查看任务计划：不接管、不修改、不通知', async () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-a2')
    env.tasks.plan('s-a', ['旧计划'])
    const before = JSON.stringify(env.tasks.list('s-a'))

    const view = env.host({
      kind: 'request',
      id: 'v',
      method: 'taskList',
      payload: { sessionId: 's-a', runId: 'run-view' },
    } as never) as { items: unknown[] }
    expect(view.items).toHaveLength(1)
    expect(env.tasks.planForRun('s-a', 'run-view')).toEqual([])
    const history = env.host({
      kind: 'request',
      id: 'h',
      method: 'taskList',
      payload: { sessionId: 's-a2', runId: 'run-a2', history: true },
    } as never) as { projectHistory: Array<{ sessionId: string }> }
    expect(history.projectHistory.map((h) => h.sessionId)).toContain('s-a')
    expect(JSON.stringify(env.tasks.list('s-a'))).toBe(before)
    expect(env.notifications).toHaveLength(0)
  })

  it('H12 用户明确选择继续旧任务：绑定当前运行、保留已完成状态、不扩大授权、不重放副作用', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-b')
    const source = env.tasks.plan('s-a', ['已完成步骤', '待继续步骤'], { goal: '原始目标' })
    env.tasks.setStatus('s-a', source[0]!.id, 'completed', { turnId: 'turn-old' })
    const sessionBefore = env.projects.getSession('s-b')

    const resumed = resumeFrom(env.host, 's-b', 's-a', 'run-explicit')
    expect(resumed.resume?.ok).toBe(true)
    expect(resumed.items.map((i) => i.status)).toEqual(['completed', 'pending'])
    expect(resumed.items.find((i) => i.text === '原始目标')).toBeUndefined()
    expect(env.tasks.list('s-b').find((i) => i.goal)?.goal).toBe('原始目标')
    // 不复制源 turn 归属（避免回退旧会话 turn 时影响目标）
    expect(env.tasks.list('s-b').every((i) => i.completedInTurnId === undefined)).toBe(true)
    expect(env.tasks.planForRun('s-b', 'run-explicit')).toHaveLength(2)
    // 会话记录与授权完全未变
    expect(env.projects.getSession('s-b')).toEqual(sessionBefore)
    expect(env.notifications.map((n) => n.sessionId)).toEqual(['s-b'])
  })

  it('H13 同一任务重复恢复：幂等返回现有计划，不覆盖已推进进度', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-b')
    env.tasks.plan('s-a', ['步骤一', '步骤二'])
    const first = resumeFrom(env.host, 's-b', 's-a', 'run-1')
    const firstIds = first.items.map((i) => i.id)
    const second = env.tasks.list('s-b')[0]!
    env.tasks.setStatus('s-b', second.id, 'completed', { runId: 'run-1' })
    const progressed = JSON.stringify(env.tasks.list('s-b'))

    const repeat = resumeFrom(env.host, 's-b', 's-a', 'run-2')
    expect(repeat.resume?.ok).toBe(true)
    expect(repeat.resume?.alreadyResumed).toBe(true)
    expect(repeat.items.map((i) => i.id)).toEqual(firstIds)
    expect(JSON.stringify(env.tasks.list('s-b'))).not.toBe(progressed) // runId 绑定变化
    expect(env.tasks.list('s-b').map((i) => i.status)).toEqual(['completed', 'pending'])
    expect(env.tasks.planForRun('s-b', 'run-2')).toHaveLength(2)
    // 源计划始终未被改动
    expect(env.tasks.list('s-a').map((i) => i.status)).toEqual(['in_progress', 'pending'])

    // 源计划后来发生变化：仍返回目标现有计划并给出 sourceChanged，而不是覆盖
    const sourceNow = env.tasks.list('s-a')
    env.tasks.plan('s-a', ['步骤一', '步骤二', '新增步骤'])
    void sourceNow
    const repeatChanged = resumeFrom(env.host, 's-b', 's-a', 'run-3')
    expect(repeatChanged.resume?.ok).toBe(true)
    expect(repeatChanged.resume?.alreadyResumed).toBe(true)
    expect(repeatChanged.resume?.sourceChanged).toBe(true)
    expect(env.tasks.list('s-b')).toHaveLength(2)
  })

  it('H14 恢复后应用重启：来源关联与运行绑定保持，隔离规则仍然生效', () => {
    const env = makeEnv()
    env.session(env.projectA.id, 's-a')
    env.session(env.projectA.id, 's-b')
    env.session(env.projectB.id, 's-other')
    env.tasks.plan('s-a', ['重启前步骤'])
    const original = env.tasks.list('s-a')[0]!

    const resumed = resumeFrom(env.host, 's-b', 's-a', 'run-persist')
    expect(resumed.resume?.ok).toBe(true)
    expect(resumed.items[0]?.resumedFromSessionId).toBe('s-a')

    // 模拟重启：重新打开同一份 projects.json / sessions 目录
    const projects2 = new ProjectSessionStore(join(env.root, 'projects.json'))
    const tasks2 = new SessionTaskStore(join(env.root, 'sessions'))
    const notifications2: string[] = []
    const host2 = createTaskHostHandler({
      projectStore: projects2,
      taskStore: tasks2,
      notify: (id) => notifications2.push(id),
    })
    expect(tasks2.list('s-b')[0]).toMatchObject({
      text: '重启前步骤',
      resumedFromSessionId: 's-a',
      sourceTaskId: original.id,
    })
    expect(tasks2.planForRun('s-b', 'run-persist')).toHaveLength(1)
    // 重启后跨项目仍被拒绝
    const cross = host2({
      kind: 'request',
      id: 'r',
      method: 'taskList',
      payload: { sessionId: 's-b', resumeFrom: 's-other' },
    } as never) as { resume?: { ok: boolean; code?: string } }
    expect(cross.resume?.ok).toBe(false)
    expect(cross.resume?.code).toBe('TASK_RESUME_CROSS_PROJECT')
    // 重启后重复恢复仍幂等
    const again = host2({
      kind: 'request',
      id: 'r2',
      method: 'taskList',
      payload: { sessionId: 's-b', resumeFrom: 's-a' },
    } as never) as { resume?: { ok: boolean; alreadyResumed?: boolean } }
    expect(again.resume?.ok).toBe(true)
    expect(again.resume?.alreadyResumed).toBe(true)
    expect(notifications2).toEqual(['s-b'])
  })

  it('H15 恢复失败后原计划完整性：写失败不改目标，校验拒绝不产生副作用', () => {
    const root = mkdtempSync(join(tmpdir(), 'nioma-r20-h15-'))
    dirs.push(root)
    const projectRoot = join(root, 'p')
    mkdirSync(projectRoot, { recursive: true })
    const projects = new ProjectSessionStore(join(root, 'projects.json'))
    const project = projects.createProject({ name: '项目', root: projectRoot })
    projects.createSession({ projectId: project.id, title: '源', channelId: 'c', modelId: 'm', id: 's-src' })
    projects.createSession({ projectId: project.id, title: '目标', channelId: 'c', modelId: 'm', id: 's-dst' })

    // 只读源计划（内存基线）
    const sourceStore = new SessionTaskStore(join(root, 'sessions'))
    sourceStore.plan('s-src', ['源步骤'])
    const sourceBefore = JSON.stringify(sourceStore.list('s-src'))

    // 目标已有计划；用会写失败的持久化适配器：拒绝发生在写盘前，原目标不变
    let failWrites = false
    const persisted = new Map<string, SessionTaskStoreShape>()
    const memoryStore = new SessionTaskStore(join(root, 'sessions-mem'), {
      persistence: {
        read: (sessionId) => {
          const value = persisted.get(sessionId)
          return value ? { kind: 'ok', value } : { kind: 'missing' }
        },
        write: (sessionId, data) => {
          if (failWrites) throw new Error('模拟磁盘写入失败')
          persisted.set(sessionId, data)
        },
      },
    })
    memoryStore.plan('s-dst', ['目标原计划'])
    const targetBefore = JSON.stringify(memoryStore.list('s-dst'))
    memoryStore.plan('s-src', ['源步骤来自内存库'])
    const memorySourceBefore = JSON.stringify(memoryStore.list('s-src'))

    const host = createTaskHostHandler({
      projectStore: projects,
      taskStore: memoryStore,
      notify: () => undefined,
    })

    // 1) 目标已有计划：校验阶段拒绝，不写盘
    const conflict = host({
      kind: 'request',
      id: 'r',
      method: 'taskList',
      payload: { sessionId: 's-dst', resumeFrom: 's-src' },
    } as never) as { resume?: { ok: boolean; code?: string } }
    expect(conflict.resume?.ok).toBe(false)
    expect(JSON.stringify(memoryStore.list('s-dst'))).toBe(targetBefore)

    // 2) 清空目标后写入失败：原目标保持为空、源保持完整
    memoryStore.clear('s-dst')
    failWrites = true
    const failed = host({
      kind: 'request',
      id: 'r2',
      method: 'taskList',
      payload: { sessionId: 's-dst', resumeFrom: 's-src' },
    } as never) as { items: unknown[]; resume?: { ok: boolean; code?: string } }
    expect(failed.resume?.ok).toBe(false)
    expect(failed.resume?.code).toBe('TASK_WRITE_FAILED')
    expect(memoryStore.list('s-dst')).toEqual([])
    expect(JSON.stringify(memoryStore.list('s-src'))).toBe(memorySourceBefore)
    // 磁盘明文源计划也保持完整
    expect(JSON.stringify(sourceStore.list('s-src'))).toBe(sourceBefore)
  })
})
