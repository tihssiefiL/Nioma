/**
 * Round 24.3.7：真实 Electron 页面能力检查的运行器。
 *
 * 把 `page-electron-main.ts` 用 bun build 打成 CJS，再用 Electron 启动（隔离 userData），
 * 解析 stdout 里的 `PAGE_CHECK_RESULT <json>` 返回结构化结果。
 * 该检查不调用任何模型、不连外网，只访问本机回环地址上的受控 HTML 页面。
 */
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export interface PageCheckEntry {
  name: string
  ok: boolean
  detail: string
}

export interface PageCheckRunResult {
  available: boolean
  reason?: string
  checks: PageCheckEntry[]
  savedShots: number
  electron?: string
}

const HERE = dirname(fileURLToPath(import.meta.url))
const HARNESS = join(HERE, 'page-electron-main.ts')

function electronBinary(): string | null {
  try {
    const require = createRequire(import.meta.url)
    const resolved = require('electron') as unknown
    if (typeof resolved === 'string' && existsSync(resolved)) return resolved
  } catch {
    // fall through
  }
  const local = resolve('node_modules/.bin/electron')
  return existsSync(local) ? local : null
}

function bunBinary(): string | null {
  if (process.versions && (process.versions as { bun?: string }).bun) return process.execPath
  const candidates = [
    process.env.NIOMA_BUN_BIN,
    '/opt/homebrew/bin/bun',
    '/usr/local/bin/bun',
    join(process.env.HOME ?? '', '.bun/bin/bun'),
  ].filter((item): item is string => typeof item === 'string' && item.length > 0)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  try {
    const found = execFileSync('sh', ['-c', 'command -v bun'], { encoding: 'utf8' }).trim()
    return found && existsSync(found) ? found : null
  } catch {
    return null
  }
}

export function pageCheckAvailable(): { available: boolean; reason?: string } {
  const electron = electronBinary()
  if (!electron) return { available: false, reason: 'electron binary not found' }
  const bun = bunBinary()
  if (!bun) return { available: false, reason: 'bun not found (needed to bundle the electron harness)' }
  return { available: true }
}

export function runRealPageCheck(timeoutMs = 120_000): PageCheckRunResult {
  const electron = electronBinary()
  if (!electron) return { available: false, reason: 'electron binary not found', checks: [], savedShots: 0 }
  const bun = bunBinary()
  if (!bun) {
    return { available: false, reason: 'bun not found (needed to bundle the electron harness)', checks: [], savedShots: 0 }
  }
  const workDir = mkdtempSync(join(tmpdir(), 'nioma-page-check-bundle-'))
  const bundled = join(workDir, 'page-electron-main.cjs')
  try {
    execFileSync(
      bun,
      [ 'build', HARNESS, '--target=node', '--format=cjs', '--external', 'electron', '--outfile', bundled ],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 },
    )
    const stdout = execFileSync(
      electron,
      ['--no-sandbox', '--disable-gpu', bundled],
      {
        encoding: 'utf8',
        timeout: timeoutMs,
        env: { ...process.env, ELECTRON_ENABLE_LOGGING: '0', ELECTRON_DISABLE_SECURITY_WARNINGS: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    )
    const line = stdout
      .split('\n')
      .map((item) => item.trim())
      .find((item) => item.startsWith('PAGE_CHECK_RESULT '))
    if (!line) {
      return {
        available: true,
        checks: [{ name: 'harness_output_missing', ok: false, detail: stdout.slice(0, 200) }],
        savedShots: 0,
      }
    }
    const payload = JSON.parse(line.slice('PAGE_CHECK_RESULT '.length)) as {
      checks: PageCheckEntry[]
      savedShots: number
      electron?: string
    }
    return {
      available: true,
      checks: payload.checks,
      savedShots: payload.savedShots,
      ...(payload.electron ? { electron: payload.electron } : {}),
    }
  } catch (error) {
    const detail =
      error instanceof Error
        ? `${error.message}${'stderr' in error ? `\n${String((error as { stderr?: unknown }).stderr ?? '').slice(0, 800)}` : ''}`
        : String(error)
    return {
      available: true,
      checks: [{ name: 'harness_execution_failed', ok: false, detail: detail.slice(0, 1200) }],
      savedShots: 0,
    }
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures
    }
  }
}
