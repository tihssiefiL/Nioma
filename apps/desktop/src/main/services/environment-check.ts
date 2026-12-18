import { execFile } from 'node:child_process'
import { constants } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'
import type { EnvironmentReport } from '@nioma/protocol'
import { buildTerminalEnv } from './terminal-environment'

const run = promisify(execFile)
const commands = ['node', 'npm', 'bun', 'java', 'javac', 'go', 'mvn', 'git', 'python3', 'python', 'pip3', 'rustc', 'cargo', 'docker']
const variables = ['PATH', 'HOME', 'USERPROFILE', 'SHELL', 'NVM_DIR', 'JAVA_HOME', 'MAVEN_HOME', 'M2_HOME', 'GOROOT', 'GOPATH', 'GOBIN', 'VIRTUAL_ENV', 'CARGO_HOME']

async function locate(command: string, directories: string[]): Promise<string | null> {
  const suffixes = process.platform === 'win32' ? ['.exe', '.bat', '.cmd'] : ['']
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const path = join(directory, command + suffix)
      try {
        await access(path, constants.X_OK)
        if ((await stat(path)).isFile()) return path
      } catch {
        // 跳过不存在或不可执行的候选项。
      }
    }
  }
  return null
}

async function versionOf(command: string, path: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const flag = command === 'go' ? 'version' : ['java', 'javac', 'mvn'].includes(command) ? '-version' : '--version'
  const options = { env, cwd: homedir(), timeout: 4000, killSignal: 'SIGKILL' as const, windowsHide: true, maxBuffer: 65536 }
  try {
    // macOS 的 Java 占位程序在没有 JDK 时可能弹出安装提示。
    if (process.platform === 'darwin' && ['/usr/bin/java', '/usr/bin/javac'].includes(path)) {
      await run('/usr/libexec/java_home', ['-F'], options)
    }
    const batch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(path)
    if (batch && /["%\r\n]/.test(path)) return null
    const { stdout, stderr } = batch
      ? await run('cmd.exe', ['/d', '/s', '/c', `""${path}" ${flag}"`], { ...options, windowsVerbatimArguments: true })
      : await run(path, [flag], options)
    const lines = [stdout, stderr].join('\n').replace(/\x1b\[[\d;]*m/g, '').split(/\r?\n/)
    return lines.find(line => /\d+\.\d+/.test(line) && !/^Picked up /.test(line))?.trim().slice(0, 160) ?? null
  } catch {
    return null
  }
}

export async function checkEnvironment(source = process.env): Promise<EnvironmentReport> {
  const env = buildTerminalEnv(source)
  const path = env.PATH ?? env.Path ?? ''
  // 忽略相对目录，避免从项目工作目录加载同名程序。
  const directories = path.split(delimiter).filter(isAbsolute)
  const tools = await Promise.all(commands.map(async command => {
    const path = await locate(command, directories)
    return { command, path, version: path ? await versionOf(command, path, env) : null }
  }))
  return {
    tools,
    variables: variables.map(name => ({
      name,
      value: name === 'PATH' ? path.split(delimiter).join('\n') || null : source[name] ?? null,
    })),
  }
}
