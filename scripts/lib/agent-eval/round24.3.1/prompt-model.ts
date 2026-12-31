/**
 * Round 24.3.1：场景 → 系统提示 + 用户轮次的构造（与真实运行时同一套 prompt 组装）。
 */
import type { AgentContext, SessionMode } from '@nioma/protocol'
import {
  buildSystemPreambleSections,
  buildTurnPromptParts,
} from '../../../../apps/desktop/src/main/services/prompt-context'
import { syntheticMcpSpecs } from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import { buildRealToolCatalog } from '../../../../apps/desktop/src/main/services/real-tool-definitions'
import type { RoundScenario } from '../round24.2.1/scenarios'

export function buildScenarioPrompt(scenario: RoundScenario): { system: string; turnFull: string } {
  const toolOptions = scenario.toolOptions ?? {}
  const sessionMode: SessionMode = toolOptions.mode ?? 'agent'
  const builtins = buildRealToolCatalog(toolOptions).effective.map((tool) => tool.name)
  const extraNames = syntheticMcpSpecs(scenario.extraMcpTools ?? 0).map((tool) => tool.name)
  const fullNames = [...builtins, ...extraNames]
  const sections = buildSystemPreambleSections(
    scenario.context as AgentContext | undefined,
    sessionMode,
    false,
    undefined,
    {
      scope: toolOptions.scope ?? 'project',
      tools: toolOptions.tools ?? 'auto',
      toolNames: new Set(fullNames),
    },
  )
  const system = sections.map((section) => section.text).join('\n\n')
  const turnFull = buildTurnPromptParts(
    scenario.context as AgentContext | undefined,
    scenario.userInput,
    sessionMode,
  ).full
  return { system, turnFull }
}
