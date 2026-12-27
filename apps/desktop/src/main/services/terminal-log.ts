import { appendFileSync, mkdirSync } from 'node:fs'
import { open, readdir } from 'node:fs/promises'
import { ERROR_CODES, type TerminalLogEntry, type TerminalLogSnapshot } from '@nioma/protocol'
import { join } from 'node:path'
import { getConfigDir } from '../config-paths'
import type { ProtectedFileStorage } from '../storage/protected-file-storage'
import { auditDateStamp, auditFilePath } from './audit-log'

interface TerminalIssue {
  source: 'terminal' | 'bash' | 'shell_run' | 'resolver'
  shell?: string
  sessionId?: string
  runId?: string
  terminalId?: string
  code: string
  exitCode?: number | null
}

// 仅从输出中提取已知错误类型，避免记录任意命令、环境变量和凭据。
export function failureCode(output: string): string {
  if (/WSL_E_DEFAULT_DISTRO_NOT_FOUND|没有已安装的发行版/i.test(output)) return 'WSL_NO_DISTRO'
  if (/JAVA_HOME.*(?:not|invalid|incorrect)/i.test(output)) return 'JAVA_HOME_INVALID'
  if (/CommandNotFoundException|not recognized|command not found|无法将.+识别|不是内部或外部命令/i.test(output)) {
    return /\bmvn(?:\.cmd)?\b/i.test(output) ? 'MAVEN_NOT_FOUND' : 'COMMAND_NOT_FOUND'
  }
  if (/BUILD FAILURE/.test(output)) return 'BUILD_FAILURE'
  return 'NONZERO_EXIT'
}

export function terminalLogDir(): string {
  return join(getConfigDir(), 'logs', 'terminal')
}

let terminalStorage: ProtectedFileStorage | null = null
let terminalSink: ((issue: TerminalIssue) => void) | null = null

/** 加密实验模式：终端诊断日志写密文（logs/terminal/* 不再落明文）。 */
export function configureTerminalLogStorage(storage: ProtectedFileStorage | null): void {
  terminalStorage = storage
}

/** runtime 反向 RPC 上报通道（仅 utilityProcess 侧配置）。 */
export function configureTerminalLogSink(sink: ((issue: TerminalIssue) => void) | null): void {
  terminalSink = sink
}

export function terminalIssue(issue: TerminalIssue, dir = terminalLogDir()): void {
  if (terminalSink) {
    try {
      terminalSink(issue)
    } catch {
      /* ignore */
    }
    return
  }
  const ts = Date.now()
  const line = JSON.stringify({ ts, platform: process.platform, ...issue }) + '\n'
  if (terminalStorage) {
    try {
      terminalStorage.appendText(`${auditDateStamp(ts)}.jsonl`, line)
    } catch {
      // 加密不可用时拒绝写明文。
    }
    return
  }
  try {
    mkdirSync(dir, { recursive: true })
    appendFileSync(auditFilePath(ts, dir), line, { mode: 0o600 })
  } catch {
    // 日志写入失败不能影响命令或覆盖原始异常。
  }
}

const descriptions: Record<string, string> = {
  ...ERROR_CODES,
  WSL_NO_DISTRO: 'WSL 未安装发行版',
  WSL_LAUNCHER_SKIPPED: '已跳过 WSL 启动器',
  BASH_PROBE_FAILED: 'Bash 启动检查失败',
  POWERSHELL_PROBE_FAILED: 'PowerShell 启动检查失败',
  MAVEN_NOT_FOUND: '未找到 Maven',
  JAVA_HOME_INVALID: 'JAVA_HOME 配置异常',
  COMMAND_NOT_FOUND: '未找到命令',
  BUILD_FAILURE: '构建失败',
  NONZERO_EXIT: '命令返回非零退出码',
  SHELL_EXITED: 'Shell 异常退出',
  SHELL_EXEC_FAILED: 'Shell 执行失败',
  TIMEOUT: '命令超时',
}
const shells = new Set(['bash', 'zsh', 'pwsh', 'powershell', 'cmd', 'login', 'Windows Bash', 'PowerShell 7', 'Windows PowerShell'])
const sources = new Set(['terminal', 'bash', 'shell_run', 'resolver'])

// 磁盘内容不可信。只返回已知字段和枚举值，关联 ID 只在本次快照内编号。
function parseEntry(line: string, refs: Map<string, string>): TerminalLogEntry | undefined {
  let row: TerminalIssue & { ts: number }
  try { row = JSON.parse(line) } catch { return }
  if (!row || !Number.isSafeInteger(row.ts) || row.ts <= 0 || row.ts > 8.64e15 ||
      !sources.has(row.source) || typeof row.code !== 'string' || !Object.hasOwn(descriptions, row.code)) return
  const id = row.sessionId || row.terminalId
  let reference: string | undefined
  if (typeof id === 'string' && id) {
    reference = refs.get(id) ?? (row.sessionId ? '会话 ' : '终端 ') + (refs.size + 1)
    refs.set(id, reference)
  }
  return {
    ts: row.ts, source: row.source, code: row.code, description: descriptions[row.code]!,
    ...(row.shell && shells.has(row.shell) ? { shell: row.shell } : {}),
    ...(Number.isSafeInteger(row.exitCode) ? { exitCode: row.exitCode } : {}),
    ...(reference ? { reference } : {}),
  }
}

export async function readTerminalLogs(dir = terminalLogDir()): Promise<TerminalLogSnapshot> {
  const snapshot: TerminalLogSnapshot = { entries: [], truncated: false, skipped: 0 }
  const refs = new Map<string, string>()
  if (terminalStorage) {
    const files = terminalStorage
      .list('')
      .filter((name) => /^\d{4}-\d\d-\d\d\.jsonl$/.test(name))
      .sort()
      .reverse()
    let budget = 4 * 1024 * 1024
    for (const name of files) {
      if (snapshot.entries.length >= 500 || budget <= 0) {
        snapshot.truncated = true
        break
      }
      const text = terminalStorage.readTextOrNull(name)
      if (text === null) continue
      const buffer = Buffer.from(text, 'utf8')
      const length = Math.min(buffer.length, budget)
      budget -= length
      const lines = buffer.subarray(buffer.length - length).toString('utf8').split('\n')
      if (buffer.length > length) {
        lines.shift()
        snapshot.truncated = true
      }
      for (const line of lines.reverse()) {
        if (!line.trim()) continue
        if (snapshot.entries.length === 500) {
          snapshot.truncated = true
          break
        }
        const entry = parseEntry(line, refs)
        if (entry) snapshot.entries.push(entry)
        else snapshot.skipped++
      }
    }
    return snapshot
  }
  const files = (await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })).filter(f => f.isFile() && /^\d{4}-\d\d-\d\d\.jsonl$/.test(f.name)).map(f => f.name).sort().reverse()
  // 只读取最新文件的尾部，避免历史日志拖慢主进程。
  let budget = 4 * 1024 * 1024
  for (const name of files) {
    if (snapshot.entries.length >= 500 || budget <= 0) { snapshot.truncated = true; break }
    const file = await open(join(dir, name), 'r')
    try {
      const { size } = await file.stat()
      const length = Math.min(size, budget)
      const buffer = Buffer.alloc(length)
      const { bytesRead } = await file.read(buffer, 0, length, size - length)
      budget -= length
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n')
      if (size > length) { lines.shift(); snapshot.truncated = true }
      for (const line of lines.reverse()) {
        if (!line.trim()) continue
        if (snapshot.entries.length === 500) { snapshot.truncated = true; break }
        const entry = parseEntry(line, refs)
        if (entry) snapshot.entries.push(entry)
        else snapshot.skipped++
      }
    } finally { await file.close() }
  }
  return snapshot
}
