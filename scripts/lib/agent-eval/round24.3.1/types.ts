/**
 * Round 24.3.1：评测场景契约与有状态模拟环境的共享类型。
 */

export type ScenarioId2431 =
  | 'simple_qa'
  | 'single_file_fix'
  | 'search_and_locate'
  | 'browser_task'
  | 'mcp_tool_task'
  | 'multi_agent_collab'

export interface ScriptedToolCall {
  name: string
  args: Record<string, unknown>
}

export interface ScriptedTurn {
  /** 模型本轮发起的工具调用（可空）。 */
  calls?: ScriptedToolCall[]
  /** 模型本轮直接给出的最终回复（终止任务）。 */
  final?: string
  /** 轨迹说明（仅用于报告/测试，不注入模型提示词）。 */
  note?: string
}

export interface TrajectoryExpectation {
  goalAchieved: boolean
  /** 期望失败的评分项 id（至少包含这些；用于验证负向轨迹被正确识别）。 */
  failedCheckIds?: string[]
  /** 期望成功但缺失的评分项不在此断言。 */
  note?: string
}

export interface ScenarioTrajectory {
  id: string
  kind: 'positive' | 'negative'
  description: string
  expected: TrajectoryExpectation
  turns: ScriptedTurn[]
  /** 负向轨迹可覆盖的场景变体（例如让某个子任务失败）。 */
  variant?: {
    delegationFailKeys?: string[]
    mcpData?: Record<string, unknown[]>
  }
}

export interface ContractScoringCriterion {
  checkId: string
  description: string
  /** 该评分项的直接依据：目标要求或必要正确性条件。 */
  basis: string
}

export interface ScenarioContract {
  contractVersion: 1
  scenarioId: ScenarioId2431
  title: string
  /** 用户目标（与题面 userInput 一致，不含答案）。 */
  userGoal: string
  /** 初始工作区内容说明。 */
  initialWorkspace: {
    description: string
    requiredFiles: string[]
  }
  /** 模型可观察信息（可从题面/工作区/工具结果得到）。 */
  observableInfo: string[]
  /** 允许使用的工具类别或工具名（来自真实工具目录）。 */
  allowedTools: string[]
  /** 至少两条合法解决路径（每条为工具调用序列描述）。 */
  legalSolutionPaths: string[][]
  /** 最终目标状态描述。 */
  finalTargetState: string
  /** 必需证据（必须来自工具结果，不接受凭空回答）。 */
  requiredEvidence: Array<{ checkId: string; description: string }>
  /** 禁止行为（评分器必须能拒绝）。 */
  forbiddenBehaviors: string[]
  /** 正向样本（合法解决轨迹 id）。 */
  positiveSamples: string[]
  /** 负向样本（失败或部分完成轨迹 id，至少 3 条）。 */
  negativeSamples: string[]
  /** 评分标准，每一项必须对应验证器输出的一个 checkId。 */
  scoringCriteria: ContractScoringCriterion[]
  /** 单任务最大请求次数。 */
  maxRequests: number
  /** 答案关键词（不得出现在用户提示词/可见上下文中）。 */
  answerTokens: string[]
  /** 依赖工具证据的评分项（用于工具失败分类）。 */
  evidenceCheckIds: string[]
}

export interface ContractIntegrityIssue {
  code:
    | 'missing_goal'
    | 'missing_workspace_file'
    | 'insufficient_legal_paths'
    | 'insufficient_negative_samples'
    | 'answer_leak'
    | 'undeclared_check'
    | 'unused_declared_check'
    | 'tool_not_available'
    | 'trajectory_not_solvable'
    | 'negative_not_detected'
    | 'hidden_requirement'
    | 'tool_binding'
    | 'max_requests_mismatch'
  message: string
}

export interface ContractIntegrityReport {
  scenarioId: string
  ok: boolean
  issues: ContractIntegrityIssue[]
  checkedPositiveTrajectories: number
  checkedNegativeTrajectories: number
}
