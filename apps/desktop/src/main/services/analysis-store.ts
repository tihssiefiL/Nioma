import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type {
  AnalysisState,
  ExpertBrief,
  RetiredExpert,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

export type AnalysisReadResult =
  | { kind: 'ok'; state: unknown }
  | { kind: 'missing' }
  | {
      kind: 'error'
      code: string
      message: string
      retryable: boolean
      recoveryRequired: boolean
    }

export interface AnalysisPersistence {
  read(sessionId: string): AnalysisReadResult
  write(state: AnalysisState): void
}

export class AnalysisStoreError extends Error {
  readonly code: string
  readonly retryable: boolean
  readonly recoveryRequired: boolean
  constructor(
    code: string,
    message: string,
    options: { retryable?: boolean; recoveryRequired?: boolean } = {},
  ) {
    super(message)
    this.name = 'AnalysisStoreError'
    this.code = code
    this.retryable = options.retryable ?? false
    this.recoveryRequired = options.recoveryRequired ?? false
  }
}

function assertSessionId(sessionId: string): string {
  const trimmed = sessionId.trim()
  // The id becomes a directory name: refuse anything that could escape it.
  if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..') {
    throw new Error('会话 ID 无效')
  }
  return trimmed
}

/** 校验解密后的分析状态文档形状；不符合时返回 null（由调用方按损坏处理）。 */
export function isValidAnalysisDocument(value: unknown): value is AnalysisState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Partial<AnalysisState>
  return typeof record.sessionId === 'string' && typeof record.stage === 'string'
}

/**
 * 需求分析的持久化状态。
 *
 * 存在会话自己的目录里（`sessions/<id>/analysis.json`），与 `tasks.json`、
 * `events.jsonl` 同级。删会话只摘索引、目录留在磁盘（与日志同一口径），所以父会话
 * 和它的子会话被级联删掉后这里也不会跟着消失；id 不复用，残留的 `analysis.json`
 * 既不会被新的会话读到，也不会出现在会话列表里。需要清整棵树的文件就另外做一次
 * 按目录的清理，不要指望会话删除顺手带走它。
 *
 * 未注入加密持久化时保持既有明文行为（兼容旧数据、损坏当无记录）。
 * 隔离加密实验注入 persistence 后：密钥不可用/数据损坏/读取失败一律显式抛错，
 * 绝不返回空状态让上层重新初始化并覆盖已有数据。
 *
 * 与 `SessionTaskStore` 刻意分开：那边是「这次对话做到第几步」的线性清单，
 * 这边是带版本、审批、提案与派发关系的编排状态，两者语义和生命周期都不同。
 */
export class AnalysisStore {
  private readonly sessionsDir: string
  private readonly persistence: AnalysisPersistence | null

  constructor(
    sessionsDir: string = join(getConfigDir(), 'sessions'),
    options: { persistence?: AnalysisPersistence } = {},
  ) {
    this.sessionsDir = sessionsDir
    this.persistence = options.persistence ?? null
  }

  private pathFor(sessionId: string): string {
    return join(this.sessionsDir, assertSessionId(sessionId), 'analysis.json')
  }

  get(sessionId: string): AnalysisState | undefined {
    const id = assertSessionId(sessionId)
    if (this.persistence) {
      const result = this.persistence.read(id)
      if (result.kind === 'missing') return undefined
      if (result.kind === 'error') {
        throw new AnalysisStoreError(result.code, result.message, {
          retryable: result.retryable,
          recoveryRequired: result.recoveryRequired,
        })
      }
      if (!isValidAnalysisDocument(result.state)) {
        throw new AnalysisStoreError('ANALYSIS_DATA_CORRUPT', '加密分析状态数据结构无效，拒绝按空状态覆盖', {
          recoveryRequired: true,
        })
      }
      return normalize(result.state)
    }
    const file = this.pathFor(id)
    if (!existsSync(file)) return undefined
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<AnalysisState>
      if (typeof parsed.sessionId !== 'string' || typeof parsed.stage !== 'string') return undefined
      return normalize(parsed as AnalysisState)
    } catch {
      // 明文模式兼容旧行为：损坏时当作「没有记录」。
      return undefined
    }
  }

  save(state: AnalysisState): AnalysisState {
    if (this.persistence) {
      try {
        this.persistence.write(state)
      } catch (error) {
        const code =
          typeof (error as { code?: unknown } | null)?.code === 'string'
            ? (error as { code: string }).code
            : 'ANALYSIS_WRITE_FAILED'
        const message = error instanceof Error ? error.message : String(error)
        throw new AnalysisStoreError(code, `分析状态写入失败：${message}`, {
          retryable: true,
          recoveryRequired: false,
        })
      }
      return state
    }
    writeJsonFileAtomic(this.pathFor(state.sessionId), state)
    return state
  }
}

/**
 * 读取时把字段形状补齐。
 *
 * `scope` 从「一句话」改成了「短条目列表」，磁盘上的旧记录还是字符串。渲染层按
 * 数组处理，不做归一化就会在 `.map` 上直接抛错——数据只在用户机器上，没有
 * 迁移脚本可以跑，只能在读取侧兼容。
 */
function normalize(state: AnalysisState): AnalysisState {
  const proposals = Array.isArray(state.proposals) ? state.proposals : []
  const snapshot = toBriefs((state as { expertsSnapshot?: unknown }).expertsSnapshot)
  const retired = toRetired((state as { retiredExperts?: unknown }).retiredExperts)
  return {
    ...state,
    proposals: proposals.map((proposal) => ({
      ...proposal,
      scope: toItemList((proposal as { scope?: unknown }).scope),
      // 旧记录没有轮次：当作第一轮（0），否则界面会把全部历史提案都标成「沿用」。
      round:
        typeof (proposal as { round?: unknown }).round === 'number'
          ? (proposal as { round: number }).round
          : 0,
    })),
    ...(snapshot ? { expertsSnapshot: snapshot } : {}),
    ...(retired ? { retiredExperts: retired } : {}),
  }
}

/** 快照字段的宽容读取：旧数据没有它，字段不全的记录当作没有。 */
function toBriefs(value: unknown): ExpertBrief[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .filter((item) => typeof item.id === 'string' && typeof item.name === 'string')
    .map((item) => ({
      id: item.id as string,
      name: item.name as string,
      systemPrompt: typeof item.systemPrompt === 'string' ? item.systemPrompt : '',
      capabilities: toItemList(item.capabilities),
      limitations: toItemList(item.limitations),
      allowedTools: toItemList(item.allowedTools),
      writeScope: item.writeScope === 'project' ? ('project' as const) : ('readonly' as const),
    }))
  return items.length > 0 ? items : undefined
}

function toRetired(value: unknown): RetiredExpert[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .filter((item) => typeof item.id === 'string' && typeof item.name === 'string')
    .map((item) => ({
      id: item.id as string,
      name: item.name as string,
      reason:
        item.reason === 'legacy' || item.reason === 'disabled'
          ? (item.reason as 'legacy' | 'disabled')
          : ('deleted' as const),
    }))
  return items.length > 0 ? items : undefined
}

function toItemList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string')
  }
  if (typeof value !== 'string') return []
  const text = value.trim()
  return text ? text.split(/\n+/).map((item) => item.trim()).filter(Boolean) : []
}
