/**
 * Round 24.2.3 真实子进程并发锁测试夹具（不是评测入口，不发起任何网络/模型调用）。
 *
 * 用法：
 *   <node --import ts-resolve-hook.mjs | bun> lock-worker.ts '<json payload>'
 *
 * payload.mode：
 * - resolve-paths    ：解析 stateDir / runId 的规范化路径并输出（用于跨 CWD 一致性断言）
 * - acquire-once     ：尝试获取锁，成功则短暂持有后释放；失败输出 error
 * - acquire-hold     ：获取锁并持有 holdMs 后释放
 * - crash-hold       ：获取锁后立即以 exit 7 异常退出（不释放锁）
 * - release-forged   ：以非持有者身份（伪造 token/host）尝试释放锁
 */
import { writeSync } from 'node:fs'
import {
  acquireRunLock,
  inspectRunLock,
  releaseRunLock,
  resolveEvalStateDir,
  resolveRunStatePaths,
  validateRunId,
} from './checkpoint'

interface WorkerPayload {
  mode: string
  stateDir?: string
  runId?: string
  holdMs?: number
}

function emit(event: Record<string, unknown>): void {
  writeSync(1, `${JSON.stringify({ ...event, pid: process.pid })}\n`)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function main(): Promise<void> {
  const payload = JSON.parse(process.argv[2] ?? '{}') as WorkerPayload
  try {
    if (payload.mode === 'resolve-paths') {
      const stateDir = resolveEvalStateDir(payload.stateDir)
      const paths = resolveRunStatePaths(stateDir, validateRunId(payload.runId ?? 'run-x'))
      emit({ ok: true, event: 'resolved', paths, cwd: process.cwd() })
      return
    }
    const paths = resolveRunStatePaths(
      resolveEvalStateDir(payload.stateDir),
      validateRunId(payload.runId ?? 'run-x'),
    )
    if (payload.mode === 'release-forged') {
      releaseRunLock({
        path: paths.lockPath,
        runId: paths.runId,
        token: 'forged-token',
        pid: process.pid,
        host: 'forged-host',
        stateDir: paths.stateDir,
        runDir: paths.runDir,
        reclaimGuardPath: paths.reclaimGuardPath,
        acquiredAt: new Date().toISOString(),
      })
      emit({ ok: true, event: 'release-attempted', lock: inspectRunLock(paths) })
      return
    }
    if (payload.mode === 'crash-hold') {
      const lock = await acquireRunLock(paths)
      emit({ ok: true, event: 'acquired', token: lock.token })
      process.exit(7)
    }
    const lock = await acquireRunLock(paths)
    emit({ ok: true, event: 'acquired', token: lock.token })
    const holdMs = payload.holdMs ?? 80
    await new Promise((resolveSleep) => setTimeout(resolveSleep, holdMs))
    releaseRunLock(lock)
    emit({ ok: true, event: 'released', token: lock.token })
  } catch (error) {
    emit({ ok: false, pid: process.pid, error: errorMessage(error) })
  }
}

void main()
