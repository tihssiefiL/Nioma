import { describe, expect, it } from 'vitest'
import { DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT } from '@nioma/protocol'
import type { AnalysisState, ExpertProfile } from '@nioma/protocol'
import {
  buildPlanTask,
  buildProposalTask,
  buildQuestionsTask,
  buildVerificationTask,
  collectVerificationCommands,
  extractJsonObject,
  parsePlan,
  parseProposal,
  parseQuestions,
  parseVerification,
  planSummary,
  renderPlanMarkdown,
} from './analysis-text'

const expert: ExpertProfile = {
  id: 'e-1',
  name: '前端专家',
  description: '评估前端改动面',
  category: 'engineering',
  systemPrompt: '你是前端专家',
  capabilities: ['vue3'],
  limitations: ['不做后端'],
  allowedTools: ['read'],
  writeScope: 'readonly',
  enabled: true,
  createdAt: 1,
  updatedAt: 1,
}

describe('extractJsonObject', () => {
  it('reads a fenced json block surrounded by prose', () => {
    const raw = '我的判断如下。\n\n```json\n{"goal":"做一件事"}\n```\n\n以上。'
    expect(extractJsonObject(raw)).toEqual({ goal: '做一件事' })
  })

  it('falls back to the outermost braces when there is no fence', () => {
    expect(extractJsonObject('前言 {"a":1} 后记')).toEqual({ a: 1 })
  })

  // 输出被 token 上限截断是常态：JSON 只差一个结尾时，前面的内容不该整份作废。
  it('salvages a JSON object that was cut off mid-string', () => {
    const raw = [
      '先说明一下思路。',
      '```json',
      '{"goal":"做一个博客","scope":["列表","详情"],"tasks":[{"title":"建路由","objective":"加页面"},{"title":"接数据","objective":"读本',
    ].join('\n')
    const parsed = extractJsonObject(raw) as {
      goal: string
      scope: string[]
      tasks: Array<{ title: string; objective?: string }>
    }
    expect(parsed.goal).toBe('做一个博客')
    expect(parsed.scope).toEqual(['列表', '详情'])
    // 截断点落在最后一个任务的 objective 里：标题保留，残缺的字符串被丢弃，
    // 不会把半句话当成内容塞进计划。
    expect(parsed.tasks.map((task) => task.title)).toEqual(['建路由', '接数据'])
    expect(parsed.tasks[1]?.objective).toBeUndefined()
  })

  it('salvages when the truncation lands inside an array', () => {
    const raw = '{"goal":"做一件事","scope":["先做 A","再做'
    const parsed = extractJsonObject(raw) as { goal: string; scope: string[] }
    expect(parsed.goal).toBe('做一件事')
    expect(parsed.scope).toEqual(['先做 A'])
  })

  it('throws on output that holds no JSON at all', () => {
    expect(() => extractJsonObject('只有一段中文结论')).toThrow('没有找到可解析的 JSON')
    expect(() => extractJsonObject('   ')).toThrow('输出为空')
  })
})

describe('parseProposal', () => {
  it('keeps the fields the model returned and drops the unknown ones', () => {
    const raw = [
      '可以承担前端部分。',
      '```json',
      JSON.stringify({
        understanding: '加一个筛选面板',
        fitness: 'suitable',
        scope: '组件与状态',
        expectedOutput: '两个组件',
        assumptions: ['接口先不动'],
        risks: ['状态可能与现有筛选冲突'],
        dependencies: ['后端接口'],
        verification: ['单测 + 手动点一遍'],
        somethingElse: 'ignored',
      }),
      '```',
    ].join('\n')

    const proposal = parseProposal(raw, expert)
    expect(proposal).toMatchObject({
      expertId: 'e-1',
      expertName: '前端专家',
      fitness: 'suitable',
      understanding: '加一个筛选面板',
      status: 'ok',
    })
    expect(proposal.risks).toHaveLength(1)
    expect(proposal.raw).toBe(raw)
  })

  it('defaults an unknown fitness instead of failing the whole proposal', () => {
    const raw = '```json\n{"understanding":"x","fitness":"maybe"}\n```'
    expect(parseProposal(raw, expert).fitness).toBe('collaborative')
  })

  it('splits a single-line scope into items but keeps array items as they are', () => {
    const fromArray = parseProposal(
      '```json\n{"understanding":"x","scope":["路由","状态"]}\n```',
      expert,
    )
    expect(fromArray.scope).toEqual(['路由', '状态'])

    // 老输出把清单写成一个字符串：按换行拆，至少能在界面上分条显示。
    const fromText = parseProposal(
      '```json\n{"understanding":"x","scope":"路由\\n状态\\n样式"}\n```',
      expert,
    )
    expect(fromText.scope).toEqual(['路由', '状态', '样式'])

    // 单行字符串保持一条，不硬造结构。
    const oneLine = parseProposal('```json\n{"understanding":"x","scope":"只做前端"}\n```', expert)
    expect(oneLine.scope).toEqual(['只做前端'])
  })

  it('treats an empty object as a failure so the UI shows no blank card', () => {
    expect(() => parseProposal('```json\n{}\n```', expert)).toThrow('提案没有任何字段')
  })
})

describe('parsePlan', () => {
  it('assigns task ids, the plan version and a pending status', () => {
    const raw = JSON.stringify({
      goal: '支持导出',
      tasks: [
        { title: '加导出按钮', objective: '按钮触发导出' },
        { title: '写导出逻辑', objective: '生成 CSV', dependencies: ['t1'] },
      ],
    })

    const plan = parsePlan(raw, 3, 1000)
    expect(plan.tasks.map((task) => task.id)).toEqual(['t1', 't2'])
    expect(plan.tasks[0]).toMatchObject({ planVersion: 3, status: 'pending', writeScope: 'readonly' })
    expect(plan.tasks[1]?.dependencies).toEqual(['t1'])
  })

  it('drops dangling dependencies and self-references', () => {
    const raw = JSON.stringify({
      goal: 'x',
      tasks: [
        { title: 'A', dependencies: ['t9', 't1'] },
        { title: 'B', dependencies: ['t1'] },
      ],
    })

    const plan = parsePlan(raw, 1, 1)
    // t9 不存在；t1 指向自己 —— both must go, or the scheduler waits forever.
    expect(plan.tasks[0]?.dependencies).toEqual([])
    expect(plan.tasks[1]?.dependencies).toEqual(['t1'])
  })

  // 续期时新增任务接在一期编号之后，并且要能引用一期已完成的任务。
  it('offsets new task ids and keeps references to earlier-phase tasks', () => {
    const raw = JSON.stringify({
      goal: '下一期',
      tasks: [
        { title: 'C', objective: 'C', dependencies: ['t1'] },
        { title: 'D', objective: 'D', dependencies: ['t3'] },
      ],
    })

    const plan = parsePlan(raw, 2, 1000, { idOffset: 2, externalIds: ['t1', 't2'] })
    expect(plan.tasks.map((task) => task.id)).toEqual(['t3', 't4'])
    // 一期 t1 保留；本次新增的第一项是 t3，第二项引用它。
    expect(plan.tasks[0]?.dependencies).toEqual(['t1'])
    expect(plan.tasks[1]?.dependencies).toEqual(['t3'])
  })

  // 成环的任务永远等不到：生成计划版本时就拒绝。
  it('rejects a plan with a dependency cycle', () => {
    const raw = JSON.stringify({
      goal: 'x',
      tasks: [
        { title: 'A', dependencies: ['t2'] },
        { title: 'B', dependencies: ['t1'] },
      ],
    })
    expect(() => parsePlan(raw, 1, 1)).toThrow('成环')
  })

  it('requires a goal', () => {
    expect(() => parsePlan(JSON.stringify({ tasks: [] }), 1, 1)).toThrow('计划缺少目标')
  })

  it('honours an explicit project write scope and skips empty tasks', () => {
    const raw = JSON.stringify({
      goal: 'x',
      tasks: [{ title: '改代码', writeScope: 'project' }, { objective: '' }, 'garbage'],
    })

    const plan = parsePlan(raw, 1, 1)
    expect(plan.tasks).toHaveLength(1)
    expect(plan.tasks[0]?.writeScope).toBe('project')
  })
})

describe('prompts', () => {
  it('asks the expert for JSON and states the read-only constraint', () => {
    const task = buildProposalTask('加一个筛选面板', expert)
    expect(task.task).toContain('不要修改任何文件')
    expect(task.task).toContain('```json')
    expect(task.task).toContain('vue3')
    expect(task.title).toBe('评估：前端专家')
  })

  // 默认 4000 字会把提案 JSON 从中间截断，整份提案只能落进 failedProposal。
  it('gives the proposal task the same large output budget as the coordinator', () => {
    expect(buildProposalTask('需求', expert).outputLimit).toBe(DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT)
  })

  // 追问时专家是全新子会话，不给上一轮结论就会重新推理、甚至自相矛盾。
  it('replays the expert previous conclusion on a follow-up', () => {
    const previous = {
      expertId: expert.id,
      expertName: expert.name,
      status: 'ok' as const,
      understanding: '加一个筛选面板',
      fitness: 'suitable' as const,
      scope: ['筛选组件', '状态管理'],
      expectedOutput: '两个组件',
      assumptions: ['接口先不动'],
      risks: ['与现有筛选冲突'],
      dependencies: ['后端接口'],
      verification: ['单测'],
      raw: '',
      round: 0,
    }
    const task = buildProposalTask('需求\n\n【用户追问】\n再加上排序', expert, previous)
    expect(task.task).toContain('你上一轮的结论')
    expect(task.task).toContain('加一个筛选面板')
    expect(task.task).toContain('筛选组件')
    expect(task.task).toContain('与现有筛选冲突')
    expect(task.task).toContain('不要因为重新开始就推翻没有理由改变的判断')
  })

  it('omits the replay section on the first round', () => {
    expect(buildProposalTask('需求', expert).task).not.toContain('你上一轮的结论')
  })

  it('carries the user note into a redraft', () => {
    const task = buildPlanTask('需求', [], { version: 2, note: '任务太粗' })
    expect(task.task).toContain('v2')
    expect(task.task).toContain('任务太粗')
  })

  it('asks for short list items instead of one ①②③ paragraph', () => {
    const task = buildProposalTask('需求', expert)
    // 提示词里必须写清格式，否则模型会把一整套清单串成一段，界面读不出层次。
    expect(task.task).toContain('一条一件事')
    expect(task.task).toContain('不要用 ①②③')
    expect(task.task).toContain('"scope"')
  })

  it('asks for write scope and write tools on tasks that change code', () => {
    const task = buildPlanTask('需求', []).task
    // 样例里必须给出可写的任务，否则模型照抄 readonly，确认后一件代码也改不了。
    expect(task).toContain('writeScope: "project"')
    expect(task).toContain('"writeScope":"project"')
    expect(task).toContain('全部写 readonly 的计划确认后一件代码也改不了')
  })

  it('requires the owner to reuse an expert name verbatim', () => {
    const task = buildPlanTask('需求', []).task
    expect(task).toContain('owner 必须原样使用【专家提案】里出现的专家名')
  })

  it('tells the coordinator not to claim tests passed', () => {
    expect(buildPlanTask('需求', []).task).toContain('不要声称任何测试已经通过')
  })
})

describe('planSummary', () => {
  it('pairs the goal with the task count so an edit changes the string', () => {
    const summary = planSummary({
      goal: '支持导出',
      scope: [],
      outOfScope: [],
      currentState: [],
      approach: '',
      alternatives: [],
      assumptions: [],
      risks: [],
      roles: [],
      tasks: [],
      verification: [],
      strategy: '',
      budget: '',
    })
    expect(summary).toBe('支持导出（0 项任务）')
  })
})

describe('renderPlanMarkdown', () => {
  const state: AnalysisState = {
    sessionId: 's-1',
    stage: 'awaiting_approval',
    requirement: '加一个筛选面板',
    expertIds: ['e-1'],
    proposals: [
      {
        expertId: 'e-1',
        expertName: '前端专家',
        understanding: '加面板',
        fitness: 'suitable',
        scope: ['组件'],
        expectedOutput: '两个组件',
        assumptions: [],
        risks: ['与现有筛选冲突'],
        dependencies: [],
        verification: [],
        raw: '',
        round: 0,
        status: 'ok',
      },
    ],
    plan: {
      version: 2,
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
        risks: [],
        roles: [],
        tasks: [
          {
            id: 't1',
            planVersion: 2,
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
  }

  it('renders the sections a reviewer needs, including the version', () => {
    const markdown = renderPlanMarkdown(state)
    expect(markdown).toContain('## 1. 目标与范围')
    expect(markdown).toContain('计划版本：v2')
    expect(markdown).toContain('**不做**')
    expect(markdown).toContain('### t1 加面板')
    expect(markdown).toContain('验收条件：能筛出结果')
    expect(markdown).toContain('## 专家提案')
    expect(markdown).toContain('前端专家（适合）')
    // 可承担范围按条目渲染，不再压成一行。
    expect(markdown).toContain('- 可承担范围：')
  })

  it('says so when there is no plan yet instead of rendering empty sections', () => {
    const markdown = renderPlanMarkdown({ ...state, plan: undefined, stage: 'analyzing' })
    expect(markdown).toContain('还没有生成计划草案')
    expect(markdown).not.toContain('## 1. 目标与范围')
  })
})

describe('parseQuestions', () => {
  it('reads the questions array', () => {
    expect(parseQuestions('```json\n{"questions":["a","b"]}\n```')).toEqual(['a', 'b'])
  })

  // 模型偶尔写成单数键：结构最简单的一步，不该因一层壳就整份作废。
  it('accepts a singular question key', () => {
    expect(parseQuestions('```json\n{"question":"要不要支持导出？"}\n```')).toEqual([
      '要不要支持导出？',
    ])
  })

  // 输出 markdown 清单时也不丢：只收带列表标记的行，避免把正文当问题。
  it('falls back to markdown list items', () => {
    expect(parseQuestions('我认为需要确认：\n- 导出格式是什么？\n2. 要不要权限校验？')).toEqual([
      '导出格式是什么？',
      '要不要权限校验？',
    ])
  })

  it('still throws when there is nothing list-shaped', () => {
    expect(() => parseQuestions('我建议先确认一下需求。')).toThrow('questions')
  })
})

describe('buildQuestionsTask', () => {
  // 专家声明的假设是提问的最好素材；不渲染给协调者，清单只能凭需求猜。
  it('passes expert assumptions to the coordinator', () => {
    const task = buildQuestionsTask('需求', [
      {
        expertId: 'e-1',
        expertName: '前端专家',
        understanding: '加面板',
        fitness: 'suitable',
        scope: ['组件'],
        expectedOutput: '组件',
        assumptions: ['接口先不动'],
        risks: [],
        dependencies: [],
        verification: [],
        raw: '',
        round: 0,
        status: 'ok',
      },
    ])
    expect(task.task).toContain('假设：接口先不动')
  })
})

/** 提案证据：模型给的路径要能被宿主核实，解析层不能把说明和路径丢掉。 */
describe('proposal evidence', () => {
  function proposalWith(evidence: unknown): string {
    return JSON.stringify({ understanding: '加面板', fitness: 'suitable', evidence })
  }

  it('reads both object and bare-string evidence, keeping the note', () => {
    const parsed = parseProposal(
      proposalWith([{ path: 'src/a.ts', note: '读过筛选逻辑' }, 'src/b.ts']),
      expert,
      0,
    )
    expect(parsed.evidence).toEqual([
      { path: 'src/a.ts', verified: false, note: '读过筛选逻辑' },
      { path: 'src/b.ts', verified: false },
    ])
  })

  it('never marks evidence verified at parse time — only the host can do that', () => {
    const parsed = parseProposal(proposalWith([{ path: 'src/a.ts', verified: true }]), expert, 0)
    expect(parsed.evidence?.[0]?.verified).toBe(false)
  })

  it('deduplicates paths and caps the list', () => {
    const many = Array.from({ length: 30 }, (_, index) => `src/f${index}.ts`)
    const parsed = parseProposal(proposalWith(['src/a.ts', 'src/a.ts', ...many]), expert, 0)
    expect(parsed.evidence?.[0]?.path).toBe('src/a.ts')
    expect(parsed.evidence?.filter((item) => item.path === 'src/a.ts')).toHaveLength(1)
    expect(parsed.evidence).toHaveLength(20)
  })

  it('drops entries without a usable path and ignores a non-array', () => {
    const parsed = parseProposal(proposalWith([{ note: '没有路径' }, 42, null]), expert, 0)
    // 没有可用证据时不写这个字段，界面就不会渲染一个空的「证据」段。
    expect(parsed.evidence ?? []).toEqual([])
    expect(parseProposal(proposalWith('src/a.ts'), expert, 0).evidence ?? []).toEqual([])
  })

  it('asks the expert for evidence it actually opened', () => {
    const task = buildProposalTask('加一个筛选面板', expert)
    expect(task.task).toContain('evidence')
    expect(task.task).toContain('未核实')
  })
})

/** 负责人 id：枚举约束比名字匹配可靠，解析层要校验并回填名字。 */
describe('plan owner id', () => {
  const roster = [
    { id: 'e-1', name: '前端专家' },
    { id: 'e-2', name: '后端专家' },
  ]

  it('lists the assignable ids in the coordinator prompt', () => {
    const task = buildPlanTask('加筛选', [], undefined, [], roster)
    expect(task.task).toContain('可指派的负责人')
    expect(task.task).toContain('e-1 → 前端专家')
    expect(task.task).toContain('ownerExpertId')
  })

  it('accepts a listed id and backfills the display name from it', () => {
    const raw = JSON.stringify({
      goal: 'x',
      tasks: [{ title: 'A', objective: 'A', owner: '乱写的名字', ownerExpertId: 'e-2' }],
    })
    const plan = parsePlan(raw, 1, 1, { experts: roster })
    expect(plan.tasks[0]?.ownerExpertId).toBe('e-2')
    expect(plan.tasks[0]?.ownerAgentId).toBe('后端专家')
  })

  it('ignores an id outside the roster and keeps the name for fallback matching', () => {
    const raw = JSON.stringify({
      goal: 'x',
      tasks: [{ title: 'A', objective: 'A', owner: '前端专家', ownerExpertId: 'e-99' }],
    })
    const plan = parsePlan(raw, 1, 1, { experts: roster })
    expect(plan.tasks[0]?.ownerExpertId).toBeUndefined()
    expect(plan.tasks[0]?.ownerAgentId).toBe('前端专家')
  })

  it('keeps the old name-only behaviour when no roster is supplied', () => {
    const raw = JSON.stringify({ goal: 'x', tasks: [{ title: 'A', objective: 'A', owner: '前端专家' }] })
    const plan = parsePlan(raw, 1, 1)
    expect(plan.tasks[0]?.ownerExpertId).toBeUndefined()
    expect(plan.tasks[0]?.ownerAgentId).toBe('前端专家')
  })
})

/** 独立验收：只收申报过的命令，退出码缺失一律不算通过。 */
describe('verification', () => {
  function task(overrides: Record<string, unknown> = {}) {
    return {
      id: 't1',
      planVersion: 1,
      title: 'A',
      objective: 'A',
      prompt: '',
      ownerAgentId: '',
      dependencies: [],
      expectedOutputs: [],
      acceptanceCriteria: [],
      allowedTools: [],
      writeScope: 'readonly' as const,
      status: 'succeeded' as const,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }
  }

  function stateWith(tasks: ReturnType<typeof task>[]): AnalysisState {
    return {
      sessionId: 's-1',
      stage: 'executing',
      requirement: '需求',
      expertIds: [],
      proposals: [],
      plan: {
        version: 1,
        createdAt: 1,
        rounds: 1,
        plan: {
          goal: 'x',
          scope: [],
          outOfScope: [],
          currentState: [],
          approach: '',
          alternatives: [],
          assumptions: [],
          risks: [],
          roles: [],
          tasks,
          verification: [],
          strategy: '',
          budget: '',
        },
      },
      versions: [],
      rounds: 1,
      createdAt: 1,
      updatedAt: 1,
    }
  }

  it('collects declared commands from finished tasks and deduplicates them', () => {
    const commands = collectVerificationCommands(
      stateWith([
        task({ verificationCommands: ['bun run test', 'bun  run  test'] }),
        task({ id: 't2', verificationCommands: ['bun run typecheck'] }),
        // 还没跑完的任务申报的命令不算数。
        task({ id: 't3', status: 'pending', verificationCommands: ['echo nope'] }),
      ]),
    )
    expect(commands.map((item) => item.command)).toEqual(['bun run test', 'bun run typecheck'])
    expect(commands[0]?.taskId).toBe('t1')
  })

  it('builds a verification task that forbids rewriting the commands', () => {
    const built = buildVerificationTask([{ command: 'bun run test', taskId: 't1' }], '需求')
    expect(built.title).toContain('独立验收')
    expect(built.task).toContain('bun run test')
    expect(built.task).toContain('原文照跑')
    expect(built.task).toContain('exitCode')
  })

  it('passes only when the real exit code is zero', () => {
    const refs = [{ command: 'bun run test', taskId: 't1' }]
    const ok = parseVerification(
      JSON.stringify({ checks: [{ command: 'bun run test', executed: true, exitCode: 0 }] }),
      refs,
      1,
    )
    expect(ok.status).toBe('ok')
    expect(ok.checks[0]).toMatchObject({ executed: true, exitCode: 0, passed: true })

    const failed = parseVerification(
      JSON.stringify({ checks: [{ command: 'bun run test', executed: true, exitCode: 2 }] }),
      refs,
      1,
    )
    expect(failed.status).toBe('failed')
    expect(failed.checks[0]?.passed).toBe(false)
  })

  it('treats a missing exit code as not executed, not as passed', () => {
    const refs = [{ command: 'bun run test' }]
    const result = parseVerification(
      JSON.stringify({ checks: [{ command: 'bun run test', executed: true, summary: '测试通过' }] }),
      refs,
      1,
    )
    // 「测试通过」四个字不需要任何命令真的跑过。
    expect(result.status).toBe('failed')
    expect(result.checks[0]).toMatchObject({ executed: false, passed: false })
  })

  it('marks unreported and unparseable results as unexecuted', () => {
    const refs = [{ command: 'bun run test' }, { command: 'bun run typecheck' }]
    const partial = parseVerification(
      JSON.stringify({ checks: [{ command: 'bun run test', executed: true, exitCode: 0 }] }),
      refs,
      1,
    )
    expect(partial.status).toBe('failed')
    expect(partial.checks[1]).toMatchObject({ executed: false, passed: false })

    const broken = parseVerification('我觉得都通过了', refs, 1)
    expect(broken.status).toBe('failed')
    expect(broken.checks.every((check) => !check.executed)).toBe(true)
  })

  it('ignores commands outside the declared list', () => {
    const result = parseVerification(
      JSON.stringify({
        checks: [
          { command: 'bun run test', executed: true, exitCode: 0 },
          { command: 'rm -rf node_modules', executed: true, exitCode: 0 },
        ],
      }),
      [{ command: 'bun run test' }],
      1,
    )
    expect(result.checks).toHaveLength(1)
  })
})
