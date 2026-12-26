/**
 * 压缩失败治理器（第九轮）。
 *
 * Nioma 的 runAgent 每轮都会创建并在结束时 dispose 一个 Pi AgentSession，
 * 因此把连续失败计数 / 熔断状态放在 wrapCompactionStream 的闭包里，无法跨
 * 多次 runAgent 生效。这里把失败状态提升到 utilityProcess 级别的
 * CompactionGovernor，按**逻辑会话**（Nioma sessionId）索引：
 *
 * - 同一逻辑会话跨多次 AgentSession 共享连续失败计数与熔断状态；
 * - 不同会话严格隔离（按 sessionKey 分桶，失败状态永不跨 key 读取）；
 * - 自动压缩达到上限后短路后续摘要模型请求，避免无效付费与循环；
 * - 有效摘要成功后重置；模型 / 渠道切换（modelKey 变化）自动重置；
 * - 用户手动重试走 `mode: 'manual'`，显式清零熔断状态，保证会话可恢复；
 * - 状态只保存在进程内存：应用/运行时进程重启即清空。理由：重启本身是
 *   用户的显式恢复动作；持久化熔断状态没有对应的失效语义，容易在模型或
 *   配置修好后仍阻断会话，且不需要为此引入新的存储/数据库；
 * - 状态表有界（默认最多 256 个会话，超限按最近更新时间淘汰最旧条目），
 *   删除会话时也可显式 forget；
 * - 同一会话的摘要调用通过 promise 链串行化，避免并发读取/更新计数竞态。
 */
import type {
  AssistantMessageEvent,
  AssistantMessageEventStream,
  Model,
  Api,
} from '@earendil-works/pi-ai'
import type { StreamFn } from '@earendil-works/pi-agent-core'
import {
  CIRCUIT_OPEN_ERROR_MESSAGE,
  classifyCompactionResponse,
  invalidSummaryErrorMessage,
  isSummarizationContext,
  rejectedCompactionStream,
  replayCompactionEvents,
  type CompactionSummaryIssue,
} from './compaction-guard'

export interface CompactionGovernorOptions {
  /** 同一逻辑会话连续无效摘要上限（默认 2）。 */
  maxConsecutiveInvalid?: number
  /** 最多保留多少个逻辑会话的失败状态（默认 256）。 */
  maxSessions?: number
  now?: () => number
}

export interface CompactionFailureState {
  consecutiveInvalid: number
  circuitOpen: boolean
  /** 进入熔断（或最后一次失败）时使用的模型 / 渠道标识。 */
  modelKey: string | null
  skippedCalls: number
  totalRejected: number
  updatedAt: number
}

export interface CompactionGovernorEvents {
  onRejected?: (info: {
    sessionKey: string
    issue: CompactionSummaryIssue
    errorMessage: string
  }) => void
  onCircuitOpen?: (info: { sessionKey: string; skippedCalls: number; errorMessage: string }) => void
  onReset?: (info: { sessionKey: string; reason: 'success' | 'manual' | 'model-switch' | 'forget' }) => void
}

interface SessionBucket {
  state: CompactionFailureState
  /** 串行化同一会话的摘要调用，避免并发状态更新竞态。 */
  chain: Promise<unknown>
}

export function compactionModelKey(model: Partial<Model<Api>> | null | undefined): string {
  if (!model) return ''
  const record = model as { provider?: unknown; id?: unknown; baseUrl?: unknown; api?: unknown }
  return [
    typeof record.provider === 'string' ? record.provider : '',
    typeof record.id === 'string' ? record.id : '',
    typeof record.baseUrl === 'string' ? record.baseUrl : '',
    typeof record.api === 'string' ? record.api : '',
  ].join('|')
}

export class CompactionGovernor {
  private readonly buckets = new Map<string, SessionBucket>()
  private readonly maxConsecutiveInvalid: number
  private readonly maxSessions: number
  private readonly now: () => number
  private events: CompactionGovernorEvents = {}

  constructor(options: CompactionGovernorOptions = {}) {
    this.maxConsecutiveInvalid = Math.max(1, options.maxConsecutiveInvalid ?? 2)
    this.maxSessions = Math.max(1, options.maxSessions ?? 256)
    this.now = options.now ?? Date.now
  }

  setEvents(events: CompactionGovernorEvents): void {
    this.events = events
  }

  /** 读取某逻辑会话的状态快照（诊断与测试使用）。 */
  snapshot(sessionKey: string): CompactionFailureState | null {
    const bucket = this.buckets.get(sessionKey)
    return bucket ? { ...bucket.state } : null
  }

  size(): number {
    return this.buckets.size
  }

  /** 用户手动重试 / 外部恢复：清除熔断与计数。 */
  reset(sessionKey: string, reason: 'manual' | 'model-switch' = 'manual'): void {
    const bucket = this.buckets.get(sessionKey)
    if (!bucket) return
    this.clearFailure(bucket, reason)
  }

  /** 会话被删除 / 切换走后释放状态，防止无界增长。 */
  forget(sessionKey: string): void {
    if (!this.buckets.has(sessionKey)) return
    this.buckets.delete(sessionKey)
    this.events.onReset?.({ sessionKey, reason: 'forget' })
  }

  clear(): void {
    this.buckets.clear()
  }

  private bucketFor(sessionKey: string): SessionBucket {
    const existing = this.buckets.get(sessionKey)
    if (existing) return existing
    const bucket: SessionBucket = {
      state: {
        consecutiveInvalid: 0,
        circuitOpen: false,
        modelKey: null,
        skippedCalls: 0,
        totalRejected: 0,
        updatedAt: this.now(),
      },
      chain: Promise.resolve(),
    }
    this.buckets.set(sessionKey, bucket)
    this.evictIfNeeded()
    return bucket
  }

  private evictIfNeeded(): void {
    while (this.buckets.size > this.maxSessions) {
      let oldestKey: string | null = null
      let oldestAt = Number.POSITIVE_INFINITY
      for (const [key, bucket] of this.buckets) {
        if (bucket.state.updatedAt < oldestAt) {
          oldestAt = bucket.state.updatedAt
          oldestKey = key
        }
      }
      if (!oldestKey) break
      this.buckets.delete(oldestKey)
    }
  }

  private clearFailure(bucket: SessionBucket, reason: 'success' | 'manual' | 'model-switch'): void {
    bucket.state = {
      consecutiveInvalid: 0,
      circuitOpen: false,
      modelKey: null,
      skippedCalls: 0,
      totalRejected: bucket.state.totalRejected,
      updatedAt: this.now(),
    }
    bucket.state.updatedAt = this.now()
    // onReset 由调用方按 sessionKey 触发
    void reason
  }

  /**
   * 包装某个 AgentSession 的 streamFunction。每次创建 AgentSession 都调用一次，
   * 但失败状态保存在 governor 中，所以跨 AgentSession 继续生效。
   *
   * @param mode auto：自动压缩（受熔断约束）；manual：用户手动压缩（显式恢复路径）。
   */
  wrap(sessionKey: string, original: StreamFn, mode: 'auto' | 'manual' = 'auto'): StreamFn {
    const wrapped: StreamFn = async (model, context, streamOptions) => {
      if (!isSummarizationContext(context)) {
        return original(model, context, streamOptions) as Promise<AssistantMessageEventStream>
      }
      const bucket = this.bucketFor(sessionKey)
      const currentModelKey = compactionModelKey(model)
      // 同步决定：先进入本会话的串行队列，再在队列内做状态检查与调用。
      const run = async (): Promise<AssistantMessageEventStream> => {
        this.syncModelState(sessionKey, bucket, currentModelKey)

        if (mode === 'manual') {
          // 用户主动重试：清零失败状态后真实发起一次摘要请求。
          if (bucket.state.consecutiveInvalid > 0 || bucket.state.circuitOpen) {
            this.clearFailure(bucket, 'manual')
            this.events.onReset?.({ sessionKey, reason: 'manual' })
          }
        } else if (bucket.state.circuitOpen) {
          bucket.state.skippedCalls += 1
          bucket.state.updatedAt = this.now()
          this.events.onCircuitOpen?.({
            sessionKey,
            skippedCalls: bucket.state.skippedCalls,
            errorMessage: CIRCUIT_OPEN_ERROR_MESSAGE,
          })
          return await rejectedCompactionStream(model, CIRCUIT_OPEN_ERROR_MESSAGE)
        }

        const stream = await original(model, context, streamOptions)
        const events: AssistantMessageEvent[] = []
        for await (const event of stream) events.push(event)
        const final = await stream.result()
        const classification = classifyCompactionResponse(final)

        if (classification.kind === 'passthrough') {
          return await replayCompactionEvents(events)
        }
        if (classification.kind === 'accept') {
          const hadFailure = bucket.state.consecutiveInvalid > 0 || bucket.state.circuitOpen
          this.clearFailure(bucket, 'success')
          // 成功摘要后重置模型标识为当前模型，便于后续切换判断。
          bucket.state.modelKey = currentModelKey
          if (hadFailure) this.events.onReset?.({ sessionKey, reason: 'success' })
          return await replayCompactionEvents(events)
        }

        const errorMessage = invalidSummaryErrorMessage(classification.issue)
        bucket.state.consecutiveInvalid += 1
        bucket.state.totalRejected += 1
        bucket.state.modelKey = currentModelKey
        bucket.state.updatedAt = this.now()
        this.events.onRejected?.({ sessionKey, issue: classification.issue, errorMessage })
        if (bucket.state.consecutiveInvalid >= this.maxConsecutiveInvalid) {
          bucket.state.circuitOpen = true
        }
        return await rejectedCompactionStream(model, errorMessage)
      }

      const next = bucket.chain.then(run, run)
      bucket.chain = next.catch(() => undefined)
      return next
    }
    return wrapped
  }

  private syncModelState(sessionKey: string, bucket: SessionBucket, currentModelKey: string): void {
    if (!bucket.state.modelKey || bucket.state.modelKey === currentModelKey) return
    // 模型或渠道变化：此前失败结论不再适用，自动清除熔断与计数。
    const hadFailure = bucket.state.consecutiveInvalid > 0 || bucket.state.circuitOpen
    this.clearFailure(bucket, 'model-switch')
    bucket.state.modelKey = currentModelKey
    if (hadFailure) this.events.onReset?.({ sessionKey, reason: 'model-switch' })
  }
}

/** 进程级默认治理器（utilityProcess 内共享）。 */
export const compactionGovernor = new CompactionGovernor()
