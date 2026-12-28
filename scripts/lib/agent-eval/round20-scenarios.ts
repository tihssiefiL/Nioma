/**
 * 第二十轮 E121–E140：多 Agent 协作效率与交付质量治理评测入口。
 *
 * E121–E130：历史任务恢复隔离、记忆预算/相关性、子 Agent 记忆继承、
 * 同名工具不同目标失败证据、交付真实性与父子结果一致性。
 * E131–E140：并发文件冲突、调度并发、取消/超时/异常恢复、子上下文成本、
 * 只读策略、重复委派、记忆失效与端到端多 Agent 交付。
 */
import {
  cleanupRound20Temps,
  round20ResumeMemoryRunners,
  type Round20ScenarioResult,
} from './round20-resume-memory-scenarios'
import {
  cleanupRound20MultiAgentTemps,
  round20MultiAgentRunners,
} from './round20-multi-agent-scenarios'

export type { Round20ScenarioResult }

export const round20Runners: Array<() => Promise<Round20ScenarioResult>> = [
  ...round20ResumeMemoryRunners,
  ...round20MultiAgentRunners,
].map((run) => async () => {
  try {
    return await run()
  } finally {
    cleanupRound20Temps()
    cleanupRound20MultiAgentTemps()
  }
})
