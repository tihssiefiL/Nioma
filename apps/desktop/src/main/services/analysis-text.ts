import type {
  AnalysisProposal,
  AnalysisState,
  DelegationTask,
  ExpertProfile,
  ImplementationPlan,
  ImplementationTask,
  PlanVersion,
  ProposalFitness,
} from '@nioma/protocol'

/**
 * 专家提案与计划草案的文本协议。
 *
 * 为什么用 JSON 而不是让人读的 Markdown：计划必须与结构化任务数据有稳定映射
 * （设计文档 6.1 末段），一段自由文本交给调度器只会靠猜边界。所以这里让模型
 * 输出严格的 JSON，宿主侧解析后再交给界面渲染。
 *
 * 解析一律「宁缺勿错」：字段缺失按空值处理，类型不对就丢掉那一项，整块仍可用；
 * 只有「根本不是 JSON」才算失败并保留 `raw`。原因是一份部分可用的提案比一份
 * 被丢弃的提案有用，而把解析失败硬当成成功会让界面显示一份空计划。
 */

/** 提案 JSON 的字段名，同时也是原文里的键。 */
const PROPOSAL_KEYS = [
  'understanding',
  'fitness',
  'scope',
  'expectedOutput',
  'assumptions',
  'risks',
  'dependencies',
  'verification',
] as const

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function asList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((item): item is string => typeof item === 'string')
    .map((item) => item.trim())
    .filter(Boolean)
}

/**
 * 列表字段的宽容读取：数组照收；字符串按换行拆成条目。
 *
 * 模型经常把清单写成一段话。拆成条目后界面能分条显示，至少不会所有内容挤在
 * 一行里；单行字符串就保持一条，不硬造结构。
 */
function asListOrLine(value: unknown): string[] {
  if (Array.isArray(value)) return asList(value)
  const text = asText(value)
  if (!text) return []
  return text
    .split(/\n+/)
    .map((item) => item.trim())
    .filter(Boolean)
}

function asFitness(value: unknown): ProposalFitness {
  return value === 'suitable' || value === 'collaborative' || value === 'unsuitable'
    ? value
    : 'collaborative'
}

/**
 * 取出模型输出里的 JSON 对象。
 *
 * 先找 ```json 围栏，再退化到「第一个 { 到最后一个 }」。模型经常在 JSON 前后
 * 加一段说明，这段说明对用户有用，所以不要求输出只有 JSON。
 */
export function extractJsonObject(raw: string): unknown {
  const text = raw.trim()
  if (!text) throw new Error('输出为空')

  const fenced = /```(?:json)?\s*\n?([\s\S]*?)```/i.exec(text)
  const candidates = [
    ...(fenced?.[1] ? [fenced[1]] : []),
    text,
  ]

  for (const candidate of candidates) {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start < 0 || end <= start) continue
    try {
      return JSON.parse(candidate.slice(start, end + 1))
    } catch {
      continue
    }
  }
  throw new Error('没有找到可解析的 JSON')
}

/** 解析一份专家提案。解析失败时抛错，调用方保留 raw 并标为 failed。 */
export function parseProposal(raw: string, expert: ExpertProfile): AnalysisProposal {
  const parsed = extractJsonObject(raw)
  if (!parsed || typeof parsed !== 'object') throw new Error('提案不是对象')
  const record = parsed as Record<string, unknown>

  const proposal: AnalysisProposal = {
    expertId: expert.id,
    expertName: expert.name,
    understanding: asText(record.understanding),
    fitness: asFitness(record.fitness),
    scope: asListOrLine(record.scope),
    expectedOutput: asText(record.expectedOutput),
    assumptions: asList(record.assumptions),
    risks: asList(record.risks),
    dependencies: asList(record.dependencies),
    verification: asList(record.verification),
    raw,
    status: 'ok',
  }

  // 一个字段都没解析出来，等于模型给了个空对象：按失败处理，别在界面上显示
  // 一张全是空白的提案卡。
  const hasContent = PROPOSAL_KEYS.some((key) => {
    const value = record[key]
    return Array.isArray(value) ? value.length > 0 : asText(value).length > 0
  })
  if (!hasContent) throw new Error('提案没有任何字段')
  return proposal
}

/** 解析协调者给出的计划草案，补齐任务 id、版本号与初始状态。 */
export function parsePlan(raw: string, planVersion: number, now: number): ImplementationPlan {
  const parsed = extractJsonObject(raw)
  if (!parsed || typeof parsed !== 'object') throw new Error('计划不是对象')
  const record = parsed as Record<string, unknown>

  const goal = asText(record.goal)
  if (!goal) throw new Error('计划缺少目标')

  const rawTasks = Array.isArray(record.tasks) ? record.tasks : []
  const tasks: ImplementationTask[] = []
  rawTasks.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const task = item as Record<string, unknown>
    const title = asText(task.title)
    const objective = asText(task.objective)
    if (!title && !objective) return
    const id = `t${index + 1}`
    tasks.push({
      id,
      planVersion,
      title: title || `任务 ${index + 1}`,
      objective: objective || title,
      prompt: asText(task.prompt) || objective || title,
      ownerAgentId: asText(task.owner) || asText(task.ownerAgentId),
      dependencies: asList(task.dependencies),
      expectedOutputs: asList(task.expectedOutputs),
      acceptanceCriteria: asList(task.acceptanceCriteria),
      ...(asList(task.verificationCommands).length > 0
        ? { verificationCommands: asList(task.verificationCommands) }
        : {}),
      allowedTools: asList(task.allowedTools),
      writeScope: task.writeScope === 'project' ? 'project' : 'readonly',
      status: 'pending',
      createdAt: now,
      updatedAt: now,
    })
  })

  // 依赖只允许指向本计划里真实存在的任务：一个悬空依赖会让调度器永远等下去。
  const ids = new Set(tasks.map((task) => task.id))
  for (const task of tasks) {
    task.dependencies = task.dependencies.filter((dep) => ids.has(dep) && dep !== task.id)
  }

  const roles = Array.isArray(record.roles)
    ? record.roles
        .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        .map((item) => ({ name: asText(item.name), responsibility: asText(item.responsibility) }))
        .filter((role) => role.name)
    : []

  return {
    goal,
    scope: asList(record.scope),
    outOfScope: asList(record.outOfScope),
    currentState: asList(record.currentState),
    approach: asText(record.approach),
    alternatives: asList(record.alternatives),
    assumptions: asList(record.assumptions),
    risks: asList(record.risks),
    roles,
    tasks,
    verification: asList(record.verification),
    strategy: asText(record.strategy),
    budget: asText(record.budget),
  }
}

/** 计划的摘要，用于审批绑定：版本号 + 摘要一起显示，改版就对不上。 */
export function planSummary(plan: ImplementationPlan): string {
  const goal = plan.goal.length > 60 ? `${plan.goal.slice(0, 60)}…` : plan.goal
  return `${goal}（${plan.tasks.length} 项任务）`
}

/**
 * 渲染成用户可读的 Markdown，对应设计文档 6.1 的十段。
 *
 * 导出的是**当前状态的快照**，不是「计划正文原文」：审批记录、版本号、专家提案
 * 的适配度都在里面，用户拿到的文件能说明这份计划是怎么来的。
 */
export function renderPlanMarkdown(state: AnalysisState): string {
  const lines: string[] = []
  const plan = state.plan?.plan

  lines.push('# 实施计划', '')
  lines.push(`- 需求：${state.requirement.replace(/\s+/g, ' ').slice(0, 200)}`)
  lines.push(`- 阶段：${state.stage}`)
  if (state.plan) lines.push(`- 计划版本：v${state.plan.version}`)
  if (state.approval) {
    lines.push(`- 已确认：v${state.approval.version}（${new Date(state.approval.at).toISOString()}）`)
  }
  lines.push(`- 讨论轮次：${state.rounds}`, '')

  if (!plan) {
    lines.push('> 还没有生成计划草案。', '')
  } else {
    lines.push('## 1. 目标与范围', '', plan.goal, '')
    if (plan.scope.length > 0) lines.push('**要做**', ...plan.scope.map((item) => `- ${item}`), '')
    if (plan.outOfScope.length > 0)
      lines.push('**不做**', ...plan.outOfScope.map((item) => `- ${item}`), '')

    if (plan.currentState.length > 0) {
      lines.push('## 2. 现状与依据', '', ...plan.currentState.map((item) => `- ${item}`), '')
    }

    lines.push('## 3. 方案', '', plan.approach || '（未填写）', '')
    if (plan.alternatives.length > 0)
      lines.push('**考虑过的替代方案**', ...plan.alternatives.map((item) => `- ${item}`), '')

    if (plan.assumptions.length > 0) {
      lines.push('## 4. 假设与待确认项', '', ...plan.assumptions.map((item) => `- ${item}`), '')
    }

    if (plan.risks.length > 0) {
      lines.push('## 5. 风险与安全边界', '', ...plan.risks.map((item) => `- ${item}`), '')
    }

    if (plan.roles.length > 0) {
      lines.push('## 6. 专家分工', '')
      for (const role of plan.roles) lines.push(`- **${role.name}**：${role.responsibility || '（未填写）'}`)
      lines.push('')
    }

    lines.push('## 7. 实施任务', '')
    if (plan.tasks.length === 0) lines.push('（没有任务）', '')
    for (const task of plan.tasks) {
      lines.push(
        `### ${task.id} ${task.title}`,
        '',
        `- 目标：${task.objective}`,
        `- 负责人：${task.ownerAgentId || '未指定'}`,
        `- 依赖：${task.dependencies.length > 0 ? task.dependencies.join('、') : '无'}`,
        `- 授权：${task.writeScope === 'project' ? '可写项目' : '只读'}`,
      )
      if (task.expectedOutputs.length > 0)
        lines.push(`- 预期产物：${task.expectedOutputs.join('；')}`)
      if (task.acceptanceCriteria.length > 0)
        lines.push(`- 验收条件：${task.acceptanceCriteria.join('；')}`)
      if (task.verificationCommands?.length)
        lines.push(`- 验证命令：${task.verificationCommands.join('；')}`)
      lines.push('')
    }

    if (plan.verification.length > 0) {
      lines.push('## 8. 测试与回归', '', ...plan.verification.map((item) => `- ${item}`), '')
    }
    if (plan.strategy) lines.push('## 9. 执行策略', '', plan.strategy, '')
    if (plan.budget) lines.push('## 10. 成本预算', '', plan.budget, '')
  }

  if (state.proposals.length > 0) {
    lines.push('## 专家提案', '')
    for (const proposal of state.proposals) {
      const fitness =
        proposal.fitness === 'suitable' ? '适合' : proposal.fitness === 'collaborative' ? '可协作' : '不适合'
      lines.push(`### ${proposal.expertName}（${fitness}${proposal.status === 'ok' ? '' : '，未完成'}）`, '')
      if (proposal.understanding) lines.push(`- 需求理解：${proposal.understanding}`)
      if (proposal.scope.length > 0) {
        lines.push('- 可承担范围：', ...proposal.scope.map((item) => `  - ${item}`))
      }
      if (proposal.expectedOutput) lines.push(`- 预期产出：${proposal.expectedOutput}`)
      if (proposal.risks.length > 0) lines.push(`- 风险：${proposal.risks.join('；')}`)
      if (proposal.reason) lines.push(`- 未完成原因：${proposal.reason}`)
      lines.push('')
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

/** 派发给一位专家的任务文本。 */
export function buildProposalTask(requirement: string, expert: ExpertProfile): DelegationTask {
  const lines = [
    '请评估下面这个需求，给出你是否适合承担、能承担什么。',
    '',
    '只做评估，不要修改任何文件，也不要派发新的子会话。',
    '',
    '【需求】',
    requirement.trim(),
    '',
    '【你的能力标签】',
    expert.capabilities.join('、') || '（未声明）',
  ]
  if (expert.limitations.length > 0) {
    lines.push('', '【已知不擅长】', ...expert.limitations.map((item) => `- ${item}`))
  }
  lines.push(
    '',
    '【输出格式】',
    '先用两三句话说明你的判断，然后输出一个 ```json 代码块，字段如下：',
    '```json',
    JSON.stringify(
      {
        understanding: '一句话需求理解',
        fitness: 'suitable | collaborative | unsuitable',
        scope: ['你能承担的第一件事', '第二件事'],
        expectedOutput: '你能交付什么（一句话）',
        assumptions: ['需要假设的前提'],
        risks: ['你看到的风险'],
        dependencies: ['需要其他专家或外部条件'],
        verification: ['建议怎么验证'],
      },
      null,
      2,
    ),
    '```',
    '格式要求：',
    '- 清单类字段（scope / assumptions / risks / dependencies / verification）用数组，',
    '  **一条一件事、一条一句话**，不要用 ①②③ 或分号把多件事串成一段。',
    '- 每条尽量短：超过 40 字就说明该拆成两条。',
    '- 不要编造文件路径或行号。',
  )

  return {
    task: lines.join('\n'),
    title: `评估：${expert.name}`,
    expectedOutput: '需求理解、适配度、可承担范围、风险与验证方式',
  }
}

/** 派发给协调者的任务文本：把提案汇总成一份可审阅的计划。 */
export function buildPlanTask(
  requirement: string,
  proposals: AnalysisProposal[],
  previous?: { version: number; note?: string },
): DelegationTask {
  const blocks = proposals.map((proposal) => {
    const fitness =
      proposal.fitness === 'suitable' ? '适合' : proposal.fitness === 'collaborative' ? '可协作' : '不适合'
    return [
      `### ${proposal.expertName}（${fitness}${proposal.status === 'ok' ? '' : `，${proposal.status}`}）`,
      proposal.understanding ? `- 理解：${proposal.understanding}` : '',
      proposal.scope.length > 0 ? `- 可承担：${proposal.scope.join('；')}` : '',
      proposal.expectedOutput ? `- 预期产出：${proposal.expectedOutput}` : '',
      proposal.risks.length > 0 ? `- 风险：${proposal.risks.join('；')}` : '',
      proposal.dependencies.length > 0 ? `- 依赖：${proposal.dependencies.join('；')}` : '',
      proposal.verification.length > 0 ? `- 验证：${proposal.verification.join('；')}` : '',
      proposal.reason ? `- 未完成原因：${proposal.reason}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  })

  const lines = [
    '你是这次需求分析的协调者。把下面的需求与专家提案汇总成一份可审阅的实施计划。',
    '',
    '硬性要求：',
    '- 只做计划，不要修改任何文件，也不要派发子会话。',
    '- 每个任务必须能被单独验收；一项任务只解决一件可验证的事。',
    '- 任务之间用 dependencies 表达依赖，编号在下面 JSON 里自己给（不要引用不存在的编号）。',
    '- 无法判断的事情写进 assumptions 或 risks，不要编造代码事实。',
    '- 不要声称任何测试已经通过：这里还没有执行任何命令。',
    '',
    '【需求】',
    requirement.trim(),
    '',
    '【专家提案】',
    blocks.join('\n\n') || '（没有可用提案）',
  ]

  if (previous) {
    lines.push(
      '',
      `【上一版计划 v${previous.version} 被退回】`,
      previous.note?.trim() ? `用户意见：${previous.note.trim()}` : '用户要求重做，请重新考虑任务拆分与验收标准。',
    )
  }

  lines.push(
    '',
    '【输出格式】',
    '先一句话概述，然后输出一个 ```json 代码块：',
    '```json',
    JSON.stringify(
      {
        goal: '要解决的问题与预期结果',
        scope: ['要做的事'],
        outOfScope: ['明确不做的事'],
        currentState: ['已确认的项目事实（没有就留空）'],
        approach: '推荐方案与理由',
        alternatives: ['被否决的替代方案及原因'],
        assumptions: ['待确认或执行中需验证的前提'],
        risks: ['风险与安全边界'],
        roles: [{ name: '专家名', responsibility: '责任边界' }],
        tasks: [
          {
            title: '任务标题',
            objective: '这项任务要达成什么',
            owner: '负责人（专家名）',
            dependencies: [],
            expectedOutputs: ['预期产物'],
            acceptanceCriteria: ['怎么算通过'],
            verificationCommands: ['建议执行的命令'],
            allowedTools: ['read', 'grep'],
            writeScope: 'readonly',
          },
        ],
        verification: ['整体测试与回归计划'],
        strategy: '串行或并行、冲突与失败处理',
        budget: '专家数、轮次、并发与超时',
      },
      null,
      2,
    ),
    '```',
  )

  return {
    task: lines.join('\n'),
    title: '汇总实施计划',
    expectedOutput: '一份可直接审阅的实施计划（目标、方案、分工、任务、验收、风险）',
  }
}

/** 计划版本快照：解析出来的计划 + 版本号。 */
export function toPlanVersion(plan: ImplementationPlan, version: number, rounds: number, now: number): PlanVersion {
  return { version, createdAt: now, plan, rounds }
}

/**
 * 派发给执行子会话的任务文本。
 *
 * 目标、产物、验收、授权、禁止项与失败报告格式都必须写全：子会话看不到父会话，
 * 漏掉的约束就等于不存在。`prompt` 字段由计划给出时作为补充，不能替代这些段。
 */
export function buildExecutionTask(task: ImplementationTask, requirement: string): DelegationTask {
  const lines = [
    '你是被派发的实施子任务执行者，在独立上下文里完成这一件事。',
    '',
    '【需求背景】',
    requirement.trim(),
    '',
    '【本任务】',
    task.title,
    '',
    '【目标】',
    task.objective,
    '',
    `【授权】${task.writeScope === 'project' ? '可以修改项目文件' : '只读：不要修改任何项目文件'}`,
  ]
  if (task.allowedTools.length > 0) {
    lines.push('', '【可用工具】', task.allowedTools.join('、'))
  }
  if (task.expectedOutputs.length > 0) {
    lines.push('', '【预期产物】', ...task.expectedOutputs.map((item) => `- ${item}`))
  }
  if (task.acceptanceCriteria.length > 0) {
    lines.push('', '【验收条件】', ...task.acceptanceCriteria.map((item) => `- ${item}`))
  }
  if (task.verificationCommands?.length) {
    lines.push(
      '',
      '【建议验证命令】',
      ...task.verificationCommands.map((item) => `- ${item}`),
      '只报告你**真实执行过**的命令与输出；没有执行的命令要明确写「未执行」。',
    )
  }
  if (task.prompt.trim() && task.prompt.trim() !== task.objective.trim()) {
    lines.push('', '【补充说明】', task.prompt.trim())
  }
  lines.push(
    '',
    '【禁止】',
    '- 只做上面这一件事，不要顺手改无关文件。',
    '- 不要派发新的子会话。',
    '- 不要声称跑过任何没真正执行的测试。',
    '',
    '【结束时的输出】',
    '先给结论（做了什么、结论是什么），再给关键证据：改动的文件路径、执行过的命令与输出摘要、',
    '未完成的部分及原因。',
  )

  return {
    task: lines.join('\n'),
    title: `实施：${task.title}`,
    expectedOutput: task.expectedOutputs.join('；') || task.objective,
  }
}

/**
 * 执行结果报告。
 *
 * 一句话原则：**没执行的验证不写成通过**。这里的验证项一律标「未执行」，
 * 由用户或后续回归任务决定怎么补。
 */
export function renderExecutionReport(state: AnalysisState): string {
  const tasks = state.plan?.plan.tasks ?? []
  const succeeded = tasks.filter((task) => task.status === 'succeeded')
  const failed = tasks.filter((task) => task.status === 'failed')
  const blocked = tasks.filter((task) => task.status === 'blocked')
  const cancelled = tasks.filter((task) => task.status === 'cancelled')
  const other = tasks.filter(
    (task) => !['succeeded', 'failed', 'blocked', 'cancelled'].includes(task.status),
  )

  const lines = [
    `执行结果：成功 ${succeeded.length} / 失败 ${failed.length} / 阻塞 ${blocked.length}` +
      (cancelled.length > 0 ? ` / 取消 ${cancelled.length}` : '') +
      (other.length > 0 ? ` / 未完成 ${other.length}` : ''),
    '',
    '## 任务明细',
  ]

  for (const task of tasks) {
    const label =
      task.status === 'succeeded'
        ? '成功'
        : task.status === 'failed'
          ? '失败'
          : task.status === 'blocked'
            ? '阻塞'
            : task.status === 'cancelled'
              ? '已取消'
              : '未完成'
    const session = task.childSessionId ? `（子会话 ${task.childSessionId}）` : ''
    lines.push(`- ${task.id} ${task.title}：${label}${session}`)
    if (task.reason) lines.push(`  - 原因：${task.reason.replace(/\s+/g, ' ')}`)
  }

  const verification = state.plan?.plan.verification ?? []
  lines.push('', '## 验证')
  if (verification.length === 0) {
    lines.push('计划里没有列出验证项。')
  } else {
    lines.push('以下验证项**未执行**，需要人工或后续回归任务补上：')
    for (const item of verification) lines.push(`- [ ] ${item}`)
  }

  if (failed.length > 0 || blocked.length > 0) {
    lines.push('', '## 需要处理')
    lines.push('失败与阻塞的任务不会自动重试；核对原因后可显式重试，或调整计划后重新确认。')
  }

  return lines.join('\n')
}
