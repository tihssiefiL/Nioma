import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { realpathSync } from 'node:fs'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { sep, win32 } from 'node:path'
import type { ProfileId } from '@nioma/protocol'
import { resolveShellProfile } from './terminal-profiles'
import { terminalIssue } from './terminal-log'

export interface WindowsShell {
  kind: 'bash' | 'powershell' | 'unavailable'
  file: string
  label: string
}

export const psArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command']

function probe(file: string, bash: boolean): boolean {
  const args = bash ? ['--noprofile', '--norc', '-c', 'printf NIOMA_OK'] : [...psArgs, '[Console]::Write("NIOMA_OK")']
  const result = spawnSync(file, args, { timeout: 3000, windowsHide: true, encoding: 'utf8' })
  return result.status === 0 && result.stdout === 'NIOMA_OK'
}

export function windowsAgentShell(
  preference: ProfileId | undefined,
  findBash: () => string,
  usable = probe,
  resolve = resolveShellProfile,
): WindowsShell {
  const explicit = preference === 'pwsh' || preference === 'powershell'
  if (!explicit) {
    let file = ''
    try { file = findBash() } catch { /* Git Bash 未安装 */ }
    // 不启动 WSL 来做探测，避免唤起安装向导或进入另一套文件系统。
    if (file && /\\(?:System32|Sysnative|SysWOW64|WindowsApps)\\bash\.exe$/i.test(win32.normalize(file))) {
      terminalIssue({ source: 'resolver', code: 'WSL_LAUNCHER_SKIPPED' })
    } else if (file && usable(file, true)) {
      return { kind: 'bash', file, label: 'Windows Bash' }
    } else if (file) {
      terminalIssue({ source: 'resolver', code: 'BASH_PROBE_FAILED' })
    }
  }
  const ids: ProfileId[] = explicit ? [preference] : ['pwsh', 'powershell']
  for (const id of ids) {
    const result = resolve(id)
    if (result.ok && usable(result.profile.file, false)) {
      return { kind: 'powershell', file: result.profile.file, label: result.profile.label }
    }
    if (result.ok) terminalIssue({ source: 'resolver', shell: id, code: 'POWERSHELL_PROBE_FAILED' })
  }
  terminalIssue({ source: 'resolver', code: 'SHELL_UNAVAILABLE' })
  return { kind: 'unavailable', file: '', label: '请在设置 → 外观重新选择 PowerShell，或切换到自动并安装 Git for Windows。' }
}

// utilityProcess 内短暂复用探测结果，避免每轮都同步启动一次 PowerShell。
let cached: { preference?: ProfileId; shell: WindowsShell; expires: number } | undefined
export function currentWindowsShell(preference: ProfileId | undefined, findBash: () => string): WindowsShell {
  if (cached && cached.preference === preference && cached.expires > Date.now()) return cached.shell
  const shell = windowsAgentShell(preference, findBash)
  cached = shell.kind === 'unavailable' ? undefined : { preference, shell, expires: Date.now() + 60_000 }
  return shell
}

// stdin 只传 ASCII 帧，兼容 Windows PowerShell 5.1 的本地代码页和多行脚本。
// 点调用保留变量与工作目录。输出先经过 Out-Default，确保表格在结束标记前刷新。
export function psScript(persistent: boolean): string {
  return [
    '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)',
    '$ProgressPreference = "SilentlyContinue"',
    // 与 Bash DEBUG trap 一样，在下一条命令运行前核对当前目录。
    '$niomaRoots = $env:NIOMA_PS_ROOTS.Split([char]10)',
    'Remove-Item Env:NIOMA_PS_ROOTS',
    'Set-PSBreakpoint -Command * -ErrorAction Stop -Action {',
    '  $niomaPath = $PWD.Path.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar',
    '  foreach ($niomaRoot in $niomaRoots) {',
    '    if ($niomaPath.StartsWith($niomaRoot, [StringComparison]::OrdinalIgnoreCase)) { return }',
    '  }',
    '  [Console]::WriteLine("NIOMA_PATH_GUARD: cwd outside workspace")',
    '  [Environment]::Exit(126)',
    '} | Out-Null',
    'while ($null -ne ($niomaFrame = [Console]::ReadLine())) {',
    '  $niomaToken, $niomaData = $niomaFrame.Split("|", 2)',
    '  $niomaCode = 1',
    '  $niomaOK = $false',
    '  $global:LASTEXITCODE = 0',
    '  try {',
    '    $niomaText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($niomaData))',
    '    $niomaBlock = [ScriptBlock]::Create($niomaText + [Environment]::NewLine + \'$niomaOK = $?\')',
    '    . $niomaBlock *>&1 | Out-Default',
    '    if ($niomaOK) { $niomaCode = 0 } elseif ($LASTEXITCODE) { $niomaCode = $LASTEXITCODE }',
    '  } catch { $_ | Out-String | Write-Output }',
    persistent ? '  [Console]::WriteLine([Environment]::NewLine + $niomaToken + $niomaCode + "|" + $PWD.Path)' : '  exit $niomaCode',
    '}',
  ].join('\n')
}

export function psFrame(token: string, command: string): string {
  return token + '|' + Buffer.from(command).toString('base64') + '\n'
}

export function stopShell(child: ChildProcess): void {
  if (process.platform === 'win32' && child.pid && child.exitCode === null) {
    const taskkill = win32.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe')
    const result = spawnSync(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 3000 })
    if (result.status === 0) return
  }
  child.kill()
}

export function psRoots(roots: string[]): string {
  return roots.map(root => {
    // Windows 的 TEMP 常是 8.3 短路径（如 RUNNER~1），而 PowerShell 的 $PWD 是
    // 系统解析后的长路径，前缀比对会失败触发路径守卫误杀。native 版走
    // GetFinalPathNameByHandle，能展开短名；不存在的根保持原样。
    try { root = realpathSync.native(root) } catch { /* 不存在的根保持原样 */ }
    return root.replace(/[\\/]+$/, '') + sep
  }).join('\n')
}

export function powerShellOperations(file: string, roots: string[]): BashOperations {
  return {
    exec: (command, cwd, { onData, signal, timeout, env }) => new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('aborted'))
      const child = spawn(file, [...psArgs, psScript(false)], {
        cwd, env: { ...(env ?? process.env), NIOMA_PS_ROOTS: psRoots(roots) }, windowsHide: true,
      })
      let failure: Error | undefined
      const stop = (error: Error): void => {
        if (failure) return
        failure = error
        stopShell(child)
      }
      const abort = (): void => stop(new Error('aborted'))
      signal?.addEventListener('abort', abort, { once: true })
      const timer = timeout ? setTimeout(() => stop(new Error('timeout:' + timeout)), timeout * 1000) : undefined
      child.stdout.on('data', onData)
      child.stderr.on('data', onData)
      child.on('error', error => { failure ??= error })
      child.stdin.on('error', stop)
      child.once('close', exitCode => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
        if (failure) reject(failure)
        else resolve({ exitCode })
      })
      child.stdin.end(psFrame('once', command))
    }),
  }
}
