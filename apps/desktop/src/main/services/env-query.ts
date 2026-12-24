import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { arch, release, tmpdir } from 'node:os'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/**
 * 结构化环境查询：固定探测项与固定参数，只读。
 *
 * 通用助手的典型第一问是「我这台机器上 Node 是什么版本」。给它一个受控探针，
 * 比给它 bash 安全得多：探测项、可执行文件路径与参数全部写死在主进程，
 * 模型只能选择「查哪些项」，不能传任何命令、参数或路径。
 *
 * 只认可信的绝对安装位置（不按 PATH 搜），避免在任意 cwd 下执行仓库里同名
 * 程序；探测失败如实返回状态，不声称「列出了所有安装」。
 */

export type EnvProbeStatus = 'found' | 'not_found' | 'timeout' | 'error'

export interface EnvProbeItem {
  /** 稳定的探测项 id，模型按它点名。 */
  id: EnvProbeId
  label: string
  status: EnvProbeStatus
  /** 可信可执行文件的绝对路径（找到时）。 */
  path?: string
  /** 版本字符串（探测成功时）。 */
  version?: string
  /** 说明：为什么没找到 / 超时 / 局限。 */
  note?: string
}

export const ENV_PROBE_IDS = ['os', 'arch', 'node', 'python', 'java', 'git', 'homebrew'] as const
export type EnvProbeId = (typeof ENV_PROBE_IDS)[number]

/** 每项的可执行文件候选：绝对路径、按可信度排列。只查存在的那一个。 */
const PROBES: Record<
  Exclude<EnvProbeId, 'os' | 'arch'>,
  { label: string; candidates: readonly string[]; versionArgs: readonly string[]; parse?: (raw: string) => string }
> = {
  node: {
    label: 'Node.js',
    candidates: ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'],
    versionArgs: ['--version'],
  },
  python: {
    label: 'Python',
    candidates: ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'],
    versionArgs: ['--version'],
    // python3 --version 输出到 stdout，个别版本输出到 stderr，统一取首行。
    parse: (raw) => raw.trim().split('\n')[0] ?? raw.trim(),
  },
  java: {
    label: 'Java',
    candidates: [
      '/usr/bin/java',
      '/opt/homebrew/bin/java',
      '/usr/local/bin/java',
      '/Library/Java/JavaVirtualMachines/current/bin/java',
    ],
    versionArgs: ['-version'],
    parse: (raw) => {
      const line = raw.split('\n').find((item) => item.includes('version')) ?? raw
      return line.trim()
    },
  },
  git: {
    label: 'Git',
    candidates: ['/usr/bin/git', '/opt/homebrew/bin/git', '/usr/local/bin/git'],
    versionArgs: ['--version'],
  },
  homebrew: {
    label: 'Homebrew',
    candidates: ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'],
    versionArgs: ['--version'],
    parse: (raw) => raw.trim().split('\n')[0] ?? raw.trim(),
  },
}

/** 探测超时：每个可执行文件最多等这么久，超时如实标 timeout。 */
export const ENV_PROBE_TIMEOUT_MS = 5_000
/** 输出截断上限，避免异常程序刷屏。 */
const MAX_OUTPUT_CHARS = 2_000

export interface EnvRunOutput {
  stdout: string
  stderr: string
}

/** 可替换的执行函数，便于测试注入替身（不碰真实系统）。 */
export type EnvProbeRunner = (
  file: string,
  args: readonly string[],
  timeoutMs: number,
) => Promise<EnvRunOutput>

export interface EnvProbeOptions {
  platform?: NodeJS.Platform
  exists?: (path: string) => boolean
  run?: EnvProbeRunner
  timeoutMs?: number
}

const defaultRunner: EnvProbeRunner = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        // 不从 cwd / 仓库读任何脚本或配置；工作目录固定为系统临时目录。
        cwd: tmpdir(),
        timeout: timeoutMs,
        windowsHide: true,
        env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LANG: 'C', LC_ALL: 'C' },
        maxBuffer: 64 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = (error as NodeJS.ErrnoException).code
          const message = code === 'ETIMEDOUT' || (error as { killed?: boolean }).killed
            ? 'timeout'
            : error.message
          reject(Object.assign(new Error(message), { timedOut: code === 'ETIMEDOUT' || (error as { killed?: boolean }).killed === true }))
          return
        }
        resolve({
          stdout: String(stdout).slice(0, MAX_OUTPUT_CHARS),
          stderr: String(stderr).slice(0, MAX_OUTPUT_CHARS),
        })
      },
    )
  })

function normalizeVersion(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().slice(0, 200)
}

/** 探测本机环境。返回实际探测范围、未找到 / 超时等状态。 */
export async function probeEnvironment(options: EnvProbeOptions = {}): Promise<EnvProbeItem[]> {
  const platform = options.platform ?? process.platform
  const exists = options.exists ?? existsSync
  const run = options.run ?? defaultRunner
  const timeoutMs = options.timeoutMs ?? ENV_PROBE_TIMEOUT_MS

  const results: EnvProbeItem[] = [
    {
      id: 'os',
      label: '操作系统',
      status: 'found',
      version: `${platform} ${release()}`,
      note: '来自系统元数据，不执行任何命令。',
    },
    {
      id: 'arch',
      label: 'CPU 架构',
      status: 'found',
      version: arch(),
    },
  ]

  for (const id of ['node', 'python', 'java', 'git', 'homebrew'] as const) {
    const probe = PROBES[id]
    // 非 macOS / Linux 时这些绝对路径没有意义：明确标不可用，不假装没装。
    if (platform === 'win32') {
      results.push({
        id,
        label: probe.label,
        status: 'error',
        note: '当前平台暂不支持该探测项（只支持 macOS / Linux 的可信安装位置）。',
      })
      continue
    }
    const found = probe.candidates.find((candidate) => {
      try {
        return exists(candidate)
      } catch {
        return false
      }
    })
    if (!found) {
      results.push({
        id,
        label: probe.label,
        status: 'not_found',
        note: `在已知可信安装位置（${probe.candidates.join('、')}）都未找到；这不代表系统里没有安装，可能装在其它位置或通过版本管理器管理。`,
      })
      continue
    }
    try {
      const out = await run(found, probe.versionArgs, timeoutMs)
      const raw = `${out.stdout}\n${out.stderr}`.trim()
      const version = probe.parse ? probe.parse(raw) : normalizeVersion(raw.split('\n')[0] ?? raw)
      results.push({
        id,
        label: probe.label,
        status: 'found',
        path: found,
        ...(version ? { version } : {}),
      })
    } catch (error) {
      const timedOut = (error as { timedOut?: boolean }).timedOut === true ||
        (error instanceof Error && error.message === 'timeout')
      results.push({
        id,
        label: probe.label,
        status: timedOut ? 'timeout' : 'error',
        path: found,
        note: timedOut
          ? `执行 ${found} ${probe.versionArgs.join(' ')} 超时（${timeoutMs} ms），未取得版本。`
          : `执行版本探测失败：${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  return results
}

function formatResults(items: EnvProbeItem[]): string {
  const lines = items.map((item) => {
    const head = `- ${item.label}（${item.id}）：`
    if (item.status === 'found') {
      const where = item.path ? ` @ ${item.path}` : ''
      return `${head}${item.version ?? '（无版本信息）'}${where}`
    }
    if (item.status === 'not_found') return `${head}未找到（${item.note ?? '不在可信安装位置'}）`
    if (item.status === 'timeout') return `${head}探测超时（${item.note ?? '未取得版本'}）`
    return `${head}探测失败（${item.note ?? '未知错误'}）`
  })
  return [
    '本机环境探测结果：',
    ...lines,
    '',
    '说明：只探测了上述固定项与可信安装位置；未列出的软件不代表未安装。',
  ].join('\n')
}

type ToolDetails = Record<string, string | number | boolean | undefined>

/**
 * `env_query` — 结构化环境查询工具。
 *
 * 模型可以点名探测项；参数只接受 ENV_PROBE_IDS 中的名字，固定参数与路径由主进程决定。
 */
export function createEnvQueryTool(
  pi: PiModule,
  Type: TypeBoxModule,
  options: EnvProbeOptions = {},
): ToolDefinition {
  return pi.defineTool({
    name: 'env_query',
    label: '查询本机环境',
    description:
      '查询本机环境：操作系统、CPU 架构，以及 Node、Python、Java、Git、Homebrew 的版本与可执行文件位置。' +
      '只做固定探测（不执行任意命令、不接受路径或参数），返回实际探测范围与未找到 / 超时状态。' +
      '安装或使用某个软件前，用它确认本机实际版本。',
    parameters: Type.Object({
      items: Type.Optional(
        Type.Array(
          Type.String({ description: '要查询的探测项 id：os、arch、node、python、java、git、homebrew' }),
          { description: '要查询的探测项；省略表示全部' },
        ),
      ),
    }),
    async execute(_toolCallId, params) {
      const requested = Array.isArray((params as { items?: unknown }).items)
        ? ((params as { items?: unknown[] }).items ?? []).filter(
            (item): item is EnvProbeId => typeof item === 'string' && (ENV_PROBE_IDS as readonly string[]).includes(item),
          )
        : []
      const unknown = Array.isArray((params as { items?: unknown }).items)
        ? ((params as { items?: unknown[] }).items ?? []).filter(
            (item) => typeof item !== 'string' || !(ENV_PROBE_IDS as readonly string[]).includes(item),
          )
        : []
      const all = await probeEnvironment(options)
      const selected = requested.length > 0 ? all.filter((item) => requested.includes(item.id)) : all
      const text = formatResults(selected) +
        (unknown.length > 0
          ? `\n\n以下探测项无法识别，已忽略：${unknown.map((item) => String(item)).join('、')}`
          : '')
      const details: ToolDetails = {
        count: selected.length,
        found: selected.filter((item) => item.status === 'found').length,
      }
      return {
        content: [{ type: 'text' as const, text }],
        details,
        // 只看结构化结果：把每项状态摊平，便于调试与断言。
        ...(selected.some((item) => item.status === 'timeout')
          ? { isError: false as const }
          : {}),
      }
    },
  })
}
