/**
 * Round 24.3.1：评测场景包注册表。
 *
 * - round24.2.1：历史场景集（保持原样，用于历史回归与 24.2.x/24.3 既有测试）；
 * - round24.3.1：本轮修复后的六个真实评测场景（契约 + 有状态工作区 + 独立验证器）。
 */
import { ROUND_2421_SCENARIOS, type RoundScenario } from '../round24.2.1/scenarios'
import { ROUND_2431_SCENARIOS } from './scenarios'

export type ScenarioPackId = 'round24.2.1' | 'round24.3.1'

export const SCENARIO_PACK_IDS: ScenarioPackId[] = ['round24.2.1', 'round24.3.1']
export const DEFAULT_SCENARIO_PACK: ScenarioPackId = 'round24.2.1'

export function scenariosForPack(pack: ScenarioPackId): RoundScenario[] {
  return pack === 'round24.3.1' ? (ROUND_2431_SCENARIOS as unknown as RoundScenario[]) : ROUND_2421_SCENARIOS
}

export function scenarioIdsForPack(pack: ScenarioPackId): string[] {
  return scenariosForPack(pack).map((scenario) => scenario.id)
}
