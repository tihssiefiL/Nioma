/**
 * Round 24.3 断点续跑与取消状态（只保存进度元数据，不保存提示词/响应正文/密钥）。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export interface CheckpointTaskState {
  taskKey: string
  scenarioId: string
  mode: string
  repeatIndex: number
  status: 'completed' | 'failed' | 'cancelled' | 'budget_stopped'
  requests: number
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  goalAchieved: boolean | null
  failureReason: string | null
  updatedAt: string
}

export interface CheckpointState {
  version: 1
  runId: string
  configFingerprint: string
  updatedAt: string
  tasks: Record<string, CheckpointTaskState>
}

export function taskKey(scenarioId: string, mode: string, repeatIndex: number): string {
  return `${scenarioId}:${mode}:${repeatIndex}`
}

export function loadCheckpoint(path: string, runId: string, configFingerprint: string): CheckpointState {
  if (!existsSync(path)) {
    return { version: 1, runId, configFingerprint, updatedAt: new Date().toISOString(), tasks: {} }
  }
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as CheckpointState
  if (parsed.version !== 1 || typeof parsed.tasks !== 'object') {
    throw new Error('checkpoint 格式无效')
  }
  if (parsed.runId !== runId || parsed.configFingerprint !== configFingerprint) {
    throw new Error('checkpoint 与当前 runId/配置不一致，拒绝混用进度')
  }
  return parsed
}

export function saveCheckpointAtomic(path: string, state: CheckpointState): void {
  mkdirSync(dirname(path), { recursive: true })
  const tempPath = `${path}.tmp-${process.pid}`
  state.updatedAt = new Date().toISOString()
  writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  renameSync(tempPath, path)
}

export function isTaskCompleted(state: CheckpointState, key: string): boolean {
  return state.tasks[key]?.status === 'completed'
}

export function recordTaskState(state: CheckpointState, entry: CheckpointTaskState): void {
  state.tasks[entry.taskKey] = entry
}
