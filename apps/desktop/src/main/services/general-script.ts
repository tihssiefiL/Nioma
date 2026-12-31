import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { isSandboxAvailable, SANDBOX_EXEC } from './shell-sandbox'
import { isGrantLive, type WorkspaceGrant } from './workspace'

type Language = 'python' | 'node'

// Fixed interpreter locations only. Never resolve executables from the session cwd.
function interpreter(language: Language) {
  const candidates = language === 'python'
    ? ['/opt/miniconda3/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3',
       '/Library/Developer/CommandLineTools/usr/bin/python3']
    : ['/opt/homebrew/bin/node', join(homedir(), 'Library/Application Support/fnm/aliases/default/bin/node'), '/usr/local/bin/node']
  const path = candidates.find(p => existsSync(p))
  if (!path) throw new Error('未找到本机解释器：' + language)
  return realpathSync(path)
}

export async function runGeneralScript(grants: WorkspaceGrant[], language: Language, code: string, signal?: AbortSignal) {
  if (!isSandboxAvailable()) throw new Error('系统沙箱不可用')
  if (language !== 'node' && language !== 'python') throw new Error('不支持该语言')
  if (Buffer.byteLength(code) > 64000) throw new Error('脚本超过 64 KB')
  const output = grants.find(g => g.source === 'session-attachment' && g.mode === 'write' && !g.files && isGrantLive(g))
  if (!output) throw new Error('缺少会话生成目录授权')
  const cwd = realpathSync(output.root)
  if (cwd !== output.root) throw new Error('会话生成目录路径已变更')
  const exe = interpreter(language)
  const prefix = dirname(dirname(exe))
  const reads = ['/System/Library', '/usr/lib', '/Library/Apple/usr/libexec/oah']
  if (language === 'python') reads.push(join(prefix, 'lib'), join(prefix, 'Frameworks'))
  if (exe.startsWith('/opt/homebrew/')) reads.push('/opt/homebrew/Cellar')
  const quote = (p: string) => JSON.stringify(p)
  // Default deny covers networking, process-fork, IPC and unrelated files.
  const profile = `(version 1)
(deny default)
(allow sysctl-read file-map-executable)
(import "dyld-support.sb")
(allow process-exec (literal ${quote(exe)}))
(allow file-read* (literal ${quote(exe)}) (literal "/dev/null") (literal "/dev/urandom")
  ${reads.map(p => '(subpath ' + quote(p) + ')').join(' ')})
(allow file-read* file-write* (subpath ${quote(cwd)}))
(deny file-write-create (vnode-type SYMLINK))`
  const args = language === 'python' ? ['-I', '-B', '-'] : ['--max-old-space-size=256', '-']
  const child = promisify(execFile)(SANDBOX_EXEC, ['-p', profile, exe, ...args], {
    cwd, env: { HOME: cwd, TMPDIR: cwd, LANG: 'en_US.UTF-8' },
    signal, timeout: 30000, killSignal: 'SIGKILL', maxBuffer: 65536,
  })
  // Keep script data out of process listings. Early interpreter exits can close stdin.
  child.child.stdin?.on('error', () => child.child.kill('SIGKILL')).end(code)
  try {
    const { stdout, stderr } = await child
    return stdout + stderr || '脚本执行成功'
  } catch (error) {
    const e = error as Error & { stderr?: string; killed?: boolean; code?: string | number; signal?: string }
    throw new Error('脚本执行失败：' + (e.stderr || (e.killed ? '超时或已停止' : e.code ?? e.signal ?? e.name)))
  }
}

export function generalScriptTools(
  pi: typeof import('@earendil-works/pi-coding-agent'),
  Type: typeof import('typebox'),
  grants: WorkspaceGrant[],
): ToolDefinition[] {
  if (!isSandboxAvailable() || !grants.some(g => g.source === 'session-attachment' && g.mode === 'write')) return []
  return [pi.defineTool({
    name: 'run_script',
    label: '运行沙箱脚本',
    description: '在本会话 generated 目录执行 Python 或 Node.js 源码，使用相对路径读写生成文件。不能联网、启动子进程或访问其他用户目录。30 秒，输出限 64 KiB。生成 Excel 优先使用 openpyxl，保存后重新打开验证。',
    parameters: Type.Object({
      language: Type.Union([Type.Literal('python'), Type.Literal('node')]),
      code: Type.String(),
    }),
    async execute(_id, { language, code }, signal) {
      const text = await runGeneralScript(grants, language, code, signal)
      return { content: [{ type: 'text' as const, text }], details: { language } }
    },
  })]
}
