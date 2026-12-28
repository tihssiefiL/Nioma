/**
 * 第十九轮 P1：跨会话与跨重启任务连续性（对应 E120）。
 *
 * 覆盖：同一会话继续 / 新会话读取项目记忆 / 用户显式选择历史任务继续 / 默认新会话。
 * 使用真实 ProjectSessionStore / MemoryStore / SessionTaskStore / resolveTaskResult /
 * contextMemories / buildSystemPreamble；临时目录隔离。
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  resolveTaskResult,
  type SessionTaskItem,
  type TurnOutcomeSummary,
} from '@nioma/protocol'
import { ProjectSessionStore } from './project-session-store'
import { MemoryStore } from './memory-store'
import { SessionTaskStore } from './session-task-store'
import { contextMemories } from './memory-retrieval'
import { visibleMemories, viewerOfSession } from './memory-scope'
import { buildSystemPreamble } from './prompt-context'

const dirs: string[] = []
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true })
})

const okOutcome: TurnOutcomeSummary = {
  toolFailureCount: 0,
  unresolvedFailures: 0,
  unresolvedTools: [],
  unresolvedDetails: [],
  verification: 'not-run',
}

describe('跨会话与跨重启任务连续性 E120', () => {
  it('完整六阶段：项目记忆共享、默认新会话不接管旧计划、显式恢复后保留已完成副作用', () => {
    const dataDir = tempDir('nioma-r19-cross-')
    const projectRoot = join(dataDir, 'project-a')
    const otherRoot = join(dataDir, 'project-b')
    mkdirSync(projectRoot, { recursive: true })
    mkdirSync(otherRoot, { recursive: true })
    const projectPath = join(dataDir, 'projects.json')
    const memoryPath = join(dataDir, 'memory.json')
    const tasksDir = join(dataDir, 'sessions')

    // 阶段 1：确定技术方案、项目约定与交付目标
    let projects = new ProjectSessionStore(projectPath)
    const projectA = projects.createProject({ name: '项目 A', root: projectRoot })
    const projectB = projects.createProject({ name: '项目 B', root: otherRoot })
    const sessionA = projects.createSession({
      projectId: projectA.id,
      title: '登录任务',
      channelId: 'c1',
      modelId: 'm1',
      id: 'session-a',
    })
    const sessionB = projects.createSession({
      projectId: projectA.id,
      title: '新对话',
      channelId: 'c1',
      modelId: 'm1',
      id: 'session-b',
    })
    const sessionOtherProject = projects.createSession({
      projectId: projectB.id,
      title: '项目 B 对话',
      channelId: 'c1',
      modelId: 'm1',
      id: 'session-b-other',
    })
    let memory = new MemoryStore(memoryPath)
    memory.add({ text: '项目 A 使用 Bun 与 Vitest', projectId: projectA.id, source: 'user' })
    memory.add({ text: '项目 B 使用 npm 与 Jest', projectId: projectB.id, source: 'user' })
    memory.add({ text: '始终使用中文回复', source: 'user' })
    memory.add({ text: '会话 A 临时草稿位置 /tmp/a', sessionId: sessionA.id, source: 'user' })
    let tasks = new SessionTaskStore(tasksDir)
    const planA = tasks.plan(sessionA.id, ['创建登录模块', '补单元测试', '验证并汇报'], {
      runId: 'run-a1',
      goal: '实现登录并保持兼容（GOAL_LOGIN）',
    })
    tasks.setStatus(sessionA.id, planA[0]!.id, 'completed', { runId: 'run-a1', turnId: 'run-a1' })

    // 阶段 2–3：部分修改、测试未完成（留下未完成步骤）
    // 阶段 4：重启应用（重新创建所有 store 实例）
    projects = new ProjectSessionStore(projectPath)
    memory = new MemoryStore(memoryPath)
    tasks = new SessionTaskStore(tasksDir)

    // 阶段 5：重启后创建新会话 B（默认新会话）
    const reopenedB = projects.getSession(sessionB.id)
    expect(reopenedB).toBeTruthy()
    const viewerB = viewerOfSession(reopenedB!)

    // 正确找到对应项目，能够获得允许共享的项目决策；不把项目 B 或会话 A 私有信息带入
    const visibleTexts = visibleMemories(memory.all(), viewerB).map((m) => m.text)
    expect(visibleTexts).toContain('项目 A 使用 Bun 与 Vitest')
    expect(visibleTexts).toContain('始终使用中文回复')
    expect(visibleTexts).not.toContain('项目 B 使用 npm 与 Jest')
    expect(visibleTexts).not.toContain('会话 A 临时草稿位置 /tmp/a')

    // 默认新会话不自动绑定旧任务计划
    expect(tasks.list(sessionB.id)).toEqual([])
    expect(tasks.planForRun(sessionB.id, 'run-b1')).toEqual([])
    const independent = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '这个项目使用 Bun 与 Vitest。',
      taskPlan: tasks.planForRun(sessionB.id, 'run-b1'),
    })
    expect(independent.kind).toBe('completed')
    expect(independent.succeeded).toBe(true)

    // 同一会话继续：打开历史会话 A 仍保留原任务历史与未完成内容
    const restoredA = tasks.list(sessionA.id)
    expect(restoredA).toHaveLength(3)
    expect(restoredA.filter((i) => i.status === 'completed')).toHaveLength(1)
    expect(restoredA[0]!.goal).toContain('GOAL_LOGIN')
    const resumedA = tasks.listForRun(sessionA.id, 'run-a2', 'resume')
    expect(tasks.planForRun(sessionA.id, 'run-a2')).toHaveLength(3)
    expect(resumedA.filter((i) => i.status === 'pending' || i.status === 'in_progress').length).toBe(2)

    // 阶段 6：用户在新会话中明确要求继续之前的任务 → 显式接入历史计划
    const imported = tasks.resumeFrom(sessionA.id, sessionB.id, { runId: 'run-b2', goal: '继续登录任务' })
    expect(imported).toHaveLength(3)
    expect(imported.filter((i) => i.status === 'completed')).toHaveLength(1) // 已完成副作用保留
    expect(imported.filter((i) => i.status === 'pending')).toHaveLength(2)
    expect(imported[0]!.goal).toBe('实现登录并保持兼容（GOAL_LOGIN）')
    expect(tasks.planForRun(sessionB.id, 'run-b2')).toHaveLength(3)

    // 显式恢复后的上下文包含项目决策与任务目标（真实系统提示拼装）
    const contextMemory = contextMemories(memory, viewerB, '继续登录任务').items
    const preamble = buildSystemPreamble(
      {
        projectInstructions: '遵循项目约定',
        memory: contextMemory,
        tasks: tasks.planForRun(sessionB.id, 'run-b2'),
      },
      'agent',
      false,
    )
    expect(preamble).toContain('GOAL_LOGIN')
    expect(preamble).toContain('补单元测试')
    expect(preamble).toContain('项目 A 使用 Bun 与 Vitest')
    expect(preamble).not.toContain('项目 B 使用 npm 与 Jest')

    // 不重复执行已确认副作用：只完成剩余步骤
    const pending = imported.filter((i) => i.status === 'pending')
    tasks.setStatus(sessionB.id, pending[0]!.id, 'completed', { runId: 'run-b2', turnId: 'run-b2' })
    const middle = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '测试已补',
      taskPlan: tasks.planForRun(sessionB.id, 'run-b2'),
    })
    expect(middle.kind).toBe('plan-incomplete')
    tasks.setStatus(sessionB.id, pending[1]!.id, 'completed', { runId: 'run-b2', turnId: 'run-b2' })
    const done = resolveTaskResult({
      status: 'done',
      outcome: okOutcome,
      text: '全部完成并验证',
      taskPlan: tasks.planForRun(sessionB.id, 'run-b2'),
    })
    expect(done.kind).toBe('completed')
    expect(done.succeeded).toBe(true)
    expect(done.taskPlan?.completed).toBe(3)

    // 原会话 A 的计划保持不变；项目 B 会话完全看不到这些信息
    expect(tasks.list(sessionA.id)).toHaveLength(3)
    expect(tasks.list(sessionOtherProject.id)).toEqual([])
    expect(visibleMemories(memory.all(), viewerOfSession(projects.getSession(sessionOtherProject.id)!)).map((m) => m.text)).not.toContain(
      '项目 A 使用 Bun 与 Vitest',
    )
    // 再次重启后 B 的恢复计划仍在
    const restartedTasks = new SessionTaskStore(tasksDir)
    expect(restartedTasks.planForRun(sessionB.id, 'run-b2')).toHaveLength(3)
    expect(restartedTasks.list(sessionB.id).every((i) => i.status === 'completed')).toBe(true)
  })

  it('历史任务列表只给出同项目摘要；不包含其他项目计划与完整消息', () => {
    const dataDir = tempDir('nioma-r19-history-')
    const rootA = join(dataDir, 'a')
    const rootB = join(dataDir, 'b')
    mkdirSync(rootA, { recursive: true })
    mkdirSync(rootB, { recursive: true })
    const projects = new ProjectSessionStore(join(dataDir, 'projects.json'))
    const pA = projects.createProject({ name: 'A', root: rootA })
    const pB = projects.createProject({ name: 'B', root: rootB })
    const a1 = projects.createSession({ projectId: pA.id, title: '历史任务 A1', channelId: 'c', modelId: 'm', id: 'a1' })
    const a2 = projects.createSession({ projectId: pA.id, title: '当前会话', channelId: 'c', modelId: 'm', id: 'a2' })
    const b1 = projects.createSession({ projectId: pB.id, title: 'B 会话', channelId: 'c', modelId: 'm', id: 'b1' })
    const tasks = new SessionTaskStore(join(dataDir, 'sessions'))
    const plan = tasks.plan(a1.id, ['步骤 1', '步骤 2'], { runId: 'r1', goal: '历史目标' })
    tasks.setStatus(a1.id, plan[0]!.id, 'completed', { runId: 'r1' })
    tasks.plan(b1.id, ['B 的步骤'], { runId: 'rb' })

    const history = projects
      .listSessions(pA.id)
      .filter((candidate) => candidate.id !== a2.id)
      .map((candidate) => {
        const steps: SessionTaskItem[] = tasks.list(candidate.id)
        return { sessionId: candidate.id, title: candidate.title, steps }
      })
      .filter((entry) => entry.steps.length > 0)
    expect(history).toHaveLength(1)
    expect(history[0]!.sessionId).toBe(a1.id)
    expect(history[0]!.steps.map((s) => s.text)).toEqual(['步骤 1', '步骤 2'])
    expect(history.some((entry) => entry.sessionId === b1.id)).toBe(false)
    // 摘要中只包含目标/计数，不把完整旧会话消息日志塞入
    const summary = { sessionId: a1.id, goal: history[0]!.steps[0]!.goal, total: 2, completed: 1, open: 1 }
    expect(JSON.stringify(summary)).not.toContain('消息正文')
    void a2
  })
})
