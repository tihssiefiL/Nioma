import { atom } from 'jotai'
import type { TurnQueueItem, TurnQueueSnapshot } from '@nioma/protocol'

export interface Queue {
  /** 队列项带 id：渲染层的编辑/移动/移除都按 id 增量提交，不整体覆盖。 */
  items: TurnQueueItem[]
  paused: boolean
  /** 主进程正在发出队首这一条（渲染层只读）。 */
  sending?: boolean
  /** 统一调度资格状态与阻塞原因（第十八轮：待结算补偿期间不派发）。 */
  dispatchState?: string
  blockedReason?: string
}
type Queues = Record<string, Queue>

/**
 * 排队状态以主进程为准（手机 `sessions/enqueue` 与桌面共用同一个队列，
 * 主进程是唯一调度者）。这里只缓存同步来的快照：`AGENT_PUSH.QUEUE` 推送与首屏拉取。
 */
const current = atom<Queues>({})

/** 兼容旧界面：排队不再写 localStorage，保存失败提示保持关闭。 */
export const queueSaveFailedAtom = atom(false)

export const turnQueuesAtom = atom(
  get => get(current),
  (get, set, update: (previous: Queues) => Queues) => {
    set(current, update(get(current)))
  },
)

function toQueue(snapshot: TurnQueueSnapshot): Queue {
  return {
    items: snapshot.items.map((item) => ({ id: item.id, text: item.text })),
    paused: snapshot.paused,
    sending: snapshot.sending,
    ...(snapshot.dispatchState ? { dispatchState: snapshot.dispatchState } : {}),
    ...(snapshot.blockedReason ? { blockedReason: snapshot.blockedReason } : {}),
  }
}

/** 应用一条排队快照（推送或拉取）；空队列从视图中移除。 */
export const applyQueueSnapshotAtom = atom(null, (_get, set, snapshot: TurnQueueSnapshot) => {
  set(current, (previous) => {
    const next = { ...previous }
    if (snapshot.items.length === 0) delete next[snapshot.sessionId]
    else next[snapshot.sessionId] = toQueue(snapshot)
    return next
  })
})

export const applyQueueListAtom = atom(null, (_get, set, list: TurnQueueSnapshot[]) => {
  set(
    current,
    Object.fromEntries(list.map((snapshot) => [snapshot.sessionId, toQueue(snapshot)])),
  )
})

export const dropTurnQueueAtom = atom(null, (_get, set, id: string) => {
  set(current, (previous) => {
    if (!previous[id]) return previous
    const next = { ...previous }
    delete next[id]
    return next
  })
})
