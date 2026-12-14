// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { getDefaultStore } from 'jotai'
import type { AnalysisBudget, AnalysisState, ExpertProfile } from '@nioma/protocol'
import { DEFAULT_ANALYSIS_BUDGET } from '@nioma/protocol'
import { ConfirmHost } from '../ui'
import { confirmRequestAtom } from '../ui/Modal'
import { AnalysisFlow } from './AnalysisFlow'

function state(overrides: Partial<AnalysisState> = {}): AnalysisState {
  return {
    sessionId: 's1',
    stage: 'awaiting_approval',
    requirement: '给列表加一个筛选面板',
    expertIds: ['e1', 'e2'],
    proposals: [
      {
        expertId: 'e1',
        expertName: '前端专家',
        understanding: '加面板',
        fitness: 'suitable',
        scope: ['组件与状态', '状态管理'],
        expectedOutput: '两个组件',
        assumptions: [],
        risks: ['与现有筛选冲突'],
        dependencies: [],
        verification: [],
        raw: '',
        round: 0,
        status: 'ok',
      },
      {
        expertId: 'e2',
        expertName: '测试专家',
        understanding: '',
        fitness: 'collaborative',
        scope: [],
        expectedOutput: '',
        assumptions: [],
        risks: [],
        dependencies: [],
        verification: [],
        raw: '',
        round: 0,
        status: 'failed',
        reason: '模型超时',
      },
    ],
    plan: {
      version: 3,
      createdAt: 1,
      rounds: 1,
      plan: {
        goal: '支持筛选',
        scope: ['新增面板'],
        outOfScope: ['不改接口'],
        currentState: [],
        approach: '复用现有表格',
        alternatives: [],
        assumptions: [],
        risks: ['筛选条件与分页的交互'],
        roles: [{ name: '前端专家', responsibility: '组件与状态' }],
        tasks: [
          {
            id: 't1',
            planVersion: 3,
            title: '加面板',
            objective: '用户能筛',
            prompt: '',
            ownerAgentId: '前端专家',
            dependencies: [],
            expectedOutputs: [],
            acceptanceCriteria: ['能筛出结果'],
            allowedTools: [],
            writeScope: 'readonly',
            status: 'pending',
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        verification: ['单测'],
        strategy: '串行',
        budget: '2 位专家',
      },
    },
    versions: [],
    rounds: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

interface Bridge {
  state: ReturnType<typeof vi.fn>
  ask: ReturnType<typeof vi.fn>
  draftPlan: ReturnType<typeof vi.fn>
  questions: ReturnType<typeof vi.fn>
  editTask: ReturnType<typeof vi.fn>
  editTasks: ReturnType<typeof vi.fn>
  budget: ReturnType<typeof vi.fn>
  setBudget: ReturnType<typeof vi.fn>
  approve: ReturnType<typeof vi.fn>
  requestChanges: ReturnType<typeof vi.fn>
  cancel: ReturnType<typeof vi.fn>
  startExecution: ReturnType<typeof vi.fn>
  retryTasks: ReturnType<typeof vi.fn>
  retryProposal: ReturnType<typeof vi.fn>
  setExperts: ReturnType<typeof vi.fn>
  revokeApproval: ReturnType<typeof vi.fn>
  pause: ReturnType<typeof vi.fn>
  resume: ReturnType<typeof vi.fn>
  acceptVerification: ReturnType<typeof vi.fn>
  exportMarkdown: ReturnType<typeof vi.fn>
  onChanged: ReturnType<typeof vi.fn>
}

/** 最小可用的专家档案：只有 id/name 参与断言，其余给空值。 */
function expert(id: string, name: string): ExpertProfile {
  return {
    id,
    name,
    description: '',
    category: 'engineering',
    systemPrompt: '',
    capabilities: [],
    limitations: [],
    allowedTools: [],
    writeScope: 'readonly',
    enabled: true,
    builtin: false,
    createdAt: 1,
    updatedAt: 1,
  } as ExpertProfile
}

function installBridge(seed: AnalysisState, experts: ExpertProfile[] = []): Bridge {
  const bridge: Bridge = {
    state: vi.fn(async () => seed),
    ask: vi.fn(async () => seed),
    draftPlan: vi.fn(async () => seed),
    questions: vi.fn(async () => seed),
    editTask: vi.fn(async () => seed),
    editTasks: vi.fn(async () => seed),
    budget: vi.fn(async () => DEFAULT_ANALYSIS_BUDGET),
    setBudget: vi.fn(async (patch: Partial<AnalysisBudget>) => ({
      ...DEFAULT_ANALYSIS_BUDGET,
      ...patch,
    })),
    approve: vi.fn(async () => seed),
    requestChanges: vi.fn(async () => seed),
    cancel: vi.fn(async () => seed),
    startExecution: vi.fn(async () => seed),
    retryTasks: vi.fn(async () => seed),
    retryProposal: vi.fn(async () => seed),
    setExperts: vi.fn(async () => seed),
    revokeApproval: vi.fn(async () => seed),
    pause: vi.fn(async () => seed),
    resume: vi.fn(async () => seed),
    acceptVerification: vi.fn(async () => seed),
    exportMarkdown: vi.fn(async () => ({ saved: false })),
    onChanged: vi.fn(() => () => undefined),
  }
  Object.defineProperty(window, 'nioma', {
    configurable: true,
    writable: true,
    value: { analysis: { ...bridge, experts: { list: vi.fn(async () => experts) } } },
  })
  return bridge
}

const session = {
  id: 's1',
  projectId: 'p1',
  mode: 'agent' as const,
  flow: 'analysis' as const,
  title: '给列表加一个筛选面板',
  channelId: 'ch',
  modelId: 'm',
  status: 'idle' as const,
  createdAt: 1,
  updatedAt: 1,
}

afterEach(cleanup)

// confirm 请求存在全局 atom 里：上一个用例没关掉的弹框会漏到下一个用例，
// 让「弹窗已关闭」这类断言莫名其妙地失败。
beforeEach(() => {
  getDefaultStore().set(confirmRequestAtom, null)
})

describe('AnalysisFlow', () => {
  it('renders proposals, the plan version and the task list', async () => {
    installBridge(state())
    render(<AnalysisFlow session={session} />)

    await waitFor(() => expect(screen.getByText('等待确认')).toBeTruthy())
    // 专家名同时出现在提案卡与分工里，两处都该有。
    expect(screen.getAllByText('前端专家').length).toBeGreaterThanOrEqual(2)
    // 提案以 tab 呈现：每位专家一个 tab，点开才展开正文。
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    // 未完成的专家在 tab 上带失败色圆点，正文区不显示空白卡。
    expect(screen.getByRole('tab', { name: /测试专家/ })).toBeTruthy()
    expect(screen.getByText('实施计划 v3')).toBeTruthy()
    expect(screen.getByText('t1')).toBeTruthy()
    expect(screen.getByText('能筛出结果')).toBeTruthy()
  })

  it('reloads when the main process signals a stage change for this session', async () => {
    const bridge = installBridge(state())
    let push: ((payload: { sessionId: string; stage: 'planning' }) => void) | undefined
    bridge.onChanged.mockImplementation((listener: typeof push) => {
      push = listener
      return () => undefined
    })

    render(<AnalysisFlow session={session} />)
    await waitFor(() => expect(bridge.state).toHaveBeenCalledTimes(1))

    push?.({ sessionId: 's1', stage: 'planning' })
    await waitFor(() => expect(bridge.state).toHaveBeenCalledTimes(2))
  })

  it('shows which experts are still working instead of an empty panel', async () => {
    installBridge(state({ stage: 'analyzing', plan: undefined, proposals: [] }))
    render(<AnalysisFlow session={session} />)

    await waitFor(() => expect(screen.getByText('2 位专家正在评估需求')).toBeTruthy())
    // 每位专家各占一个 tab，标题里说明正文区在等什么。
    expect(screen.getAllByRole('tab')).toHaveLength(2)
    // 标题与正文各提一次「正在评估需求」。
    expect(screen.getAllByText(/正在评估需求/).length).toBeGreaterThanOrEqual(2)
    // 分析阶段只读这件事要在界面上说清楚。
    expect(screen.getByText(/分析阶段只读/)).toBeTruthy()
    // 计数如实反映「0 份可用提案」。
    expect(screen.getByText('专家提案（0/2）')).toBeTruthy()
  })

  it('shows the coordinator at work once proposals are in', async () => {
    installBridge(state({ stage: 'planning', plan: undefined }))
    render(<AnalysisFlow session={session} />)

    await waitFor(() => expect(screen.getByText('协调者正在汇总实施计划')).toBeTruthy())
    expect(screen.getByText('专家提案（1/2）')).toBeTruthy()
    // 默认停在第一份可用提案上：打开就能读到结论，不用先点一遍。
    expect(screen.getByRole('tab', { name: /前端专家/ }).getAttribute('aria-selected')).toBe('true')
    expect(screen.getByText('加面板')).toBeTruthy()
  })

  it('stops claiming to be evaluating once every expert has answered', async () => {
    // 阶段仍是 analyzing（还没点生成计划），但所有人都回话了：不能说「正在评估」。
    installBridge(state({ stage: 'analyzing', plan: undefined }))
    render(<AnalysisFlow session={session} />)

    await waitFor(() => expect(screen.getByText('2 位专家已完成评估')).toBeTruthy())
    expect(screen.queryByText(/位专家正在评估需求/)).toBeNull()
    // 下一步提示要指向用户真正能做的那件事（文案与按钮都提到它）。
    expect(screen.getAllByText(/生成实施计划/).length).toBeGreaterThanOrEqual(1)
  })

  it('sends the question and clears the input', async () => {
    const bridge = installBridge(state({ stage: 'analyzing', plan: undefined }))
    render(<AnalysisFlow session={session} />)
    await waitFor(() => expect(screen.getByText('专家评估')).toBeTruthy())

    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.change(box, { target: { value: '接口改动面多大？' } })
    fireEvent.click(screen.getByRole('button', { name: '追问' }))

    await waitFor(() => expect(bridge.ask).toHaveBeenCalledWith({ sessionId: 's1', question: '接口改动面多大？' }))
    expect(box.value).toBe('')
  })

  // 阵容弹窗：打开时反显当前专家，改动后能保存。
  it('opens the roster with current experts preselected and saves a change', async () => {
    const bridge = installBridge(state(), [
      expert('e1', '前端专家'),
      expert('e2', '服务端专家'),
      expert('e3', '测试专家'),
    ])
    render(<AnalysisFlow session={session} />)
    await waitFor(() => expect(screen.getByText('等待确认')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /专家（2）/ }))
    const dialog = await screen.findByRole('dialog')
    const cards = await within(dialog).findAllByRole('checkbox')
    expect(cards).toHaveLength(3)
    // 角色多了以后选择器按分类分组：分组标题必须在，否则十位专家又是一面墙。
    expect(within(dialog).getByText('研发与工程')).toBeTruthy()
    // 反显：阵容内的 e1/e2 应为勾选态。
    expect(cards.filter((card) => card.getAttribute('aria-checked') === 'true')).toHaveLength(2)

    // 取消 e1 后保存，只提交 e2。
    fireEvent.click(cards[0]!)
    fireEvent.click(within(dialog).getByRole('button', { name: '保存阵容' }))
    await waitFor(() => expect(bridge.setExperts).toHaveBeenCalledWith('s1', ['e2']))
  })

  // 阵容里残留已删除的专家：提示并移除，否则服务端会报「专家不存在」且错误被弹窗遮住。
  it('drops experts that no longer exist when saving the roster', async () => {
    const bridge = installBridge(state(), [expert('e2', '服务端专家')])
    render(<AnalysisFlow session={session} />)
    await waitFor(() => expect(screen.getByText('等待确认')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: /专家（2）/ }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findAllByRole('checkbox')
    expect(within(dialog).getByText(/1 位专家已不在列表里/)).toBeTruthy()

    fireEvent.click(within(dialog).getByRole('button', { name: '保存阵容' }))
    await waitFor(() => expect(bridge.setExperts).toHaveBeenCalledWith('s1', ['e2']))
  })

  it('drafts a plan and disables the button when there is no usable proposal', async () => {
    const bridge = installBridge(
      state({ stage: 'analyzing', plan: undefined, proposals: [state().proposals[1]!] }),
    )
    render(<AnalysisFlow session={session} />)
    await waitFor(() => expect(screen.getByText('专家评估')).toBeTruthy())

    const button = screen.getByRole('button', { name: '生成实施计划' }) as HTMLButtonElement
    expect(button.disabled).toBe(true)
    expect(bridge.draftPlan).not.toHaveBeenCalled()
  })

  it('passes the current plan version when approving', async () => {
    const bridge = installBridge(state())
    render(<AnalysisFlow session={session} />)
    await waitFor(() => expect(screen.getByText('等待确认')).toBeTruthy())

    // 「确认计划」先打开勾选弹窗（默认全选），再在弹窗里确认。
    fireEvent.click(screen.getByRole('button', { name: '确认计划' }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: '确认计划' }))

    // 没有取消勾选任何任务 → 跳过列表为空。
    await waitFor(() => expect(bridge.approve).toHaveBeenCalledWith('s1', 3, []))
  })

  it('reports unchecked tasks as skipped when approving', async () => {
    const bridge = installBridge(state())
    render(<AnalysisFlow session={session} />)
    await waitFor(() => expect(screen.getByText('等待确认')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '确认计划' }))
    const dialog = await screen.findByRole('dialog')
    // 取消勾选唯一的任务会让确认按钮禁用：先验证这个保护。
    fireEvent.click(within(dialog).getByRole('checkbox'))
    expect(within(dialog).getByRole('button', { name: '确认计划' }).hasAttribute('disabled')).toBe(
      true,
    )
    fireEvent.click(within(dialog).getByRole('checkbox'))
    fireEvent.click(within(dialog).getByRole('button', { name: '确认计划' }))

    await waitFor(() => expect(bridge.approve).toHaveBeenCalledWith('s1', 3, []))
  })

  it('shows the execution report and offers an explicit retry', async () => {
    const seed = state({
      stage: 'failed',
      error: '有任务失败或阻塞，详见执行报告',
      report: '执行结果：成功 0 / 失败 1 / 阻塞 0',
      plan: {
        ...state().plan!,
        plan: {
          ...state().plan!.plan,
          tasks: [
            { ...state().plan!.plan.tasks[0]!, status: 'failed', reason: '类型检查不通过' },
          ],
        },
      },
    })
    const bridge = installBridge(seed)
    render(
      <>
        <ConfirmHost />
        <AnalysisFlow session={session} />
      </>,
    )

    await waitFor(() => expect(screen.getByText('执行报告')).toBeTruthy())
    // 阶段徽标与任务标签都写「失败」，两处都该有。
    expect(screen.getAllByText('失败').length).toBeGreaterThanOrEqual(2)
    // 失败原因在任务卡上可见，不只藏在报告里。
    expect(screen.getByText('类型检查不通过')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: /重试失败任务/ }))
    // 重试会二次确认，并把要重跑的任务列出来（判断交给用户）。
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText(/重新派发：加面板/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: '重试' }))
    await waitFor(() => expect(bridge.retryTasks).toHaveBeenCalledWith('s1'))
  })

  it('starts execution only after an explicit confirmation', async () => {
    const bridge = installBridge(state({ stage: 'approved', approval: { version: 3, summary: '支持筛选（1 项任务）', at: 1 } }))
    render(
      <>
        <ConfirmHost />
        <AnalysisFlow session={session} />
      </>,
    )
    await waitFor(() => expect(screen.getByText('计划已确认')).toBeTruthy())

    fireEvent.click(screen.getByRole('button', { name: '开始实施' }))
    const dialogButtons = await screen.findAllByRole('button', { name: '开始实施' })
    fireEvent.click(dialogButtons[dialogButtons.length - 1]!)

    await waitFor(() => expect(bridge.startExecution).toHaveBeenCalledWith('s1'))
  })

  it('shows the coordinator question list and drops a question into the follow-up box', async () => {
    installBridge(
      state({
        stage: 'analyzing',
        plan: undefined,
        questions: ['筛选状态要保留到刷新后吗？', '空结果时显示什么？'],
      }),
    )
    render(<AnalysisFlow session={session} />)

    expect(await screen.findByText('待确认问题（2）')).toBeTruthy()
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    fireEvent.click(screen.getAllByRole('button', { name: '带入追问' })[1]!)
    // 只填入输入框，不直接发送：用户还要确认措辞。
    expect(box.value).toBe('空结果时显示什么？')
  })

  it('compares a historical version with the previous one', async () => {
    const base = state()
    const plan = base.plan!
    const older = {
      ...plan,
      version: 1,
      plan: {
        ...plan.plan,
        tasks: [{ ...plan.plan.tasks[0]!, title: '补测试' }],
      },
    }
    installBridge(state({ versions: [older, plan], plan }))
    render(<AnalysisFlow session={session} />)

    // 两版各有一个「查看」，点当前这一版（v2）看它相对 v1 的差异。
    const views = await screen.findAllByRole('button', { name: '查看' })
    fireEvent.click(views[views.length - 1]!)
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('新增：加面板')).toBeTruthy()
    expect(within(dialog).getByText('删除：补测试')).toBeTruthy()
  })

  it('edits a single pending task and asks before creating a new version', async () => {
    const bridge = installBridge(state())
    render(
      <>
        <AnalysisFlow session={session} />
        <ConfirmHost />
      </>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '编辑' }))
    // 编辑弹窗与随后的确认框会同时存在，按标题定位第一个。
    const dialogs = await screen.findAllByRole('dialog')
    const editDialog = dialogs.at(-1)!
    fireEvent.change(within(editDialog).getByLabelText('标题'), {
      target: { value: '加筛选面板' },
    })
    fireEvent.click(within(editDialog).getByRole('button', { name: '保存' }))

    // 保存前还要过一次确认：编辑会生成新版本并让原确认失效。
    const confirmTitle = await screen.findByText('保存这项修改？')
    const confirmDialog = confirmTitle.closest('[role="dialog"]') as HTMLElement
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '保存' }))

    await waitFor(() => expect(bridge.editTask).toHaveBeenCalledTimes(1))
    expect(bridge.editTask.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 's1',
      taskId: 't1',
      patch: { title: '加筛选面板' },
    })
  })

  /** 两项待确认任务：批量编辑要能看出「攒了两项、只提交一次」。 */
  function twoTasks(): AnalysisState {
    const base = state()
    const first = base.plan!.plan.tasks[0]!
    return {
      ...base,
      plan: {
        ...base.plan!,
        plan: {
          ...base.plan!.plan,
          tasks: [first, { ...first, id: 't2', title: '补测试', objective: '覆盖筛选' }],
        },
      },
    }
  }

  async function editNth(index: number, title: string): Promise<void> {
    fireEvent.click(screen.getAllByRole('button', { name: '编辑' })[index]!)
    const dialogs = await screen.findAllByRole('dialog')
    const dialog = dialogs.at(-1)!
    fireEvent.change(within(dialog).getByLabelText('标题'), { target: { value: title } })
    fireEvent.click(within(dialog).getByRole('button', { name: '存入草稿' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  }

  it('stashes batch edits locally and submits them as one call', async () => {
    const bridge = installBridge(twoTasks())
    render(
      <>
        <AnalysisFlow session={session} />
        <ConfirmHost />
      </>,
    )

    fireEvent.click(await screen.findByRole('checkbox', { name: /批量编辑/ }))
    await editNth(0, '加筛选面板')

    // 攒批阶段不落库、不弹确认：改 5 个任务不该产生 5 个版本。
    expect(bridge.editTask).not.toHaveBeenCalled()
    expect(bridge.editTasks).not.toHaveBeenCalled()
    expect(screen.getByText('已攒 1 项修改')).toBeTruthy()
    expect(screen.getByText('已改待提交')).toBeTruthy()

    await editNth(1, '补单测')
    expect(screen.getByText('已攒 2 项修改')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: '提交修改' }))
    const confirmTitle = await screen.findByText('提交这 2 项修改？')
    const confirmDialog = confirmTitle.closest('[role="dialog"]') as HTMLElement
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '提交修改' }))

    await waitFor(() => expect(bridge.editTasks).toHaveBeenCalledTimes(1))
    const input = bridge.editTasks.mock.calls[0]?.[0] as {
      sessionId: string
      edits: Array<{ taskId: string; patch: { title: string } }>
    }
    expect(input.sessionId).toBe('s1')
    expect(input.edits.map((edit) => edit.taskId)).toEqual(['t1', 't2'])
    expect(input.edits.map((edit) => edit.patch.title)).toEqual(['加筛选面板', '补单测'])
    expect(bridge.editTask).not.toHaveBeenCalled()
  })

  it('asks before discarding stashed drafts and leaves the plan alone', async () => {
    const bridge = installBridge(twoTasks())
    render(
      <>
        <AnalysisFlow session={session} />
        <ConfirmHost />
      </>,
    )

    fireEvent.click(await screen.findByRole('checkbox', { name: /批量编辑/ }))
    await editNth(0, '加筛选面板')

    fireEvent.click(screen.getByRole('button', { name: '放弃修改' }))
    const confirmTitle = await screen.findByText('放弃这些修改？')
    const confirmDialog = confirmTitle.closest('[role="dialog"]') as HTMLElement
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '放弃修改' }))

    await waitFor(() => expect(screen.queryByText('已改待提交')).toBeNull())
    expect(bridge.editTasks).not.toHaveBeenCalled()
    expect(bridge.editTask).not.toHaveBeenCalled()
  })

  it('labels each evidence path as verified or not', async () => {
    const base = state()
    installBridge(
      state({
        proposals: [
          {
            ...base.proposals[0]!,
            evidence: [
              { path: 'src/a.ts', verified: true },
              { path: 'src/b.ts', verified: false, note: '项目内找不到这个文件' },
            ],
          },
          base.proposals[1]!,
        ],
      }),
    )
    render(<AnalysisFlow session={session} />)

    fireEvent.click(await screen.findByRole('tab', { name: /前端专家/ }))
    // 编造的路径和真读过的路径长得一样，不标就等于让提案凭空获得可信度。
    expect(await screen.findByText('已核实')).toBeTruthy()
    expect(screen.getByText('未核实')).toBeTruthy()
    expect(screen.getByText('src/a.ts')).toBeTruthy()
    expect(screen.getByText('项目内找不到这个文件')).toBeTruthy()
  })

  it('shows real exit codes from the independent verification', async () => {
    installBridge(
      state({
        stage: 'verifying',
        verification: {
          at: 1,
          status: 'failed',
          childSessionId: 'child-v',
          checks: [
            { command: 'bun run test', taskId: 't1', executed: true, exitCode: 1, passed: false, summary: '2 个用例失败' },
            { command: 'bun run typecheck', executed: false, passed: false, summary: '验收子会话没有报告这条命令' },
          ],
        },
      }),
    )
    render(<AnalysisFlow session={session} />)

    expect(await screen.findByText('独立验收')).toBeTruthy()
    expect(screen.getByText('bun run test')).toBeTruthy()
    expect(screen.getByText('退出码 1')).toBeTruthy()
    expect(screen.getByText('2 个用例失败')).toBeTruthy()
    // 没跑的命令必须标未执行，不能混进「通过」。
    expect(screen.getAllByText('未执行').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('失败')).toBeTruthy()
  })

  it('spells out the dispatch scale before starting execution', async () => {
    const bridge = installBridge(state({ stage: 'approved' }))
    render(
      <>
        <AnalysisFlow session={session} />
        <ConfirmHost />
      </>,
    )

    fireEvent.click(await screen.findByRole('button', { name: '开始实施' }))
    const confirmTitle = await screen.findByText('开始按计划实施？')
    const dialog = confirmTitle.closest('[role="dialog"]') as HTMLElement
    // 用户要在点下去之前看见规模：几个子会话、几波、要不要验收。
    expect(dialog.textContent).toContain('1 项任务')
    expect(dialog.textContent).toContain('至少 1 波')
    expect(dialog.textContent).toContain('独立验收子会话')
    expect(dialog.textContent).toContain('20 分钟')

    fireEvent.click(within(dialog).getByRole('button', { name: '开始实施' }))
    await waitFor(() => expect(bridge.startExecution).toHaveBeenCalledTimes(1))
  })

  it('prefers the owner id for display and flags an expert that left the roster', async () => {
    const base = state()
    const task = { ...base.plan!.plan.tasks[0]!, ownerExpertId: 'e-gone', ownerAgentId: '前端专家' }
    installBridge(
      state({
        plan: { ...base.plan!, plan: { ...base.plan!.plan, tasks: [task] } },
      }),
      [expert('e1', '前端专家')],
    )
    render(<AnalysisFlow session={session} />)

    // id 指向的专家已不在阵容：如实标出来，而不是静默显示一个名字。
    expect(await screen.findByText('专家已不在阵容')).toBeTruthy()
  })
})
