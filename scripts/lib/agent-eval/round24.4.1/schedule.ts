/**
 * Round 24.4.1 P1-2：按重复轮次交替 AD/DA 的 A/D 配对执行计划。
 *
 * 修复 24.3.8 alternate 按「场景序号」交替导致单一场景重复多次时
 * 出现连续全部 A 再连续全部 D 的问题：这里以 repeatIndex 为交替主轴。
 */
export interface ScheduledTask<TMode extends string = 'A' | 'D'> {
  order: number
  scenarioId: string
  mode: TMode
  /** 0-based 重复轮次。 */
  repeatIndex: number
  /** 1-based 轮次（展示用）。 */
  repeatNumber: number
  pairKey: string
}

export interface PerRepeatSchedule<TMode extends string = 'A' | 'D'> {
  repeats: number
  modes: TMode[]
  tasks: Array<ScheduledTask<TMode>>
  perRepeatOrders: Array<{
    repeatIndex: number
    order: TMode[]
    firstMode: TMode
    alternatedFromPrevious: boolean | null
  }>
}

export function buildPerRepeatAlternatingSchedule<TMode extends string = 'A' | 'D'>(input: {
  scenarios: readonly string[]
  modes?: readonly TMode[]
  repeats: number
  /** 起始顺序：'ad' 表示 repeat 0 先 A 后 D。 */
  startOrder?: 'ad' | 'da'
}): PerRepeatSchedule<TMode> {
  const modes = [...(input.modes ?? (['A', 'D'] as unknown as TMode[]))]
  if (modes.length !== 2) {
    throw new Error('按重复轮次交替仅支持 2 个模式（A/D）')
  }
  if (!Number.isInteger(input.repeats) || input.repeats < 1) {
    throw new Error('repeats 必须是正整数')
  }
  if (input.scenarios.length === 0) throw new Error('scenarios 不能为空')
  const [first, second] = modes as [TMode, TMode]
  const startWithAd = (input.startOrder ?? 'ad') === 'ad'
  const tasks: ScheduledTask<TMode>[] = []
  const perRepeatOrders: PerRepeatSchedule<TMode>['perRepeatOrders'] = []
  let order = 0
  let previousFirst: TMode | null = null
  for (let repeatIndex = 0; repeatIndex < input.repeats; repeatIndex += 1) {
    const ad = repeatIndex % 2 === 0 ? startWithAd : !startWithAd
    const pairOrder: TMode[] = ad ? [first, second] : [second, first]
    for (const scenarioId of input.scenarios) {
      for (const mode of pairOrder) {
        tasks.push({
          order,
          scenarioId,
          mode,
          repeatIndex,
          repeatNumber: repeatIndex + 1,
          pairKey: `${scenarioId}:${mode}:${repeatIndex}`,
        })
        order += 1
      }
    }
    perRepeatOrders.push({
      repeatIndex,
      order: pairOrder,
      firstMode: pairOrder[0]!,
      alternatedFromPrevious: previousFirst === null ? null : previousFirst !== pairOrder[0],
    })
    previousFirst = pairOrder[0]!
  }
  return { repeats: input.repeats, modes, tasks, perRepeatOrders }
}

export interface AlternationEvidence {
  repeats: number
  tasksTotal: number
  perRepeatOrders: PerRepeatSchedule['perRepeatOrders']
  /** 相邻同模式任务的最大连续次数（结构良好时 <= 2）。 */
  maxConsecutiveSameMode: number
  /** 每个重复轮次配对顺序与上一轮严格相反。 */
  alternatesEveryRepeat: boolean
  /** 是否存在「全部 A 连续执行完再全部 D」的旧问题。 */
  contiguousAllAThenAllD: boolean
  pairs: Array<{
    repeatIndex: number
    scenarioId: string
    order: Array<'A' | 'D'>
  }>
}

export function summarizeAlternationEvidence(
  schedule: PerRepeatSchedule<'A' | 'D'>,
): AlternationEvidence {
  let maxRun = 0
  let currentRun = 0
  let previousMode: string | null = null
  for (const task of schedule.tasks) {
    if (task.mode === previousMode) currentRun += 1
    else currentRun = 1
    previousMode = task.mode
    if (currentRun > maxRun) maxRun = currentRun
  }
  const alternatesEveryRepeat = schedule.perRepeatOrders.every(
    (item) => item.repeatIndex === 0 || item.alternatedFromPrevious === true,
  )
  const modesSequence = schedule.tasks.map((task) => task.mode)
  const lastA = modesSequence.lastIndexOf('A')
  const firstD = modesSequence.indexOf('D')
  const contiguousAllAThenAllD = lastA !== -1 && firstD !== -1 && lastA < firstD
  const pairs: AlternationEvidence['pairs'] = []
  for (let repeatIndex = 0; repeatIndex < schedule.repeats; repeatIndex += 1) {
    for (const scenarioId of [...new Set(schedule.tasks.map((task) => task.scenarioId))]) {
      const pair = schedule.tasks
        .filter((task) => task.repeatIndex === repeatIndex && task.scenarioId === scenarioId)
        .map((task) => task.mode)
      if (pair.length > 0) pairs.push({ repeatIndex, scenarioId, order: pair })
    }
  }
  return {
    repeats: schedule.repeats,
    tasksTotal: schedule.tasks.length,
    perRepeatOrders: schedule.perRepeatOrders,
    maxConsecutiveSameMode: maxRun,
    alternatesEveryRepeat,
    contiguousAllAThenAllD,
    pairs,
  }
}
