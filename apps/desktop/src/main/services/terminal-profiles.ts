/**
 * 项目内置终端的 Shell 探测与固定启动参数。
 *
 * V1 只支持 macOS 与 Windows：
 * - macOS：默认使用系统账户的登录 Shell（`os.userInfo().shell`）；固定候选为
 *   系统 zsh、bash。未识别的自定义 Shell 不静默替代，提示用户改选。
 * - Windows：默认按 PowerShell 7 → Windows PowerShell → cmd 回退；三个候选
 *   各自独立验证，显式选择缺失的项时直接报错，不回退。
 *
 * 探测只看系统账户信息与受信安装位置，不从项目当前目录搜索同名程序，
 * 也不执行任何用户配置脚本。可执行与环境由注入的 environment 提供，便于单测。
 */
import { accessSync, constants as fsConstants, statSync } from 'node:fs'
import { userInfo } from 'node:os'
import { win32 } from 'node:path'
import type { ProfileId, TerminalProfile, TerminalProfilesResult } from '@nioma/protocol'

export interface TerminalProfileEnvironment {
  platform: NodeJS.Platform
  /** 系统账户登记的登录 Shell（macOS 取 os.userInfo().shell）。 */
  accountShell: string | null
  /** 可执行文件是否存在且可执行。 */
  isExecutable: (file: string) => boolean
  systemRoot: string
  programFiles: string
}

export function defaultProfileEnvironment(): TerminalProfileEnvironment {
  return {
    platform: process.platform,
    accountShell: accountShellFromSystem(),
    isExecutable: isExecutableFile,
    systemRoot: process.env.SystemRoot ?? 'C:\\Windows',
    programFiles: process.env.ProgramFiles ?? 'C:\\Program Files',
  }
}

function accountShellFromSystem(): string | null {
  try {
    const shell = userInfo().shell
    if (shell && shell.trim()) return shell.trim()
  } catch {
    // userInfo 在部分受限环境会抛错；退回到环境变量。
  }
  return process.env.SHELL?.trim() || null
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false
    if (process.platform === 'win32') return true
    accessSync(file, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

/** 各 Shell 的固定启动参数；未知 Shell 返回 null（调用方据此判定不可用）。 */
function shellArgs(file: string): string[] | null {
  // 不依赖宿主机路径风格：Windows 候选在 macOS 上也可能被列出/测试。
  const name = (file.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '')
  if (name === 'cmd') return ['/D']
  if (name === 'pwsh' || name === 'powershell') return ['-NoLogo']
  if (name === 'zsh' || name === 'bash' || name === 'fish' || name === 'sh') return ['-l']
  return null
}

export interface ResolvedShellProfile {
  id: ProfileId
  label: string
  file: string
  args: string[]
}

interface ProfileCandidate extends ResolvedShellProfile {
  available: boolean
  reason?: string
}

function describeShell(
  id: ProfileId,
  label: string,
  file: string | null,
  env: TerminalProfileEnvironment,
  missingReason: string,
): ProfileCandidate {
  if (!file) {
    return { id, label, file: '', args: [], available: false, reason: missingReason }
  }
  if (!env.isExecutable(file)) {
    return { id, label, file, args: [], available: false, reason: '未安装或不可执行' }
  }
  const args = shellArgs(file)
  if (!args) {
    return {
      id,
      label,
      file,
      args: [],
      available: false,
      reason: '未识别的 Shell，请选择其他已安装的 Shell',
    }
  }
  return { id, label, file, args, available: true }
}

function macCandidates(env: TerminalProfileEnvironment): ProfileCandidate[] {
  const login = describeShell(
    'login',
    '默认（登录 Shell）',
    env.accountShell,
    env,
    '未找到系统账户的登录 Shell',
  )
  return [
    login,
    describeShell('zsh', 'zsh', '/bin/zsh', env, '未找到系统 zsh'),
    describeShell('bash', 'bash', '/bin/bash', env, '未找到系统 bash'),
  ]
}

function windowsCandidates(env: TerminalProfileEnvironment): ProfileCandidate[] {
  const pwshFile = win32.join(env.programFiles, 'PowerShell', '7', 'pwsh.exe')
  const powershellFile = win32.join(
    env.systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const cmdFile = win32.join(env.systemRoot, 'System32', 'cmd.exe')

  const pwsh = describeShell('pwsh', 'PowerShell 7', pwshFile, env, '未找到 PowerShell 7')
  const powershell = describeShell(
    'powershell',
    'Windows PowerShell',
    powershellFile,
    env,
    '未找到 Windows PowerShell',
  )
  const cmd = describeShell('cmd', '命令提示符', cmdFile, env, '未找到 cmd')

  // 「自动」只在这里按顺序回退；显式指定项缺失时由 resolveShellProfile 报错。
  const auto = [pwsh, powershell, cmd].find((candidate) => candidate.available)
  const login: ProfileCandidate = auto
    ? {
        id: 'login',
        label: '自动（PowerShell 7 → Windows PowerShell → cmd）',
        file: auto.file,
        args: auto.args,
        available: true,
      }
    : {
        id: 'login',
        label: '自动（PowerShell 7 → Windows PowerShell → cmd）',
        file: '',
        args: [],
        available: false,
        reason: '没有可用的 Shell',
      }

  return [login, pwsh, powershell, cmd]
}

function collectProfiles(env: TerminalProfileEnvironment): ProfileCandidate[] {
  if (env.platform === 'darwin') return macCandidates(env)
  if (env.platform === 'win32') return windowsCandidates(env)
  return []
}

export function listShellProfiles(env: TerminalProfileEnvironment = defaultProfileEnvironment()): TerminalProfilesResult {
  const candidates = collectProfiles(env)
  const profiles: TerminalProfile[] = candidates.map((candidate) => ({
    id: candidate.id,
    label: candidate.label,
    available: candidate.available,
    ...(candidate.reason ? { reason: candidate.reason } : {}),
  }))

  // 默认项：平台自动探测结果；默认不可用时回退到第一个可用的固定候选。
  const preferred = candidates.find((candidate) => candidate.id === 'login' && candidate.available)
  const fallback = candidates.find((candidate) => candidate.available)
  return {
    profiles,
    defaultProfileId: preferred?.id ?? fallback?.id ?? null,
  }
}

export type ResolveShellProfileResult =
  | { ok: true; profile: ResolvedShellProfile }
  | { ok: false; code: 'TERMINAL_PROFILE_MISSING' | 'TERMINAL_UNAVAILABLE'; message: string }

export function resolveShellProfile(
  profileId: ProfileId,
  env: TerminalProfileEnvironment = defaultProfileEnvironment(),
): ResolveShellProfileResult {
  const candidates = collectProfiles(env)
  if (candidates.length === 0) {
    return { ok: false, code: 'TERMINAL_UNAVAILABLE', message: `当前平台（${env.platform}）暂不支持内置终端` }
  }
  const candidate = candidates.find((item) => item.id === profileId)
  if (!candidate) {
    return { ok: false, code: 'TERMINAL_PROFILE_MISSING', message: `未提供 Shell：${profileId}` }
  }
  if (!candidate.available) {
    return {
      ok: false,
      code: 'TERMINAL_PROFILE_MISSING',
      message: `${candidate.label}：${candidate.reason ?? '不可用'}`,
    }
  }
  return {
    ok: true,
    profile: { id: candidate.id, label: candidate.label, file: candidate.file, args: candidate.args },
  }
}
