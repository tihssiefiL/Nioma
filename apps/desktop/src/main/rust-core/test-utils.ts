/** Rust Core 测试共用工具：定位/构建 nioma-core 可执行文件与等待条件。 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'

export function rustWorkspaceDir(): string {
  return resolve(process.cwd(), 'apps', 'nioma-core')
}

export function candidateCoreBinaries(): string[] {
  const exe = process.platform === 'win32' ? 'nioma-core.exe' : 'nioma-core'
  const base = rustWorkspaceDir()
  return [
    ...(process.env.NIOMA_CORE_BIN ? [process.env.NIOMA_CORE_BIN] : []),
    join(base, 'target', 'debug', exe),
    join(base, 'target', 'release', exe),
  ]
}

export function findCoreBinary(): string | null {
  for (const candidate of candidateCoreBinaries()) {
    if (candidate && existsSync(candidate)) return candidate
  }
  return null
}

/** 定位 nioma-core；缺失时尝试 cargo build（cargo 不可用则抛出可执行的错误信息）。 */
export function ensureCoreBinary(): string {
  const existing = findCoreBinary()
  if (existing) return existing
  const result = spawnSync('cargo', ['build', '--bin', 'nioma-core'], {
    cwd: rustWorkspaceDir(),
    stdio: 'pipe',
    encoding: 'utf8',
    timeout: 300_000,
  })
  const after = findCoreBinary()
  if (result.status === 0 && after) return after
  throw new Error(
    `缺少 nioma-core 可执行文件，且无法自动构建：${result.error?.message ?? result.stderr ?? 'cargo build 失败'}。请先执行 bun run rust:build。`,
  )
}

export async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, label = '条件'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 25))
  }
  throw new Error(`等待超时：${label}`)
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
