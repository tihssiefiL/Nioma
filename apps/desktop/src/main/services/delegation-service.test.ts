import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentGrant, AgentToolPolicy } from '@nioma/protocol'
import type { AttachmentService } from './attachment-service'
import type { ChannelService } from './channel-service'
import { DelegationService, MAX_CHILDREN_PER_PARENT, sanitizeDiagnostic } from './delegation-service'
import type { DelegationRuntime } from './delegation-service'
import { MemoryStore } from './memory-store'
import { ProjectSessionStore } from './project-session-store'
import type { ProjectTodoStore } from './project-todo-store'
import { SessionLog } from './session-log'
import type { SessionTaskStore } from './session-task-store'
import type { SkillStore } from './skill-store'

let tempRoot: string | null = null

afterEach(() => {
  vi.useRealTimers()
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

interface Harness {
  store: ProjectSessionStore
  log: SessionLog
  runtime: FakeRuntime
  service: DelegationService
  parentId: string
  chatId: string
  projectId: string
  memory: MemoryStore
  childId?: string
}

interface StartCall {
  sessionId: string
  input: string
  /** Full payload, so policy assertions read what the runtime would actually get. */
  grants?: AgentGrant[]
  planApproval?: boolean
  rolePrompt?: string
  toolPolicy?: AgentToolPolicy
  /** 实际传给运行时的上下文，用于断言注入给子会话的记忆范围。 */
  memoryTexts?: string[]
}

interface FakeRuntime extends DelegationRuntime {
  starts: StartCall[]
  cancelled: string[]
  /** Make the next startRun reject (simulates a runtime refusal). */
  failNext?: string
}

function fakeRuntime(): FakeRuntime {
  const runtime: FakeRuntime = {
    starts: [],
    cancelled: [],
    startRun: async (input) => {
      if (runtime.failNext) {
        const message = runtime.failNext
        runtime.failNext = undefined
        throw new Error(message)
      }
      runtime.starts.push({
        sessionId: input.sessionId,
        input: input.input,
        grants: input.grants,
        planApproval: input.planApproval,
        rolePrompt: input.rolePrompt,
        toolPolicy: input.toolPolicy,
        memoryTexts: (input.context?.memory ?? []).map((entry) => entry.text),
      })
      return { runId: `run-${input.sessionId}` }
    },
    cancelRun: async (runId) => {
      runtime.cancelled.push(runId)
    },
  }
  return runtime
}

function harness(): Harness {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-delegation-'))
  const projectRoot = join(tempRoot, 'project')
  mkdirSync(projectRoot, { recursive: true })
  const store = new ProjectSessionStore(join(tempRoot, 'projects.json'))
  const project = store.createProject({ name: 'Demo', root: projectRoot })
  const parent = store.createSession({
    projectId: project.id,
    title: '主会话',
    channelId: 'ch-1',
    modelId: 'm-1',
    mode: 'agent',
  })
  const chat = store.createSession({
    projectId: '',
    title: '闲聊',
    channelId: 'ch-1',
    modelId: 'm-1',
    mode: 'chat',
  })

  const runtime = fakeRuntime()
  const memory = new MemoryStore(join(tempRoot, 'memory.json'))
  let seq = 0
  const service = new DelegationService({
    store,
    sessionLog: new SessionLog(join(tempRoot, 'sessions')),
    runtime,
    channels: {
      getTarget: () => ({ provider: 'openai', baseUrl: 'https://x', models: ['m-1'], apiKey: 'k' }),
    } as unknown as ChannelService,
    memory,
    skills: { catalogForSession: () => [] } as unknown as SkillStore,
    todos: { list: () => [] } as unknown as ProjectTodoStore,
    tasks: { list: () => [] } as unknown as SessionTaskStore,
    attachments: { generatedRoot: (id: string) => join(tempRoot as string, 'gen', id) } as unknown as AttachmentService,
    newId: () => `child-${++seq}`,
  })

  return {
    store,
    log: new SessionLog(join(tempRoot, 'sessions')),
    runtime,
    service,
    parentId: parent.id,
    chatId: chat.id,
    projectId: project.id,
    memory,
  }
}

/** Let the fire-and-forget launch settle (startRun resolves in a microtask). */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0))
}

describe('DelegationService', () => {
  it('creates a real child session and returns its conclusion when the run ends', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '统计 src 下的文件数', title: '文件统计' }],
    })
    await settle()

    expect(h.runtime.starts).toHaveLength(1)
    const childId = h.runtime.starts[0]?.sessionId ?? ''
    const child = h.store.getSession(childId)
    expect(child).toMatchObject({ origin: 'child', parentSessionId: h.parentId })
    // The child must not inherit the parent's transcript: it gets a task prompt.
    expect(h.runtime.starts[0]?.input).toContain('统计 src 下的文件数')
    expect(h.runtime.starts[0]?.input).toContain('不要派发新的子会话')
    // Turn bookkeeping matches a user-sent turn, so opening the child works.
    // The start event is on disk with no end yet, which reads as interrupted
    // until the child finishes.
    const pendingTurns = h.log.readTurns(childId)
    expect(pendingTurns).toHaveLength(1)
    expect(pendingTurns[0]?.input).toContain('统计 src 下的文件数')

    const childStatus = h.service.handleRunFinished({
      runId: `run-${childId}`,
      sessionId: childId,
      status: 'done',
      text: '共 42 个文件。',
    })

    const outcomes = await pending
    expect(childStatus).toBe('done')
    expect(outcomes).toHaveLength(1)
    expect(outcomes[0]).toMatchObject({
      childSessionId: childId,
      title: '文件统计',
      status: 'done',
      output: '共 42 个文件。',
    })
    // A child that finished on its own owes no host-side explanation.
    expect(outcomes[0]?.diagnostic).toBeUndefined()
  })

  it('子会话声称完成但结构化证据有未解决失败时不按成功交回', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '修改文件', title: '修改' }],
    })
    await settle()
    const childId = h.runtime.starts[0]?.sessionId ?? ''
    const outcome = {
      toolFailureCount: 1,
      unresolvedFailures: 1,
      unresolvedTools: ['write'],
      unresolvedDetails: ['write(a.txt): EISDIR'],
      verification: 'not-run' as const,
    }
    h.service.handleRunFinished({
      runId: `run-${childId}`,
      sessionId: childId,
      status: 'done',
      text: '已完成修改。',
      outcome,
    })
    const [result] = await pending
    expect(result?.status).toBe('failed')
    expect(result?.outcome).toEqual(outcome)
    expect(result?.diagnostic ?? '').toContain('未解决失败')
  })

  it('子会话干净完成时携带结构化证据且结果保持 done', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '只读分析', title: '分析' }],
    })
    await settle()
    const childId = h.runtime.starts[0]?.sessionId ?? ''
    const outcome = {
      toolFailureCount: 0,
      unresolvedFailures: 0,
      unresolvedTools: [],
      unresolvedDetails: [],
      verification: 'passed' as const,
    }
    h.service.handleRunFinished({
      runId: `run-${childId}`,
      sessionId: childId,
      status: 'done',
      text: '分析结论。',
      outcome,
    })
    const [result] = await pending
    expect(result?.status).toBe('done')
    expect(result?.outcome).toEqual(outcome)
    expect(result?.diagnostic).toBeUndefined()
  })

  it('批次落定后释放子任务记录（activeChildCount 归零）', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: 'A' }, { task: 'B' }],
    })
    await settle()
    expect(h.service.activeChildCount()).toBe(2)
    for (const start of h.runtime.starts) {
      h.service.handleRunFinished({
        runId: `run-${start.sessionId}`,
        sessionId: start.sessionId,
        status: 'done',
        text: 'ok',
      })
    }
    await pending
    expect(h.service.activeChildCount()).toBe(0)
  })

  it('runs a batch concurrently and reports each child separately', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '任务 A' }, { task: '任务 B' }],
    })
    await settle()

    // Both children were started before either finished: real parallelism.
    expect(h.runtime.starts).toHaveLength(2)
    const [first, second] = h.runtime.starts.map((call) => call.sessionId)

    h.service.handleRunFinished({ runId: `run-${first}`, sessionId: first ?? '', status: 'done', text: 'A ok' })
    h.service.handleRunFinished({ runId: `run-${second}`, sessionId: second ?? '', status: 'done', text: 'B ok' })

    const outcomes = await pending
    expect(outcomes.map((item) => item.status)).toEqual(['done', 'done'])
    expect(outcomes.map((item) => item.output)).toEqual(['A ok', 'B ok'])
  })

  it('reports a failed child without failing the batch', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: 'A' }, { task: 'B' }],
    })
    await settle()
    const [first, second] = h.runtime.starts.map((call) => call.sessionId)

    h.service.handleRunFinished({ runId: `run-${first}`, sessionId: first ?? '', status: 'done', text: 'A ok' })
    h.service.handleRunFinished({
      runId: `run-${second}`,
      sessionId: second ?? '',
      status: 'failed',
      text: 'RUN_FAILED: 本轮运行失败（接口 500）',
    })

    const outcomes = await pending
    expect(outcomes.map((item) => item.status)).toEqual(['done', 'failed'])
    // The child's own last words stay in `output`; the failure label comes from
    // `status`. Duplicating the text as an error made the parent read it twice.
    expect(outcomes[1]?.output).toContain('接口 500')
    expect(outcomes[1]?.diagnostic).toBeUndefined()
  })

  it('stops the batch at the deadline and says so', async () => {
    const h = harness()
    const outcomes = await h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '慢任务' }],
      timeoutMs: 5,
    })

    expect(outcomes[0]?.status).toBe('timeout')
    expect(outcomes[0]?.diagnostic).toContain('DELEGATION_TIMEOUT')
    // The deadline reason must not masquerade as the child's conclusion.
    expect(outcomes[0]?.output).toBe('')
    expect(h.runtime.cancelled).toHaveLength(1)
  })

  // 超时只属于本批次：children 是全局 Map，不分批就会把一个慢批次的
  // 超时传掤给其他会话正在跑的写任务。
  it('times out only its own batch and leaves other sessions running', async () => {
    const h = harness()
    // A 批次一直跑着，不回应也不设超时。
    const slow = h.service.delegate({
      sessionId: h.parentId,
      runId: 'run-a',
      items: [{ task: 'A 慢任务' }],
    })
    await settle()
    const slowChild = h.runtime.starts[0]?.sessionId ?? ''

    // B 批次属于另一个会话，立即超时。
    const other = h.store.createSession({
      projectId: h.store.getSession(h.parentId)?.projectId ?? '',
      title: '另一个会话',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    })
    const outcomes = await h.service.delegate({
      sessionId: other.id,
      runId: 'run-b',
      items: [{ task: 'B 快超时' }],
      timeoutMs: 5,
    })
    expect(outcomes[0]?.status).toBe('timeout')
    // 只有 B 自己的子会话被取消，A 的没被波及。
    expect(h.runtime.cancelled).toEqual([`run-${h.runtime.starts[1]?.sessionId}`])

    h.service.handleRunFinished({ runId: `run-${slowChild}`, sessionId: slowChild, status: 'done', text: 'A ok' })
    expect((await slow)[0]?.status).toBe('done')
  })

  // 启动慢时期间被取消：startRun 返回后不能把已停的子会话改回 running，
  // 否则父流程已拿到 stopped，它却在后台真实跑完（写任务会改项目）。
  it('does not resurrect a child cancelled while its startRun was in flight', async () => {
    const h = harness()
    let releaseStart: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseStart = resolve
    })
    const original = h.runtime.startRun
    h.runtime.startRun = async (input) => {
      await gate
      return original(input)
    }

    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'run-slow',
      items: [{ task: 'A' }],
    })
    await settle()
    // 此刻 child 还是 starting，没有 runId；取消应该先把它标成 stopped。
    await h.service.cancelForRun('run-slow')
    releaseStart()

    const [outcome] = await pending
    expect(outcome?.status).toBe('stopped')
    // launch 看到已停，会直接把刚拿到的 run 取消掉。
    expect(h.runtime.cancelled).toHaveLength(1)
    expect(h.runtime.starts).toHaveLength(1)
  })

  it('refuses a child session creating grandchildren', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: 'A' }],
    })
    await settle()
    const childId = h.runtime.starts[0]?.sessionId ?? ''
    h.service.handleRunFinished({ runId: `run-${childId}`, sessionId: childId, status: 'done', text: 'ok' })
    await pending

    await expect(
      h.service.delegate({ sessionId: childId, runId: 'child-run', items: [{ task: 'B' }] }),
    ).rejects.toThrow(/^DELEGATION_DEPTH: /)
  })

  it('refuses chat sessions and unbound projects', async () => {
    const h = harness()
    await expect(
      h.service.delegate({ sessionId: h.chatId, runId: 'r', items: [{ task: 'A' }] }),
    ).rejects.toThrow(/^DELEGATION_UNAVAILABLE: /)

    const orphan = h.store.createSession({
      projectId: '',
      title: '无项目',
      channelId: 'ch-1',
      modelId: 'm-1',
      mode: 'agent',
    })
    await expect(
      h.service.delegate({ sessionId: orphan.id, runId: 'r', items: [{ task: 'A' }] }),
    ).rejects.toThrow(/^DELEGATION_UNAVAILABLE: /)
  })

  it('enforces the per-parent concurrency cap', async () => {
    const h = harness()
    const first = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: Array.from({ length: MAX_CHILDREN_PER_PARENT }, (_, index) => ({ task: `任务 ${index}` })),
    })
    await settle()

    await expect(
      h.service.delegate({ sessionId: h.parentId, runId: 'parent-run-2', items: [{ task: '多余' }] }),
    ).rejects.toThrow(/^DELEGATION_LIMIT: /)

    // Close the first batch so the test does not leave dangling promises.
    for (const call of h.runtime.starts) {
      h.service.handleRunFinished({ runId: `run-${call.sessionId}`, sessionId: call.sessionId, status: 'done', text: 'ok' })
    }
    await first
  })

  it('cancels the children of a stopped parent run', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: 'A' }, { task: 'B' }],
    })
    await settle()

    await h.service.cancelForRun('parent-run')
    expect(h.runtime.cancelled).toHaveLength(2)

    // The runtime reports the stopped runs; both children settle as stopped.
    for (const call of h.runtime.starts) {
      h.service.handleRunFinished({ runId: `run-${call.sessionId}`, sessionId: call.sessionId, status: 'stopped' })
    }
    const outcomes = await pending
    expect(outcomes.map((item) => item.status)).toEqual(['stopped', 'stopped'])
  })

  it('reports a runtime refusal as a failed child instead of hanging', async () => {
    const h = harness()
    h.runtime.failNext = 'RUN_LIMIT_REACHED: 同时运行的会话数已达上限'

    const outcomes = await h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: 'A' }],
    })
    expect(outcomes[0]?.status).toBe('failed')
    expect(outcomes[0]?.output).toBe('')
    expect(outcomes[0]?.diagnostic).toContain('RUN_LIMIT_REACHED')
  })
})

describe('DelegationService child policy', () => {
  it('keeps the model-driven delegate path able to write the project', async () => {
    const h = harness()
    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '把标题改短' }],
    })
    await settle()

    const start = h.runtime.starts[0]
    // 老路径不传 policy，但落到运行时必须是项目可写，行为与以前一致。
    expect(start?.grants?.some((grant) => grant.mode === 'write' && grant.source === 'project')).toBe(true)
    expect(start?.planApproval).toBe(true)

    h.service.handleRunFinished({
      runId: `run-${start?.sessionId}`,
      sessionId: start?.sessionId ?? '',
      status: 'done',
      text: '改完了',
    })
    await pending
  })

  it('gives a read-only batch read grants and strips the tools that can still write', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '评估这个需求的工作量' }],
      policy: { writeScope: 'readonly' },
    })
    await settle()

    const start = h.runtime.starts[0]
    const projectGrant = start?.grants?.find((grant) => grant.source === 'project')
    expect(projectGrant?.mode).toBe('read')
    // 只读子会话没有写入可拦，不该再弹方案审批。
    expect(start?.planApproval).toBe(false)
    // grant 只读还不够：bash 不检查 grant 的 mode，必须同时拿掉写类工具。
    expect(start?.toolPolicy?.deny).toEqual(
      expect.arrayContaining(['write', 'edit', 'bash', 'shell_run']),
    )

    h.service.handleRunFinished({
      runId: `run-${start?.sessionId}`,
      sessionId: start?.sessionId ?? '',
      status: 'done',
      text: '约两天',
    })
    await pending
  })

  it('cannot be talked out of the read-only deny list by the caller', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '评估' }],
      // 调用方只能追加禁用项，不能把自己需要的写类工具从默认禁列表里划掉。
      policy: { writeScope: 'readonly', toolPolicy: { allow: ['read', 'bash'] } },
    })
    await settle()

    const start = h.runtime.starts[0]
    expect(start?.toolPolicy?.allow).toEqual(['read', 'bash'])
    expect(start?.toolPolicy?.deny).toContain('bash')

    h.service.handleRunFinished({
      runId: `run-${start?.sessionId}`,
      sessionId: start?.sessionId ?? '',
      status: 'done',
      text: '完成',
    })
    await pending
  })

  it('records the write scope on the child session so later turns keep it', async () => {
    const h = harness()
    const readonly = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '评估' }],
      policy: { writeScope: 'readonly' },
    })
    await settle()
    const readonlyChild = h.store.getSession(h.runtime.starts[0]?.sessionId ?? '')
    // 档位要跟着会话走：用户之后在子会话里发言时，授权按它算，不能回头提权。
    expect(readonlyChild?.childWriteScope).toBe('readonly')
    h.service.handleRunFinished({
      runId: `run-${readonlyChild?.id}`,
      sessionId: readonlyChild?.id ?? '',
      status: 'done',
      text: '好的',
    })
    await readonly

    const writing = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'parent-run-2',
      items: [{ task: '改代码' }],
      policy: { writeScope: 'project-write' },
    })
    await settle()
    const writingChild = h.store.getSession(h.runtime.starts[1]?.sessionId ?? '')
    expect(writingChild?.childWriteScope).toBe('project-write')
    h.service.handleRunFinished({
      runId: `run-${writingChild?.id}`,
      sessionId: writingChild?.id ?? '',
      status: 'done',
      text: '改完了',
    })
    await writing
  })

  it('passes the role prompt to the child run instead of the task text', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '看看前端改动面' }],
      policy: { writeScope: 'readonly', rolePrompt: '你是 Vue 3 前端专家。' },
    })
    await settle()

    const start = h.runtime.starts[0]
    expect(start?.rolePrompt).toBe('你是 Vue 3 前端专家。')
    // 角色走系统提示，不跟任务混成一条用户消息。
    expect(start?.input).not.toContain('你是 Vue 3 前端专家。')

    h.service.handleRunFinished({
      runId: `run-${start?.sessionId}`,
      sessionId: start?.sessionId ?? '',
      status: 'done',
      text: '三个文件',
    })
    await pending
  })
})

describe('sanitizeDiagnostic', () => {
  it('keeps the file name but drops the absolute path', () => {
    const text = 'ENOENT: no such file or directory, open /Users/someone/project/src/index.ts'

    const diagnostic = sanitizeDiagnostic(text)

    expect(diagnostic).toContain('index.ts')
    expect(diagnostic).not.toContain('/Users/someone')
    expect(diagnostic).not.toContain('project/src')
  })

  it('bounds the length and flattens whitespace', () => {
    const diagnostic = sanitizeDiagnostic(`boom\n\n  ${'x'.repeat(9000)}`, 100)

    expect(diagnostic.length).toBeLessThanOrEqual(101)
    expect(diagnostic).not.toContain('\n')
    expect(diagnostic.endsWith('…')).toBe(true)
  })

  it('leaves a short plain reason untouched', () => {
    expect(sanitizeDiagnostic('RUN_LIMIT_REACHED: 同时运行的会话数已达上限')).toBe(
      'RUN_LIMIT_REACHED: 同时运行的会话数已达上限',
    )
  })
})

describe('DelegationService auto mode inheritance', () => {
  it('links the child to its parent before starting the run', async () => {
    const h = harness()
    const links: string[][] = []
    h.service.setInteractions({
      inheritAutoMode(child, parent) {
        expect(h.runtime.starts).toHaveLength(0)
        links.push([child, parent])
      },
    })

    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '统计文件数' }],
    })
    await settle()
    const childId = h.runtime.starts[0]?.sessionId ?? ''
    h.service.handleRunFinished({ runId: `run-${childId}`, sessionId: childId, status: 'done', text: 'ok' })
    await pending

    expect(links).toEqual([[childId, h.parentId]])
  })
})

describe('DelegationService memory scope', () => {
  it('子会话只继承父会话项目的记忆，不拿其他项目、父会话私有与待确认的历史条目', async () => {
    const h = harness()
    h.memory.add({ text: '所有项目都回复中文', source: 'user' })
    h.memory.add({ text: '本项目使用 Bun', source: 'user', projectId: h.projectId })
    h.memory.add({ text: '其他项目使用 pnpm', source: 'user', projectId: 'other-project' })
    h.memory.add({ text: '父会话的临时要求', source: 'user', sessionId: h.parentId })
    h.memory.add({ text: '旧版自动推断条目', source: 'inferred', legacyInferred: true })

    const pending = h.service.delegate({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '统计 src 下的文件数', title: '文件统计' }],
    })
    await settle()

    const texts = h.runtime.starts[0]?.memoryTexts ?? []
    expect(texts).toContain('所有项目都回复中文')
    expect(texts).toContain('本项目使用 Bun')
    expect(texts).not.toContain('其他项目使用 pnpm')
    expect(texts).not.toContain('父会话的临时要求')
    expect(texts).not.toContain('旧版自动推断条目')

    const start = h.runtime.starts[0]
    h.service.handleRunFinished({
      runId: `run-${start?.sessionId}`,
      sessionId: start?.sessionId ?? '',
      status: 'done',
      text: '完成',
    })
    await pending
  })

  it('只读子会话的工具策略不含记忆写入工具（只保留 memory_list）', async () => {
    const h = harness()
    const pending = h.service.delegateWith({
      sessionId: h.parentId,
      runId: 'parent-run',
      items: [{ task: '评估这个需求的工作量' }],
      policy: { writeScope: 'readonly' },
    })
    await settle()

    const deny = h.runtime.starts[0]?.toolPolicy?.deny ?? []
    expect(deny).toEqual(
      expect.arrayContaining(['memory_add', 'memory_update', 'memory_delete']),
    )
    expect(deny).not.toContain('memory_list')

    const start = h.runtime.starts[0]
    h.service.handleRunFinished({
      runId: `run-${start?.sessionId}`,
      sessionId: start?.sessionId ?? '',
      status: 'done',
      text: '完成',
    })
    await pending
  })
})

describe('子任务授权和运行预算', () => {
  it.each(['readonly', 'project-write'] as const)('按 %s 档位继承有效引用，排除待授权引用', async (writeScope) => {
    const h = harness()
    const links = ['src', 'docs', 'pending'].map((name) => {
      const path = join(tempRoot!, name)
      mkdirSync(path)
      return {
        id: name, path, name, kind: 'dir' as const, addedAt: 1, authorizedAt: 1,
        mode: name === 'docs' ? 'read' as const : 'write' as const,
        authorizationPending: name === 'pending',
      }
    })
    h.store.setLinkedRoots(h.projectId, links)
    const pending = h.service.delegateWith({
      sessionId: h.parentId, runId: 'parent', items: [{ task: '分析' }], policy: { writeScope },
    })
    await settle()
    const child = h.runtime.starts[0]!
    const grants = child.grants!.filter((g) => g.source === 'project')
    expect(grants.map((g) => [g.root.split('/').pop(), g.mode])).toEqual([
      ['project', writeScope === 'readonly' ? 'read' : 'write'],
      ['src', writeScope === 'readonly' ? 'read' : 'write'],
      ['docs', 'read'],
    ])
    h.service.handleRunFinished({ sessionId: child.sessionId, runId: 'run-' + child.sessionId, status: 'done', text: 'ok' })
    await pending
  })

  it('独立刷新活跃子任务，空闲任务先超时，持续活跃也不能越过整批上限', async () => {
    const h = harness()
    vi.useFakeTimers()
    const pending = h.service.delegate({
      sessionId: h.parentId, runId: 'parent', items: [{ task: '分析 A' }, { task: '分析 B' }],
    })
    await vi.advanceTimersByTimeAsync(0)
    const [active, idle] = h.runtime.starts.map((s) => 'run-' + s.sessionId)
    expect(active).toBeTruthy()
    expect(idle).toBeTruthy()
    for (let i = 1; i <= 11; i++) {
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      h.service.markChildProgress(active!)
      if (i >= 2) expect(h.runtime.cancelled).toEqual([idle])
    }
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    const results = await pending
    expect(h.runtime.cancelled).toEqual([idle, active])
    expect(results[0]?.diagnostic).toContain('3600 秒')
    expect(results[1]?.diagnostic).toContain('无运行进展')
  })
})
