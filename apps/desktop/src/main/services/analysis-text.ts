import type {
  AnalysisProposal,
  AnalysisState,
  AnalysisVerification,
  DelegationTask,
  ExpertBrief,
  ImplementationPlan,
  ImplementationTask,
  PlanVersion,
  ProposalEvidence,
  ProposalFitness,
  VerificationCheck,
} from '@nioma/protocol'
import { DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT, MAX_ANALYSIS_QUESTIONS } from '@nioma/protocol'
import { normalizeCommand } from './command-policy'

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
  'evidence',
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

/**
 * 读取专家声称的证据路径。
 *
 * 这里只收原文，`verified` 一律先置 false：存在性必须由宿主在项目授权范围内
 * 核对（见 AnalysisService），解析器不能因为模型写了个路径就当成事实。
 */
function asEvidence(value: unknown): ProposalEvidence[] {
  if (!Array.isArray(value)) return []
  const items: ProposalEvidence[] = []
  for (const raw of value) {
    // 两种写法都收：提示词要的是 {path, note}，但模型经常直接给一串路径。
    // 只认字符串会把整段证据丢掉，而路径本身才是宿主能核实的东西。
    if (typeof raw === 'string') {
      const path = raw.trim()
      if (path) items.push({ path, verified: false })
      continue
    }
    if (!raw || typeof raw !== 'object') continue
    const record = raw as Record<string, unknown>
    const path = asText(record.path) || asText(record.file)
    if (!path) continue
    const note = asText(record.note) || asText(record.reason)
    items.push({ path, verified: false, ...(note ? { note } : {}) })
  }
  // 同一路径重复申报没有信息量，去重后保留第一次的说明。
  const seen = new Set<string>()
  return items
    .filter((item) => {
      if (seen.has(item.path)) return false
      seen.add(item.path)
      return true
    })
    .slice(0, 20)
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
  // 被截断的输出没有收尾围栏，按「开头到结尾」取整段。
  const openFence = /```(?:json)?\s*\n?([\s\S]*)$/i.exec(text)
  const candidates = [
    ...(fenced?.[1] ? [fenced[1]] : []),
    ...(openFence?.[1] && openFence[1] !== fenced?.[1] ? [openFence[1]] : []),
    text,
  ]

  for (const candidate of candidates) {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start < 0) continue
    if (end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1))
      } catch {
        // 落到下面的截断修复
      }
    }
    const salvaged = salvageTruncatedJson(candidate.slice(start))
    if (salvaged !== undefined) return salvaged
  }
  throw new Error('没有找到可解析的 JSON')
}

/**
 * 抢救被截断的 JSON。
 *
 * 模型的输出被输出上限切断时，JSON 往往只差一个结尾：字符串停在半句，
 * 数组或对象没有闭合。那时前面的内容（一整个 tasks 列表）已经完整，直接用
 * 「没有找到可解析的 JSON」整份作废太浪费，也会让用户看到一堆原始文本。
 *
 * 做法：扫一遍记录逗号处（值已完整且不在字符串里）的位置与当时的未闭合结构，
 * 从最后一处往回试，把残缺的尾巴丢弃、补上缺少的 `}`/`]`，能解出对象就用。
 * 胜过部分可用胜过完全不可用；丢掉的只是最后半截。
 */
function salvageTruncatedJson(body: string): unknown {
  const stack: string[] = []
  const safe: Array<{ at: number; closers: string[] }> = []
  let inString = false
  let escaped = false

  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{') {
      stack.push('}')
      continue
    }
    if (char === '[') {
      stack.push(']')
      continue
    }
    if (char === '}' || char === ']') {
      stack.pop()
      continue
    }
    // 逗号处保存一个安全点：它之前的值都完整，只需补上当时未闭合的括号。
    if (char === ',') safe.push({ at: index, closers: [...stack] })
  }

  // 最近的几十个安全点足够：越靠后保留的内容越多，先试它们。
  for (let cursor = safe.length - 1; cursor >= 0 && cursor >= safe.length - 40; cursor -= 1) {
    const point = safe[cursor]
    if (!point) continue
    const tail = [...point.closers].reverse().join('')
    try {
      return JSON.parse(body.slice(0, point.at) + tail) as unknown
    } catch {
      continue
    }
  }
  return undefined
}

/** 解析一份专家提案。解析失败时抛错，调用方保留 raw 并标为 failed。 */
export function parseProposal(raw: string, expert: ExpertBrief, round = 0): AnalysisProposal {
  const parsed = extractJsonObject(raw)
  if (!parsed || typeof parsed !== 'object') throw new Error('提案不是对象')
  const record = parsed as Record<string, unknown>
  const evidence = asEvidence(record.evidence)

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
    ...(evidence.length > 0 ? { evidence } : {}),
    raw,
    round,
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

/**
 * 找出任务依赖里的环。
 *
 * 成环的依赖永远等不到完成，而调度器要到执行最后一步才会报「无法推进」。
 * 提前在生成计划版本时拒绝，用户审阅前就能发现，而不是执行到一半才发现。
 * 返回环上的 id 顺序（首尾相同），无环返回 undefined。
 */
export function findDependencyCycle(
  tasks: ReadonlyArray<{ id: string; dependencies: readonly string[] }>,
): string[] | undefined {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const state = new Map<string, 'visiting' | 'done'>()
  const stack: string[] = []

  const visit = (id: string): string[] | undefined => {
    const current = state.get(id)
    if (current === 'done') return undefined
    if (current === 'visiting') {
      const start = stack.indexOf(id)
      return [...stack.slice(start === -1 ? 0 : start), id]
    }
    state.set(id, 'visiting')
    stack.push(id)
    for (const dep of byId.get(id)?.dependencies ?? []) {
      if (!byId.has(dep)) continue
      const cycle = visit(dep)
      if (cycle) return cycle
    }
    stack.pop()
    state.set(id, 'done')
    return undefined
  }

  for (const task of tasks) {
    const cycle = visit(task.id)
    if (cycle) return cycle
  }
  return undefined
}

/**
 * 解析协调者给出的计划草案，补齐任务 id、版本号与初始状态。
 *
 * 任务编号由系统按数组顺序分配，不读模型自创的 id：模型只负责写 dependencies，
 * 而依赖必须能对应到真实任务。续期时（`idOffset`）新任务接在一期编号之后，
 * `externalIds` 允许引用一期已完成的任务——否则跨期依赖会被误当成悬空删掉。
 */
export function parsePlan(
  raw: string,
  planVersion: number,
  now: number,
  options: {
    idOffset?: number
    externalIds?: readonly string[]
    /** 本次可指派的专家枚举；给了它就按 id 校验负责人并回填名字。 */
    experts?: readonly PlanExpertRef[]
  } = {},
): ImplementationPlan {
  const parsed = extractJsonObject(raw)
  if (!parsed || typeof parsed !== 'object') throw new Error('计划不是对象')
  const record = parsed as Record<string, unknown>

  const goal = asText(record.goal)
  if (!goal) throw new Error('计划缺少目标')

  const idOffset = options.idOffset ?? 0
  const externalIds = new Set(options.externalIds ?? [])
  const expertNames = new Map((options.experts ?? []).map((expert) => [expert.id, expert.name]))

  const rawTasks = Array.isArray(record.tasks) ? record.tasks : []
  const tasks: ImplementationTask[] = []
  rawTasks.forEach((item, index) => {
    if (!item || typeof item !== 'object') return
    const task = item as Record<string, unknown>
    const title = asText(task.title)
    const objective = asText(task.objective)
    if (!title && !objective) return
    const id = `t${idOffset + index + 1}`
    // 负责人优先认 id：命中枚举就按 id 回填名字，模型另写的名字一律以枚举为准
    // ——名字是展示用的，两处不一致时用户看到的分工与实际派发的人会不同。
    // id 缺失或不在枚举里时保留名字，交给宿主的名称解析回退：旧计划与模型漏写
    // 字段都走这条路，不能因为新增了一个字段就把整份计划判死。
    const rawOwnerId = asText(task.ownerExpertId) || asText(task.ownerId)
    const ownerExpertId = expertNames.has(rawOwnerId) ? rawOwnerId : undefined
    const ownerName = ownerExpertId
      ? (expertNames.get(ownerExpertId) ?? '')
      : asText(task.owner) || asText(task.ownerAgentId)
    tasks.push({
      id,
      planVersion,
      title: title || `任务 ${index + 1}`,
      objective: objective || title,
      prompt: asText(task.prompt) || objective || title,
      ownerAgentId: ownerName,
      ...(ownerExpertId ? { ownerExpertId } : {}),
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

  // 依赖只允许指向本计划里真实存在的任务（或续期时的一期任务）：一个悬空依赖
  // 会让调度器永远等下去。
  const ids = new Set(tasks.map((task) => task.id))
  for (const task of tasks) {
    task.dependencies = task.dependencies.filter(
      (dep) => (ids.has(dep) || externalIds.has(dep)) && dep !== task.id,
    )
  }

  // 成环的依赖永远等不到。
  const cycle = findDependencyCycle(tasks)
  if (cycle) throw new Error(`任务依赖成环：${cycle.join(' → ')}，请重新生成计划`)

  // 任务为空就等于没有可审阅、可派发的东西：截断修复能救回 goal/scope，
  // 但若一个完整任务都没留下，就应该失败让用户重试，而不是呈现一份空计划。
  if (tasks.length === 0) throw new Error('计划里没有可用的任务，可能是输出被截断，请重新生成')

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
    // 真实验收结果单独成段：计划里的验证项是「打算怎么验」，这里是「实际验成什么样」，
    // 混在一起会让读者把计划当成已通过的证据。
    if (state.verification && state.verification.checks.length > 0) {
      lines.push('## 8.1 独立验收结果', '')
      lines.push(
        `- 结论：${state.verification.status === 'ok' ? '全部通过' : state.verification.status === 'skipped' ? '无可执行命令' : '未全部通过'}`,
      )
      if (state.verification.note) lines.push(`- 说明：${state.verification.note}`)
      for (const check of state.verification.checks) {
        const code = check.executed ? `退出码 ${check.exitCode ?? '未知'}` : '未执行'
        lines.push(`- ${check.passed ? '[x]' : '[ ]'} \`${check.command}\`：${code}`)
        if (check.summary) lines.push(`  - ${check.summary}`)
      }
      lines.push('')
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
      // 证据路径带上核实状态：核不到的路径必须显式标出来，否则一份编造引用的
      // 提案导出后看起来和真读过代码的一样可信。
      if (proposal.evidence?.length) {
        lines.push('- 证据路径：')
        for (const item of proposal.evidence) {
          const mark = item.verified ? '已核实' : '未核实'
          lines.push(`  - ${item.path}（${mark}）${item.note ? `：${item.note}` : ''}`)
        }
      }
      if (proposal.reason) lines.push(`- 未完成原因：${proposal.reason}`)
      lines.push('')
    }
  }

  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

/** 派发给一位专家的任务文本。 */
export function buildProposalTask(
  requirement: string,
  expert: ExpertBrief,
  previous?: AnalysisProposal,
): DelegationTask {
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

  // 追问时带上自己上一轮的结论：子会话每次都是全新上下文，看不到之前的判断。
  // 不给的话，专家会对着同一需求重新推理一遍，容易与上一轮矛盾或重复复述。
  if (previous) {
    lines.push('', '【你上一轮的结论】')
    if (previous.understanding) lines.push(`- 需求理解：${previous.understanding}`)
    if (previous.scope.length > 0) {
      lines.push('- 你认为可承担：', ...previous.scope.map((item) => `  - ${item}`))
    }
    if (previous.expectedOutput) lines.push(`- 预期产出：${previous.expectedOutput}`)
    if (previous.assumptions.length > 0) {
      lines.push('- 当时的前提假设：', ...previous.assumptions.map((item) => `  - ${item}`))
    }
    if (previous.risks.length > 0) {
      lines.push('- 当时识别的风险：', ...previous.risks.map((item) => `  - ${item}`))
    }
    if (previous.dependencies.length > 0) {
      lines.push(`- 当时声明的依赖：${previous.dependencies.join('；')}`)
    }
    lines.push(
      '',
      '请基于这个结论评估新信息：需要调整的部分直接改写，仍然成立的部分可以沿用并说明理由，',
      '不要因为重新开始就推翻没有理由改变的判断。',
    )
  }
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
        evidence: [{ path: '相对项目根的真实路径', note: '这个文件支撑了上面哪条判断' }],
      },
      null,
      2,
    ),
    '```',
    '格式要求：',
    '- 清单类字段（scope / assumptions / risks / dependencies / verification）用数组，',
    '  **一条一件事、一条一句话**，不要用 ①②③ 或分号把多件事串成一段。',
    '- 每条尽量短：超过 40 字就说明该拆成两条。',
    '- evidence 里只放你**本次真的用 read/grep/find 打开过**的路径，写相对项目根的路径；',
    '  没读过的文件不要写。系统会逐个核对路径是否存在，核不到的会标成「未核实」，',
    '  编造路径不会让你的提案更可信，只会让它看起来不可信。',
    '- 关键判断（涉及现有实现、缺口、风险）尽量给出支撑路径；确实没有可引用的文件时给空数组。',
  )

  return {
    task: lines.join('\n'),
    title: `评估：${expert.name}`,
    expectedOutput: '需求理解、适配度、可承担范围、风险与验证方式',
    // 与协调者的结构化任务一致：默认 4000 字会把提案 JSON 从中间截断，
    // 专家先读项目事实再展开论证时尤甚，最后整份提案只能落进 failedProposal。
    outputLimit: DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT,
  }
}

/**
 * 续期任务：在一期执行完成后追加下一期。
 *
 * 与重新生成计划不同——方案已经验证过，用户要的是「接着做」，不是重来。
 * 协调者拿到：已确认的方案要点、一期任务的执行状态、用户新要求；
 * 只输出**新增**任务的 JSON，dependencies 可以引用一期已完成任务的编号，
 * 调度器按 DAG 波次接着跑。
 */
export function buildContinuationTask(
  requirement: string,
  previous: {
    version: number
    plan: ImplementationPlan
    note?: string
  },
  idOffset: number,
  experts: PlanExpertRef[] = [],
): DelegationTask {
  const statusLabel: Record<string, string> = {
    succeeded: '成功',
    failed: '失败',
    blocked: '阻塞',
    cancelled: '已取消',
    pending: '未开始',
  }
  const taskLines = previous.plan.tasks.map((task) => {
    const label = statusLabel[task.status] ?? task.status
    const reason = task.reason ? `（${task.reason.replace(/\s+/g, ' ').slice(0, 80)}）` : ''
    return `- ${task.id} ${task.title}：${label}${reason}`
  })

  const lines = [
    '你是这次需求分析的协调者。一期实施已经完成，用户要继续做下一期。',
    '现有方案与一期结论是经过验证的，不要重新评估需求，也不要推翻已确认的技术路线；',
    '你的工作是在既有计划上**追加**下一期的任务。',
    '',
    '硬性要求：',
    '- 只做计划，不要修改任何文件，也不要派发子会话。',
    '- 只输出**新增**的任务；已完成/已失败的一期任务不要重复输出。',
    `- 新增任务按 tasks 数组顺序编号为 t${idOffset + 1}、t${idOffset + 2}……（系统自动分配）。`,
    '- dependencies 里引用一期任务时用上面的已有编号（如 t3），引用本次新增任务时用它对应的编号（如 t4）。',
    '- 不要引用不存在的编号；成环的依赖会被直接拒绝。',
    '- 每个任务必须能被单独验收；无法判断的事情写进 assumptions 或 risks。',
    '- 不要声称任何测试已经通过：引用一期结果时按上面标注的状态来。',
    ...(experts.length > 0
      ? [
          '- 负责人写 ownerExpertId，值必须是【可指派的负责人】里列出的 id 原文；没有合适专家时留空字符串。',
        ]
      : ['- owner 必须原样使用一期计划里出现过的专家名，不要自创角色。']),
    '',
    '【需求】',
    requirement.trim(),
    '',
    `【一期计划 v${previous.version} 的执行状态】`,
    ...taskLines,
    '',
    ...(experts.length > 0
      ? ['【可指派的负责人（ownerExpertId 只能从这里选）】', ...experts.map((item) => `- ${item.id} → ${item.name}`), '']
      : []),
    ...(previous.note ? [`【用户新要求】`, previous.note.trim(), ''] : []),
    '【输出格式】',
    '只输出一个 ```json 代码块，前后不要任何说明、总结或标题：你的整段回复会被程序直接解析。',
    '字段与生成计划的格式相同，但 tasks 只写新增任务；goal/scope 等字段写**下一期**的内容。',
    '```json',
    JSON.stringify({
      goal: '下一期要解决的问题与预期结果',
      scope: ['要做的事'],
      outOfScope: ['明确不做的事'],
      currentState: ['一期交付后已确认的事实（如一期产物路径）'],
      approach: '下一期的推进方式',
      alternatives: ['被否决的替代方案及原因'],
      assumptions: ['待确认的前提'],
      risks: ['风险与安全边界'],
      roles: [{ name: '专家名', responsibility: '责任边界' }],
      tasks: [
        {
          title: '任务标题',
          objective: '这项任务要达成什么',
          owner: '负责人专家名',
          ...(experts.length > 0 ? { ownerExpertId: experts[0]?.id ?? '' } : {}),
          dependencies: ['一期已完成任务的编号，如 t3'],
          expectedOutputs: ['预期产物'],
          acceptanceCriteria: ['怎么算通过'],
          verificationCommands: ['建议执行的命令'],
          allowedTools: ['read', 'grep', 'edit', 'bash', 'propose_plan'],
          writeScope: 'project',
        },
      ],
      verification: ['整体测试与回归计划'],
      strategy: '串行或并行、冲突与失败处理',
      budget: '专家数、轮次、并发与超时',
    }),
    '```',
    '授权按任务真实需要写：要改文件的任务用 project 并把 write/edit/bash 放进 allowedTools；',
    '只做调查或评审的任务才用 readonly，否则确认后一件代码也改不了。',
  ]

  return {
    task: lines.join('\n'),
    title: `追加二期计划（基于 v${previous.version}）`,
    expectedOutput: '只含新增任务的下一期实施计划',
    outputLimit: DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT,
  }
}

/** 把一份提案渲染成提示词里的一段；fresh 与 carried 共用同一种字段顺序。 */
function renderProposalBlock(proposal: AnalysisProposal): string {
  const fitness =
    proposal.fitness === 'suitable' ? '适合' : proposal.fitness === 'collaborative' ? '可协作' : '不适合'
  return [
    `### ${proposal.expertName}（${fitness}${proposal.status === 'ok' ? '' : `，${proposal.status}`}）`,
    proposal.understanding ? `- 理解：${proposal.understanding}` : '',
    proposal.scope.length > 0 ? `- 可承担：${proposal.scope.join('；')}` : '',
    proposal.expectedOutput ? `- 预期产出：${proposal.expectedOutput}` : '',
    // 专家自己声明的假设是最天然的提问素材；不传给协调者，问题清单只能凭需求猜。
    proposal.assumptions.length > 0 ? `- 假设：${proposal.assumptions.join('；')}` : '',
    proposal.risks.length > 0 ? `- 风险：${proposal.risks.join('；')}` : '',
    proposal.dependencies.length > 0 ? `- 依赖：${proposal.dependencies.join('；')}` : '',
    proposal.verification.length > 0 ? `- 验证：${proposal.verification.join('；')}` : '',
    proposal.reason ? `- 未完成原因：${proposal.reason}` : '',
  ]
    .filter(Boolean)
    .join('\n')
}

/**
 * 派发给协调者的「提问」任务。
 *
 * 只产问题、不产计划：用户回答后仍然走 `ask()` 重新评估，状态机不多一条分支。
 * 提示词反复强调「只问会改变计划的」——模型很容易列出一串泛泛的确认项，那种
 * 清单对用户是负担，不是帮助。
 */
export function buildQuestionsTask(
  requirement: string,
  proposals: AnalysisProposal[],
): DelegationTask {
  const blocks = proposals.map(renderProposalBlock)
  const lines = [
    '你是这次需求分析的协调者。用户还没确认计划，请先帮他把会影响实施的未知项问清楚。',
    '',
    '硬性要求：',
    '- 只提问：不修改文件，不派发子会话，不生成计划。',
    '- 最多 5 条，只问「答案会改变范围、架构、权限或验收标准」的问题；能从前面的需求与提案推断的不要问。',
    '- 每条一句话、具体到可以被直接回答；不要问「还有什么补充」「是否同意」这类空问题。',
    '- 按重要性排序，最影响计划的一条放最前。',
    '',
    '【需求】',
    requirement.trim(),
    '',
    '【专家提案】',
    blocks.join('\n\n') || '（没有可用提案）',
    '',
    '【输出格式】',
    '只输出一个 ```json 代码块，前后不要任何说明：',
    '{"questions": ["问题一", "问题二"]}',
    '没有关键未知时输出 {"questions": []}，不要为了凑数编问题。',
  ]

  return {
    task: lines.join('\n'),
    title: '列出待确认问题',
    expectedOutput: '会影响范围、权限或验收的待确认问题清单',
    outputLimit: DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT,
  }
}

/**
 * 解析待确认问题。
 *
 * 主路径只认 `questions` 数组；同时容忍两种常见的格式违规——单数键 `question`、
 * 以及用 markdown 列出条目。提案与计划都有宽容解析，问题清单结构最简单，
 * 没理由因为多了一层壳就整份作废。
 */
export function parseQuestions(raw: string): string[] {
  let parsed: unknown
  try {
    parsed = extractJsonObject(raw)
  } catch {
    parsed = undefined
  }
  if (parsed && typeof parsed === 'object') {
    const record = parsed as Record<string, unknown>
    if (Array.isArray(record.questions)) {
      return [...new Set(asList(record.questions))].slice(0, MAX_ANALYSIS_QUESTIONS)
    }
    const single = asText(record.question)
    if (single) return [single].slice(0, MAX_ANALYSIS_QUESTIONS)
  }

  // 退一步：把 markdown 列表行当成问题。只收带列表标记的行，避免把正文
  // 当成问题展示。
  const bulletLines = raw
    .split(/\n+/)
    .filter((line) => /^\s*(?:[-*•·]|\d+[.、)])\s+/.test(line))
  if (bulletLines.length > 0) {
    const items = bulletLines
      .map((line) => line.replace(/^\s*(?:[-*•·]|\d+[.、)])\s*/, '').trim())
      .filter(Boolean)
    return [...new Set(items)].slice(0, MAX_ANALYSIS_QUESTIONS)
  }
  throw new Error('没有找到 questions 数组')
}

/**
 * 计划里可以指派负责人的专家清单（id + 显示名）。
 *
 * 提示词与解析器共用同一份：模型只能从这个枚举里选 id，宿主校验时也拿它比对，
 * 两边各写一份必然漂移。
 */
export type PlanExpertRef = { id: string; name: string }

/**
 * 派发给协调者的任务文本：把提案汇总成一份可审阅的实施计划。
 *
 * `carried` 是「形成于更早一轮、没有回应最新问题」的提案：它们仍然是背景事实，
 * 但不能直接当作本轮结论去指定负责人与验收标准，所以分开放并写清约束。
 *
 * `experts` 是本次可指派的专家枚举。给了它，负责人就按 **id** 输出而不是名字：
 * 名字是展示用的，模型改一个字（全角括号、多一个空格）整份分工就静默错位，
 * 而 id 是封闭集合，选错当场就能被校验拦下。
 */
export function buildPlanTask(
  requirement: string,
  proposals: AnalysisProposal[],
  previous?: { version: number; note?: string },
  carried: AnalysisProposal[] = [],
  experts: PlanExpertRef[] = [],
): DelegationTask {
  const blocks = proposals.map(renderProposalBlock)
  const carriedBlocks = carried.map(
    (proposal) => `### ${proposal.expertName}（第 ${proposal.round + 1} 轮结论）\n${renderProposalBlock(proposal)}`,
  )

  const lines = [
    '你是这次需求分析的协调者。把下面的需求与专家提案汇总成一份可审阅的实施计划。',
    '',
    '硬性要求：',
    '- 只做计划，不要修改任何文件，也不要派发子会话。',
    '- 每个任务必须能被单独验收；一项任务只解决一件可验证的事。',
    '- 专家识别的风险必须逐条写进 risks，不要概括或弱化。',
    '- 专家意见冲突时，在 approach 说明取舍理由，并把被否决方写进 alternatives。',
    '- fitness 为 unsuitable 的专家不要分配任务。',
    '- 任务之间用 dependencies 表达依赖。编号由系统按 tasks 数组顺序自动分配（第 1 项是 t1、第 2 项是 t2……），',
    '  dependencies 里只能写这种 tN 编号，不要写自创的 id。',
    '- 无法判断的事情写进 assumptions 或 risks，不要编造代码事实。',
    '- 不要声称任何测试已经通过：这里还没有执行任何命令。',
    '',
    '【需求】',
    requirement.trim(),
    '',
    '【专家提案】',
    blocks.join('\n\n') || '（没有可用提案）',
  ]

  if (experts.length > 0) {
    lines.push(
      '',
      '【可指派的负责人（ownerExpertId 只能从这里选）】',
      ...experts.map((expert) => `- ${expert.id} → ${expert.name}`),
    )
  }

  if (carriedBlocks.length > 0) {
    lines.push(
      '',
      '【更早一轮、未回应最新问题的提案】',
      '下面的结论形成于更早的讨论轮次，用户的新问题没有得到它们的回应。',
      '可以当作背景参考，但不得据此单独指定负责人、验收标准或任务范围；与本轮提案冲突时以本轮为准。',
      '',
      carriedBlocks.join('\n\n'),
    )
  }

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
    '只输出一个 ```json 代码块，前后不要任何说明、总结或标题：你的整段回复会被程序直接解析，多余的正文只会挤占输出额度。',
    '写法约束：',
    '- 字段值一句话说完，不要写成段落；数组里每项不超过 40 字。',
    '- tasks 控制在 6 到 10 项，每项只写必要字段；预期产物与验收各 1 到 2 条。',
    '- 输出紧凑 JSON（不要缩进美化），也不要注释。',
    '- **授权按任务真实需要写**：要改项目文件的写 `writeScope: "project"`，其 `allowedTools`',
    '  至少包含 `read`、`grep` 以及 `write`/`edit`/`bash` 中真正会用到的那些，并包含 `propose_plan`',
    '  （写任务改文件前要先提交执行方案，缺了它会被门禁拦住无法解锁）；只做调查、评审、',
    '  验证方案的任务才写 `readonly`。全部写 readonly 的计划确认后一件代码也改不了。',
    ...(experts.length > 0
      ? [
          '- **负责人写 ownerExpertId，值必须是【可指派的负责人】里列出的 id 原文**（不要写名字、不要自创角色）；',
          '  确实没有合适专家时留空字符串，系统会标注「未指定」而不是猜一个人。',
          '  owner 字段可以不写：系统按 id 回填专家名，自己另写一个名字只会造成不一致。',
        ]
      : [
          '- **owner 必须原样使用【专家提案】里出现的专家名**（不要自创角色、不要改写名称）；',
          '  确实没有合适专家时留空字符串，系统会标注「未指定」而不是猜一个人。',
        ]),
    '```json',
    JSON.stringify({
      goal: '要解决的问题与预期结果',
      scope: ['要做的事'],
      outOfScope: ['明确不做的事'],
      currentState: ['已确认的项目事实（没有就留空）'],
      approach: '推荐方案与理由',
      alternatives: ['被否决的替代方案及原因'],
      assumptions: ['待确认的前提'],
      risks: ['风险与安全边界'],
      roles: [{ name: '专家名', responsibility: '责任边界' }],
      tasks: [
        {
          title: '改代码的任务标题',
          objective: '这项任务要达成什么',
          owner: '专家提案里的专家名',
          ...(experts.length > 0 ? { ownerExpertId: experts[0]?.id ?? '' } : {}),
          dependencies: [],
          expectedOutputs: ['预期产物'],
          acceptanceCriteria: ['怎么算通过'],
          verificationCommands: ['建议执行的命令'],
          allowedTools: ['read', 'grep', 'edit', 'bash', 'propose_plan'],
          writeScope: 'project',
        },
        {
          title: '只调查/评审的任务标题',
          objective: '这项任务要确认什么',
          owner: '专家提案里的专家名',
          ...(experts.length > 0 ? { ownerExpertId: experts[0]?.id ?? '' } : {}),
          dependencies: ['t1'],
          expectedOutputs: ['结论与证据'],
          acceptanceCriteria: ['怎么算确认清楚'],
          verificationCommands: [],
          allowedTools: ['read', 'grep'],
          writeScope: 'readonly',
        },
      ],
      verification: ['整体测试与回归计划'],
      strategy: '串行或并行、冲突与失败处理',
      budget: '专家数、轮次、并发与超时',
    }),
    '```',
  )

  return {
    task: lines.join('\n'),
    title: '汇总实施计划',
    expectedOutput: '一份可直接审阅的实施计划（目标、方案、分工、任务、验收、风险）',
    // 协调者的产物是程序要解析的 JSON，不是给人看的结论：默认 4000 字截断
    // 会把未闭合的 JSON 交给解析器，是前几次计划生成失败的根本原因。
    outputLimit: DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT,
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
 * 一句话原则：**没执行的验证不写成通过**。有独立验收结果时按真实退出码呈现，
 * 没有时计划里的验证项一律标「未执行」，由用户或后续回归任务决定怎么补。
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

  // 任务全绿不代表整体验收通过：验收命令的红绿必须直接出现在总结里，
  // 否则第一行「成功 9 / 失败 0」会把有问题的交付读成一切正常。
  const checks = state.verification?.checks ?? []
  const checkFailed = checks.filter((check) => !check.passed).length
  const lines = [
    `执行结果：成功 ${succeeded.length} / 失败 ${failed.length} / 阻塞 ${blocked.length}` +
      (cancelled.length > 0 ? ` / 取消 ${cancelled.length}` : '') +
      (other.length > 0 ? ` / 未完成 ${other.length}` : '') +
      (checks.length > 0
        ? `；独立验收 ${checkFailed > 0 ? `未全部通过（${checks.length - checkFailed}/${checks.length} 条命令通过）` : '全部通过'}`
        : ''),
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
    // UUID 全长会把报告行撑得极宽且难以扫读；展示前 8 位足够对上任务详情。
    const session = task.childSessionId ? `（子会话 ${task.childSessionId.slice(0, 8)}）` : ''
    lines.push(`- ${task.id} ${task.title}：${label}${session}`)
    if (task.reason) lines.push(`  - 原因：${task.reason.replace(/\s+/g, ' ')}`)
  }

  lines.push('', '## 验证')
  const result = state.verification
  if (result && result.checks.length > 0) {
    // 有真实执行结果时按退出码说话：执行子会话自报「测试通过」不算验收，
    // 这里只呈现宿主放行并真的跑过的命令。
    const passed = result.checks.filter((check) => check.passed).length
    lines.push(
      `独立验收：${result.status === 'ok' ? '全部通过' : result.status === 'skipped' ? '无可执行命令' : '未全部通过'}` +
        `（${passed}/${result.checks.length} 条命令退出码为 0）`,
    )
    if (result.note) lines.push(`- 说明：${result.note.replace(/\s+/g, ' ')}`)
    for (const check of result.checks) {
      const mark = check.passed ? '[x]' : '[ ]'
      const code = check.executed ? `退出码 ${check.exitCode ?? '未知'}` : '未执行'
      const owner = check.taskId ? `${check.taskId} ` : ''
      lines.push(`- ${mark} ${owner}\`${check.command}\`：${code}`)
      if (check.summary) lines.push(`  - ${check.summary.replace(/\s+/g, ' ')}`)
    }
    // 计划里还有没被命令覆盖的验证项：不能因为跑过几条命令就宣称整份计划验完了。
    const uncovered = (state.plan?.plan.verification ?? []).filter(
      (item) => !result.checks.some((check) => check.summary.includes(item) || check.command.includes(item)),
    )
    if (uncovered.length > 0) {
      lines.push('', '以下整体验证项没有对应的可执行命令，仍需人工确认：')
      for (const item of uncovered) lines.push(`- [ ] ${item}`)
    }
  } else {
    const verification = state.plan?.plan.verification ?? []
    if (result?.note) lines.push(`独立验收未产出结果：${result.note.replace(/\s+/g, ' ')}`)
    if (verification.length === 0) {
      lines.push('计划里没有列出验证项。')
    } else {
      lines.push('以下验证项**未执行**，需要人工或后续回归任务补上：')
      for (const item of verification) lines.push(`- [ ] ${item}`)
    }
  }

  if (failed.length > 0 || blocked.length > 0) {
    lines.push('', '## 需要处理')
    lines.push('失败与阻塞的任务不会自动重试；核对原因后可显式重试，或调整计划后重新确认。')
  }

  return lines.join('\n')
}

/** 一条待验收命令及其来源任务。 */
export type VerificationCommandRef = { command: string; taskId?: string }

/** 一次验收最多跑几条命令：验收是确认，不是把整套 CI 重跑一遍。 */
export const MAX_VERIFICATION_COMMANDS = 12

/**
 * 收集计划里申报过的验证命令。
 *
 * 只收**真的派发过**的任务（成功或失败）申报的命令：pending/blocked/cancelled
 * 的任务没有产出，跑它的验收命令只会得到一份与本次交付无关的红绿。
 * 同一条命令被多个任务申报时只跑一次，归属记在第一个任务上。
 */
export function collectVerificationCommands(state: AnalysisState): VerificationCommandRef[] {
  const tasks = state.plan?.plan.tasks ?? []
  const seen = new Map<string, VerificationCommandRef>()
  for (const task of tasks) {
    if (task.status !== 'succeeded' && task.status !== 'failed') continue
    for (const raw of task.verificationCommands ?? []) {
      const command = normalizeCommand(raw)
      if (!command || seen.has(command)) continue
      seen.set(command, { command, taskId: task.id })
      if (seen.size >= MAX_VERIFICATION_COMMANDS) return [...seen.values()]
    }
  }
  return [...seen.values()]
}

/**
 * 派发给独立验收子会话的任务文本。
 *
 * 与执行子会话彻底分开：执行者自报「测试通过」不算验收。这里只让它跑计划里
 * 申报过的确切命令，宿主侧再用命令白名单兜底——提示词是概率性的，白名单才是边界。
 */
export function buildVerificationTask(
  commands: VerificationCommandRef[],
  requirement: string,
): DelegationTask {
  const lines = [
    '你是独立的验收执行者。实施子会话已经交付，你的唯一职责是**真实执行**下面列出的命令并报告结果。',
    '',
    '硬性要求：',
    '- 逐条执行下面的命令，**原文照跑**：不要改写、不要加参数、不要换成你认为等价的命令。',
    '- 只跑这些命令。系统只放行这份清单，跑别的会被直接拒绝。',
    '- 不要修改任何文件，不要安装依赖，不要派发子会话。',
    '- 命令失败就如实报告失败与退出码，不要为了让结果好看而重试到通过或改命令。',
    '- 在项目根目录执行；命令本身带 cd 的按原文执行。',
    '',
    '【需求背景】',
    requirement.trim(),
    '',
    '【待执行命令】',
    ...commands.map((item, index) => `${index + 1}. ${item.command}${item.taskId ? `（来自 ${item.taskId}）` : ''}`),
    '',
    '【输出格式】',
    '先跑完所有命令，再只输出一个 ```json 代码块，前后不要任何说明：',
    '```json',
    JSON.stringify({
      checks: [
        { command: '命令原文', executed: true, exitCode: 0, summary: '输出摘要或失败原因（一句话）' },
      ],
    }),
    '```',
    '- command 必须与上面清单里的原文一致，系统按它对齐结果。',
    '- exitCode 写真实退出码；没跑成就写 executed: false 并在 summary 说明原因。',
    '- 不要输出清单以外的命令结果。',
  ]

  return {
    task: lines.join('\n'),
    title: '独立验收：执行计划申报的命令',
    expectedOutput: '每条申报命令的真实退出码与输出摘要',
    outputLimit: DELEGATION_STRUCTURED_OUTPUT_CHAR_LIMIT,
  }
}

/**
 * 解析验收结果。
 *
 * 只认申报清单里的命令：模型多报一条「全绿」的命令不会被采纳，漏报的命令一律
 * 记成未执行而不是通过。退出码缺失时按未通过处理——拿不到证据就不算证据。
 */
export function parseVerification(
  raw: string,
  commands: VerificationCommandRef[],
  now: number,
): AnalysisVerification {
  let reported = new Map<string, Record<string, unknown>>()
  try {
    const parsed = extractJsonObject(raw)
    const record = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
    const list = Array.isArray(record.checks) ? record.checks : []
    for (const item of list) {
      if (!item || typeof item !== 'object') continue
      const check = item as Record<string, unknown>
      const command = normalizeCommand(asText(check.command))
      if (command) reported.set(command, check)
    }
  } catch {
    // 解析失败不等于验收通过：下面会把每条命令都记成未执行。
    reported = new Map()
  }

  const checks: VerificationCheck[] = commands.map((ref) => {
    const item = reported.get(ref.command)
    if (!item) {
      return {
        command: ref.command,
        ...(ref.taskId ? { taskId: ref.taskId } : {}),
        executed: false,
        passed: false,
        summary: '验收子会话没有报告这条命令',
      }
    }
    const exitCode = typeof item.exitCode === 'number' && Number.isFinite(item.exitCode) ? item.exitCode : null
    const executed = item.executed === true && exitCode !== null
    return {
      command: ref.command,
      ...(ref.taskId ? { taskId: ref.taskId } : {}),
      executed,
      ...(exitCode !== null ? { exitCode } : {}),
      passed: executed && exitCode === 0,
      summary: asText(item.summary) || (executed ? `退出码 ${exitCode}` : '未报告退出码'),
    }
  })

  const status: AnalysisVerification['status'] =
    checks.length === 0 ? 'skipped' : checks.every((check) => check.passed) ? 'ok' : 'failed'
  return { at: now, status, checks }
}
