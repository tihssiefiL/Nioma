import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { describeError } from '@nioma/protocol'
import { toReal } from './workspace'
import { isSandboxAvailable, shellQuote, wrapWithSandbox } from './granted-bash'

/**
 * 持久 shell：一个会话一条长寿命 shell，`cd`、环境变量与输出续读都能保留。
 *
 * 它不是 PTY，这是刻意的取舍：
 * - 好消息：不需要 node-pty 原生依赖，能完全复用现有授权/沙箱/进程治理；
 * - 代价：vim、top 这类全屏 TUI 程序不可用，颜色与窗口尺寸也没有。文档与工具
 *   描述都把这条写清楚，不假装它是终端。
 *
 * 命令边界靠“标记行”切分：每条命令执行后由 shell 自己打印一行
 * `__NIOMA_<token>__<exit>|<pwd>`，读到这一行才算这条命令结束。stdout 与 stderr
 * 合并成一条流（与终端一致），顺序按实际产生顺序。
 */

export interface ShellRunResult {
  output: string
  exitCode: number | null
  /** 命令结束后的 cwd（可能因越界被重置）。 */
  cwd: string
  /** 超时：输出是部分内容，shell 已被重建。 */
  timedOut?: boolean
  /** cwd 跑到授权目录之外，已重置回项目根。 */
  cwdReset?: boolean
  /** shell 被重建（reset / dispose）而提前结束，输出只是部分。 */
  cancelled?: boolean
}

export interface PersistentShellOptions {
  /** shell 起始目录（项目根）。 */
  root: string
  /** 允许写入的目录；沙箱据此生成 profile。 */
  writeRoots: string[]
  /** 授权目录全集；用来判断 cwd 是否越界。 */
  allowedRoots: string[]
  /** 单条命令默认预算。 */
  defaultTimeoutMs?: number
  /** 测试注入：替换真实 spawn。 */
  spawnShell?: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams
}

/** 单条命令返回的字符上限；超出只保留尾部并注明。 */
export const SHELL_OUTPUT_LIMIT = 20_000
const DEFAULT_TIMEOUT_MS = 120_000
const MARKER_PREFIX = '__NIOMA_DONE_'

export class PersistentShell {
  private child: ChildProcessWithoutNullStreams | null = null
  private buffer = ''
  private pending: {
    token: string
    resolve: (value: ShellRunResult) => void
    reject: (error: Error) => void
    timer: NodeJS.Timeout
  } | null = null
  private queue: Promise<unknown> = Promise.resolve()
  private counter = 0
  private dead = false

  constructor(private readonly options: PersistentShellOptions) {}

  /** 启动（或复用）shell，返回当前 cwd。 */
  async start(): Promise<string> {
    this.ensureChild()
    return this.options.root
  }

  /**
   * 执行一条命令，等标记行出现才返回。
   *
   * 命令之间串行：两条命令同时写进同一个 shell 会让输出无法归属，也无法判断
   * 哪条命令的退出码对应哪段输出。
   */
  run(command: string, timeoutMs = this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS): Promise<ShellRunResult> {
    const task = this.queue.then(() => this.execute(command, timeoutMs))
    // 失败不阻塞队列：下一条命令仍然可以尝试（shell 会被重建）。
    this.queue = task.catch(() => undefined)
    return task
  }

  /** 关掉当前 shell；下一次 run 会重新启动并回到项目根。 */
  reset(): void {
    this.kill()
  }

  dispose(): void {
    this.kill()
  }

  get alive(): boolean {
    return this.child !== null && !this.dead
  }

  private async execute(command: string, timeoutMs: number): Promise<ShellRunResult> {
    this.ensureChild()
    const child = this.child
    if (!child) throw new Error(describeError('SHELL_UNAVAILABLE'))

    const token = `${MARKER_PREFIX}${++this.counter}__`
    const trimmed = command.trim()
    if (!trimmed) return { output: '', exitCode: 0, cwd: this.options.root }

    const result = await new Promise<ShellRunResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        // 没有 PTY，Ctrl-C 不可靠；直接重建 shell，并如实说明是超时。
        const partial = this.consumeBuffer()
        this.settlePending({
          output: partial,
          exitCode: null,
          cwd: this.options.root,
          timedOut: true,
        })
        this.kill()
      }, timeoutMs)

      this.pending = { token, resolve, reject, timer }
      child.stdin.write(`${trimmed}\nprintf '\\n%s%s|%s\\n' "${token}" "$?" "$PWD"\n`, () => undefined)
    })

    if (result.timedOut) return result

    // cwd 越界：沙箱已经挡住越界写入，但站在外面继续跑只会让下一条命令更迷惑，
    // 所以拉回项目根并明确告知。
    if (!this.inside(result.cwd)) {
      this.child?.stdin.write(`cd ${shellQuote(this.options.root)}\n`)
      return {
        ...result,
        cwd: this.options.root,
        cwdReset: true,
        output: `${result.output}\n[工作目录已离开授权范围（${result.cwd}），已切回项目根。]`,
      }
    }
    return result
  }

  private ensureChild(): void {
    if (this.child && !this.dead) return
    this.dead = false
    this.buffer = ''

    const spawnShell =
      this.options.spawnShell ??
      ((file, args, options) =>
        spawn(file, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams)

    // 与前台 bash 同一层写隔离；读与网络保持开放（工具链需要）。
    const inner = '/bin/bash -s'
    const wrapped = isSandboxAvailable()
      ? wrapWithSandbox(inner, this.options.writeRoots)
      : inner

    const child = spawnShell('/bin/bash', ['-c', wrapped], {
      cwd: this.options.root,
      env: {
        ...process.env,
        // 分页器与颜色会让非 TTY 的 shell 输出出现控制字符或直接卡住。
        PAGER: 'cat',
        GIT_PAGER: 'cat',
        TERM: 'dumb',
      },
    })

    // spawn 失败（shell 不存在、权限不足）只在创建时可能发生一次；放在这里
    // 注册一次即可，不能每条命令都 once 一次，否则监听器会无限叠加。
    child.once('error', (error) => {
      this.dead = true
      this.child = null
      const pending = this.pending
      this.pending = null
      if (!pending) return
      clearTimeout(pending.timer)
      pending.reject(new Error(describeError('SHELL_UNAVAILABLE', error.message)))
    })

    child.stdout.on('data', (chunk: Buffer) => this.onData(chunk.toString()))
    child.stderr.on('data', (chunk: Buffer) => this.onData(chunk.toString()))
    child.on('exit', () => {
      this.dead = true
      this.child = null
      // shell 自己退出（例如命令里写了 exit）：把已知输出交回去，不当作超时。
      this.settlePending({
        output: `${this.consumeBuffer()}\n[shell 已退出，下一条命令会重新启动。]`,
        exitCode: null,
        cwd: this.options.root,
      })
    })

    this.child = child
  }

  /** 拼接输出并尝试匹配当前命令的结束标记。 */
  private onData(text: string): void {
    this.buffer += text
    const pending = this.pending
    if (!pending) return

    const marker = `${pending.token}`
    const at = this.buffer.indexOf(marker)
    if (at < 0) return

    // 标记行形如 `<token><exit>|<pwd>\n`；pwd 可能包含空格，但不含换行。
    const rest = this.buffer.slice(at + marker.length)
    const newline = rest.indexOf('\n')
    if (newline < 0) return

    const payload = rest.slice(0, newline)
    const [code, ...cwdParts] = payload.split('|')
    const output = this.buffer.slice(0, at).replace(/\n$/, '')
    this.buffer = rest.slice(newline + 1)

    clearTimeout(pending.timer)
    this.pending = null
    pending.resolve({
      output: boundOutput(output),
      exitCode: code !== undefined && code !== '' ? Number.parseInt(code, 10) : null,
      cwd: cwdParts.join('|') || this.options.root,
    })
  }

  /** 结算当前等待，保证 run() 的 Promise 一定会落地。 */
  private settlePending(result: ShellRunResult): void {
    const pending = this.pending
    if (!pending) return
    clearTimeout(pending.timer)
    this.pending = null
    pending.resolve(result)
  }

  private consumeBuffer(): string {
    const text = boundOutput(this.buffer)
    this.buffer = ''
    return text
  }

  private inside(path: string): boolean {
    try {
      const real = toReal(path)
      const root = real === '/' ? '/' : `${real.replace(/\/+$/, '')}`
      return this.options.allowedRoots.some((allowed) => {
        const base = toReal(allowed)
        return root === base || root.startsWith(`${base}/`)
      })
    } catch {
      // 路径已不存在（例如命令把它删了）：当作越界处理，切回项目根更安全。
      return false
    }
  }

  private kill(): void {
    const child = this.child
    this.child = null
    this.dead = true
    // 关键：正在等的命令必须被结算，否则 reset / dispose / 超时会让调用方
    // 一直挂到工具层自己的超时预算（最长 660s）。
    this.settlePending({
      output: this.consumeBuffer(),
      exitCode: null,
      cwd: this.options.root,
      cancelled: true,
    })
    if (!child) return
    try {
      child.kill('SIGTERM')
    } catch {
      // 已经退出。
    }
  }
}

/** 超长输出只留尾部：命令的结论通常在最后。 */
function boundOutput(text: string): string {
  if (text.length <= SHELL_OUTPUT_LIMIT) return text
  const omitted = text.length - SHELL_OUTPUT_LIMIT
  return `…（前面 ${omitted} 字符已省略）\n${text.slice(text.length - SHELL_OUTPUT_LIMIT)}`
}
