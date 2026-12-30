import { rmSync } from 'node:fs'
import { psArgs, psFrame, psRoots, psScript, stopShell } from './windows-agent-shell'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { posix } from 'node:path'
import { describeError } from '@nioma/protocol'
import { isInsideBase, toReal } from './workspace'
import { fromShellPath, isSandboxAvailable, shellQuote, toShellPaths, wrapWithSandbox } from './shell-sandbox'
import { createSandboxTaskTempDir } from './shell-sandbox'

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
  /**
   * 增量输出回调（仅用于展示）。
   *
   * 只发送「已完整的行」，因为结束标记行可能被拆到两次 chunk 里；半行先留住，
   * 避免把 `__NIOMA_DONE_` 片段露出给用户。标记行本身会被剥掉。
   */
  onOutput?: (chunk: string) => void
  /**
   * 平台（默认 `process.platform`）。只影响本类自己的判断：路径形态、是否套沙箱、
   * 是否按 Windows 规则比较 cwd。pi 的 shell 探测仍看真实平台。测试用它把
   * Windows 分支在 macOS 上跑起来。
   */
  platform?: NodeJS.Platform
  /**
   * 解析当前平台的 bash 可执行文件，由运行时注入（pi 的 `getShellConfig()`）。
   *
   * 这里不能直接 `import { getShellConfig } from '@earendil-works/pi-coding-agent'`：
   * 仓库里对 pi 一律是类型导入或动态 `import()`，在 utilityProcess 模块初始化阶段
   * 静态加载 pi 的入口会让 Agent Runtime 直接起不来。
   */
  shellFile?: string
  powershell?: boolean
  resolveShell?: () => string
  /** 测试注入：替换真实 spawn。 */
  spawnShell?: (file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) => ChildProcessWithoutNullStreams
}

/** 单条命令返回的字符上限；超出只保留尾部并注明。 */
export const SHELL_OUTPUT_LIMIT = 20_000
/** shell 形态的路径永远是 POSIX 写法，与宿主平台无关。 */
const POSIX_PATH = { relative: posix.relative, isAbsolute: posix.isAbsolute, sep: posix.sep }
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
  private currentDir?: string
  private counter = 0
  private dead = false
  /** 当前 shell 任务的私有临时目录（沙箱内只放开它，退出/重建时删除）。 */
  private tempRoot: string | null = null
  /** 展示用：已收到但尚未发出的尾部（可能是不完整的一行）。 */
  private displayPending = ''
  private outputListener: ((chunk: string) => void) | undefined

  constructor(private readonly options: PersistentShellOptions) {
    this.outputListener = options.onOutput
  }

  /**
   * 重置展示监听器。
   *
   * shell 按会话缓存、跨轮复用，而每轮的事件需要一个当轮的 runId；因此调用方
   * 在拿到 shell 后重新绑定，而不是只在构造时给一次。
   */
  setOutputListener(listener: ((chunk: string) => void) | undefined): void {
    this.outputListener = listener
  }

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
  run(
    command: string,
    timeoutMs = this.options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS,
    authorize?: (command: string, cwd: string) => Promise<unknown>,
  ): Promise<ShellRunResult> {
    const task = this.queue.then(async () => {
      // 排队期间前一条命令可能改变目录，审批签名必须使用实际执行目录。
      if (authorize) await authorize(command, (this.alive && this.currentDir) || this.options.root)
      const result = await this.execute(command, timeoutMs)
      this.currentDir = result.cwd
      return result
    })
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

  matchesShell(file?: string): boolean { return this.options.shellFile === file }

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

    // 命令头不再拼进输出流：执行记录按命令分条展示，命令与输出各占一栏，
    // 混在字符流里会让「复制这条输出」多带一行不是输出的内容。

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
      child.stdin.write(this.options.powershell ? psFrame(token, trimmed) : `${trimmed}\nprintf '\\n%s%s|%s\\n' "${token}" "$?" "$PWD"\n`, () => undefined)
    })

    if (result.timedOut) return result

    // cwd 越界时切回项目根，PowerShell 重建后再接受命令。
    if (!this.inside(result.cwd)) {
      if (this.options.powershell) this.kill()
      else this.child?.stdin.write(`cd ${shellQuote(this.rootInShellForm())}\n`)
      return {
        ...result,
        cwd: this.options.root,
        cwdReset: true,
        output: `${result.output}\n[工作目录已离开授权范围（${result.cwd}），已切回项目根。]`,
      }
    }
    // 面板与工具结果给人看：把 shell 形态换回本地形态。
    return { ...result, cwd: this.toLocal(result.cwd) }
  }

  /**
   * 启动命令。
   *
   * macOS 用 seatbelt 包一层读 stdin 的 bash；其它平台用运行时解析出的 shell。
   * 不能写死 `/bin/bash`：Windows 上它不存在（Node 也不做 MSYS 路径解析），
   * 而 pi 会依次找 Git for Windows 的 `bash.exe`、`git var GIT_SHELL_PATH`、
   * PATH 上的 bash。
   */
  private shellCommand(): { file: string; args: string[]; tempRoot?: string } {
    const platform = this.options.platform ?? process.platform
    if (platform === 'darwin' && isSandboxAvailable()) {
      let tempRoot: string
      try {
        tempRoot = createSandboxTaskTempDir()
        const wrapped = wrapWithSandbox('/bin/bash -s', this.options.writeRoots, undefined, [tempRoot])
        return { file: '/bin/bash', args: ['-c', wrapped], tempRoot }
      } catch (error) {
        throw new Error(
          describeError(
            'SANDBOX_INIT_FAILED',
            error instanceof Error ? error.message : String(error),
          ),
        )
      }
    }

    let file: string
    try {
      file = this.options.shellFile ?? this.options.resolveShell?.() ?? ''
    } catch (error) {
      throw new Error(
        describeError('SHELL_UNAVAILABLE', error instanceof Error ? error.message : String(error)),
      )
    }
    if (!file) {
      if (platform === 'win32') {
        throw new Error(
          describeError(
            'SHELL_UNAVAILABLE',
            '需要 Git for Windows 提供的 bash：安装 Git for Windows，或把 bash 加入 PATH。',
          ),
        )
      }
      file = '/bin/bash'
    }
    if (this.options.powershell) return { file, args: [...psArgs, psScript(true)] }
    // `-s` 让 shell 从 stdin 读命令；这也正是本类分发命令的方式。
    return { file, args: ['-s'] }
  }

  private ensureChild(): void {
    if (this.child && !this.dead) return
    this.dead = false
    this.currentDir = undefined
    this.buffer = ''
    this.displayPending = ''

    const spawnShell =
      this.options.spawnShell ??
      ((file, args, options) =>
        spawn(file, args, { ...options, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }) as ChildProcessWithoutNullStreams)

    // 与前台 bash 同一层写隔离；读与网络保持开放（工具链需要）。
    const { file, args, tempRoot } = this.shellCommand()
    this.tempRoot = tempRoot ?? null

    const child = spawnShell(file, args, {
      cwd: this.options.root,
      env: {
        ...process.env,
        ...(tempRoot ? { TMPDIR: tempRoot, TMP: tempRoot, TEMP: tempRoot } : {}),
        ...(this.options.powershell ? { NIOMA_PS_ROOTS: psRoots(this.options.allowedRoots) } : {}),
        // 分页器与颜色会让非 TTY 的 shell 输出出现控制字符或直接卡住。
        PAGER: 'cat',
        GIT_PAGER: 'cat',
        TERM: 'dumb',
      },
    })

    // spawn 失败（shell 不存在、权限不足）只在创建时可能发生一次；放在这里
    // 注册一次即可，不能每条命令都 once 一次，否则监听器会无限叠加。
    const failed = (error: Error): void => {
      if (this.child !== child) return
      this.dead = true
      this.child = null
      this.removeTempRoot()
      const pending = this.pending
      this.pending = null
      if (!pending) return
      clearTimeout(pending.timer)
      pending.reject(new Error(describeError('SHELL_UNAVAILABLE', error.message)))
      stopShell(child)
    }
    child.once('error', failed)
    child.stdin.on?.('error', failed)
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding?.('utf8')
      stream.on('data', chunk => {
        if (this.child === child) this.onData(chunk.toString())
      })
    }
    child.on('exit', () => {
      if (this.child !== child) return
      this.dead = true
      this.child = null
      this.removeTempRoot()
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
    // 展示先走：即使当前没有命令在等，输出也应该出现在面板里。
    this.pushDisplay(text)
    const pending = this.pending
    if (!pending) return

    const marker = `${pending.token}`
    const at = this.buffer.indexOf(marker)
    if (at < 0) return

    // 标记行形如 `<token><exit>|<pwd>\n`；pwd 可能包含空格，但不含换行。
    const rest = this.buffer.slice(at + marker.length)
    const newline = rest.indexOf('\n')
    if (newline < 0) return

    const payload = rest.slice(0, newline).replace(/\r$/, '')
    const [code, ...cwdParts] = payload.split('|')
    const output = this.buffer.slice(0, at).replace(/\r?\n$/, '')
    this.buffer = rest.slice(newline + 1)

    clearTimeout(pending.timer)
    this.pending = null
    this.flushDisplay()
    pending.resolve({
      output: boundOutput(output),
      exitCode: code !== undefined && code !== '' ? Number.parseInt(code, 10) : null,
      cwd: cwdParts.join('|') || this.options.root,
    })
  }

  /** 结算当前等待，保证 run() 的 Promise 一定会落地。 */
  private settlePending(result: ShellRunResult): void {
    const pending = this.pending
    this.flushDisplay()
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

  /**
   * 只发出完整的行。
   *
   * 结束标记由 shell 自己打印，位置在一条完整行上；如果按 chunk 直接发，碰到
   * chunk 边界正好切在标记中间，就会把 `__NIOMA_DONE_1__` 这种半截露给人看。
   * 按最后一个换行切分，能保证任何被发出的行都已经是完整的。
   */
  private pushDisplay(text: string): void {
    this.displayPending += text
    const cut = this.displayPending.lastIndexOf('\n')
    if (cut < 0) return
    const ready = this.displayPending.slice(0, cut + 1)
    this.displayPending = this.displayPending.slice(cut + 1)
    this.emitDisplay(ready)
  }

  /** 命令结束/中断时，把没有换行结尾的残留一并发出。 */
  private flushDisplay(): void {
    if (!this.displayPending) return
    const pending = this.displayPending
    this.displayPending = ''
    this.emitDisplay(pending)
  }

  private emitDisplay(text: string): void {
    const listener = this.outputListener
    if (!listener) return
    const cleaned = stripMarkerLines(text)
    if (cleaned) listener(cleaned)
  }

  private inside(path: string): boolean {
    const platform = this.options.platform ?? process.platform

    if (platform === 'win32') {
      // `$PWD` 是 MSYS 形态（`/c/code/demo`），而重启结算时传进来的是本地形态
      // （`C:\code\demo`）；两种都要能认，所以统一转成候选形态再比较。
      // 不调 toReal：在 Windows 上用 POSIX 形态去 realpath 会解析成当前盘符下
      // 的另一个路径。
      const norm = (value: string): string =>
        value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
      if (this.options.powershell && process.platform === 'win32') {
        try {
          const real = toReal(path)
          return this.options.allowedRoots.some(root => isInsideBase(real, toReal(root)))
        } catch { return false }
      }
      const candidates = toShellPaths(path, platform).map(norm)
      return this.options.allowedRoots.some((allowed) =>
        toShellPaths(allowed, platform).some((form) =>
          candidates.some((candidate) => isInsideBase(candidate, norm(form), POSIX_PATH)),
        ),
      )
    }

    try {
      const real = toReal(path)
      return this.options.allowedRoots.some((allowed) => isInsideBase(real, toReal(allowed)))
    } catch {
      // 路径已不存在（例如命令把它删了）：当作越界处理，切回项目根更安全。
      return false
    }
  }

  /** shell 形态的路径转回本地形态（仅 Windows 有区别）。 */
  private toLocal(path: string): string {
    return fromShellPath(path, this.options.platform ?? process.platform)
  }

  /** 回归项目根时要 `cd` 的路径：Windows 上用 `/c/...` 形态，Git Bash 才认得。 */
  private rootInShellForm(): string {
    const platform = this.options.platform ?? process.platform
    if (platform !== 'win32') return this.options.root
    return toShellPaths(this.options.root, platform)[0] ?? this.options.root
  }

  private removeTempRoot(): void {
    const dir = this.tempRoot
    this.tempRoot = null
    if (!dir) return
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 清理失败不影响 shell 生命周期
    }
  }

  private kill(): void {
    const child = this.child
    this.child = null
    this.dead = true
    this.removeTempRoot()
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
      stopShell(child)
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

/**
 * 剥掉结束标记行（`__NIOMA_DONE_<n>__<exit>|<pwd>`）。
 *
 * 标记前面那个换行也是 printf 自己加的，不是命令输出，一并去掉，否则每条命令
 * 结束都会在面板里留下一个空行。
 */
function stripMarkerLines(text: string): string {
  const lines = text.split('\n')
  const kept: string[] = []
  for (const line of lines) {
    if (line.startsWith(MARKER_PREFIX)) {
      if (kept.length > 0 && kept[kept.length - 1] === '') kept.pop()
      continue
    }
    kept.push(line)
  }
  return kept.join('\n')
}
