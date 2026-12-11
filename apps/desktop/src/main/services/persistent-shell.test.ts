import { EventEmitter } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PersistentShell, SHELL_OUTPUT_LIMIT } from './persistent-shell'

interface FakeChild {
  child: never
  writes: string[]
  /** Emit command output, then the marker that ends the current command. */
  finish: (output: string, code: number, pwd: string) => void
  /** Push streamed output without ending the command. */
  stream: (text: string) => void
  /** Simulate the shell process exiting. */
  emitExit: () => void
  kill: () => number
}

let root: string | null = null
/** 额外目录：用于「授予根之外」的场景，跨平台可用而不用写死 /etc。 */
let extraDir: string | null = null

/** Let queued microtasks run: `run()` schedules its spawn/写入 on the next tick. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  if (extraDir) rmSync(extraDir, { recursive: true, force: true })
  root = null
  extraDir = null
})

function projectRoot(): string {
  root = mkdtempSync(join(tmpdir(), 'nioma-shell-'))
  return root
}

/** Spawn double: a stdin pipe we can observe plus a stream we can push into. */
function fakeSpawn(): FakeChild {
  const child = new EventEmitter() as unknown as {
    stdin: { write: (data: string, cb?: () => void) => void }
    stdout: EventEmitter
    stderr: EventEmitter
    kill: () => boolean
  }
  const writes: string[] = []
  let killed = 0
  child.stdin = {
    write: (data: string, cb?: () => void) => {
      writes.push(data)
      cb?.()
    },
  }
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {
    killed += 1
    return true
  }
  return {
    child: child as never,
    writes,
    stream: (text) => {
      child.stdout.emit('data', Buffer.from(text))
    },
    emitExit: () => {
      ;(child as unknown as EventEmitter).emit('exit')
    },
    finish: (output, code, pwd) => {
      const marker = writes.at(-1)?.match(/__NIOMA_DONE_(\d+)__/)?.[1]
      if (!marker) throw new Error('no marker written yet')
      child.stdout.emit('data', Buffer.from(`${output}\n__NIOMA_DONE_${marker}__${code}|${pwd}\n`))
    },
    kill: () => killed,
  }
}

function shellFor(
  fake: FakeChild,
  allowedRoots: string[],
  writeRoots = allowedRoots,
  platform?: NodeJS.Platform,
  resolveShell: () => string = () => '/bin/bash',
) {
  return new PersistentShell({
    root: allowedRoots[0]!,
    allowedRoots,
    writeRoots,
    spawnShell: () => fake.child,
    resolveShell,
    ...(platform ? { platform } : {}),
  })
}

describe('PersistentShell', () => {
  it('runs a command and returns output, exit code and cwd', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])

    const pending = shell.run('ls')
    await tick()
    expect(fake.writes[0]).toContain('ls\n')
    expect(fake.writes[0]).toContain('$PWD')

    fake.finish('a.txt\nb.txt', 0, cwd)
    const result = await pending

    expect(result).toMatchObject({ exitCode: 0, cwd })
    expect(result.output).toBe('a.txt\nb.txt')
  })

  it('reports a non-zero exit code without treating it as a shell failure', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])

    const pending = shell.run('false')
    await tick()
    fake.finish('', 1, cwd)

    expect((await pending).exitCode).toBe(1)
  })

  it('pulls the shell back when the command leaves the granted roots', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])
    extraDir = mkdtempSync(join(tmpdir(), 'nioma-shell-outside-'))
    const outside = realpathSync(extraDir)

    const pending = shell.run(`cd ${outside}`)
    await tick()
    fake.finish('', 0, outside)
    const result = await pending

    expect(result.cwdReset).toBe(true)
    // 重置后回到配置的项目根（写成传入的原样路径，而不是解析后的别名）。
    expect(result.cwd).toBe(cwd)
    expect(result.output).toContain('已切回项目根')
    expect(fake.writes.at(-1)).toContain('cd ')
  })

  it('kills and rebuilds the shell on timeout, keeping partial output', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])

    const pending = shell.run('sleep 100', 10)
    await tick()
    fake.stream('starting…\n')
    const result = await pending

    expect(result.timedOut).toBe(true)
    expect(result.output).toContain('starting…')
    expect(fake.kill()).toBe(1)
    expect(shell.alive).toBe(false)
  })

  it('keeps only the tail of an oversized output', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])

    const pending = shell.run('cat big.log')
    await tick()
    fake.finish(`${'x'.repeat(SHELL_OUTPUT_LIMIT)}TAIL`, 0, cwd)
    const result = await pending

    expect(result.output.length).toBeLessThanOrEqual(SHELL_OUTPUT_LIMIT + 40)
    expect(result.output.endsWith('TAIL')).toBe(true)
    expect(result.output).toContain('已省略')
  })

  it('serializes commands so outputs cannot be attributed to the wrong one', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])

    const first = shell.run('echo one')
    const second = shell.run('echo two')
    await tick()
    // The second command must not be written until the first one finishes.
    expect(fake.writes).toHaveLength(1)

    fake.finish('one', 0, cwd)
    await first
    await tick()
    expect(fake.writes).toHaveLength(2)

    fake.finish('two', 0, cwd)
    expect((await second).output).toBe('two')
  })

  it('returns early for an empty command and reports a dead shell honestly', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])

    expect(await shell.run('   ')).toMatchObject({ exitCode: 0, output: '' })

    const pending = shell.run('echo hi')
    await tick()
    fake.emitExit()
    const result = await pending
    expect(result.output).toContain('shell 已退出')
  })
})

describe('PersistentShell lifecycle', () => {
  it('settles a waiting run when the shell is reset instead of hanging', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])

    const pending = shell.run('sleep 100', 60_000)
    await tick()
    fake.stream('half done\n')

    // reset() 会 kill 子进程：等待中的 run 必须立刻结算，而不是挂到工具超时。
    shell.reset()
    const result = await pending

    expect(result.cancelled).toBe(true)
    expect(result.output).toContain('half done')
    expect(shell.alive).toBe(false)
  })

  it('settles a waiting run when the shell is disposed', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = shellFor(fake, [cwd])

    const pending = shell.run('long job', 60_000)
    await tick()
    shell.dispose()

    await expect(pending).resolves.toMatchObject({ cancelled: true })
  })
})

/**
 * 展示用输出：面板只该看到命令真正打印的内容，不该看到结束标记，
 * 也不该在标记还没收完的时候先把半截推出去。
 */
describe('PersistentShell output listener', () => {
  function shellWithListener(cwd: string, fake: FakeChild, chunks: string[]): PersistentShell {
    return new PersistentShell({
      root: cwd,
      allowedRoots: [cwd],
      writeRoots: [cwd],
      // Windows CI 上没有 Git Bash 可找：与其他用例一样注入解析器，
      // 让 ensureChild 拿到可用的 shell 路径而不去报 SHELL_UNAVAILABLE。
      // macOS/Linux 上 spawnShell 是假的，这个值只在无 sandbox 分支被读取。
      resolveShell: () => '/bin/bash',
      spawnShell: () => fake.child,
      onOutput: (chunk) => chunks.push(chunk),
    })
  }

  it('streams whole lines immediately and drops the completion marker', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const chunks: string[] = []
    const shell = shellWithListener(cwd, fake, chunks)

    const pending = shell.run('ls')
    await tick()
    fake.stream('a.txt\nb.t')
    // 命令头由执行记录单独展示；这里只发命令真正打印的整行，末尾半行留在缓冲里。
    expect(chunks.join('')).toBe('a.txt\n')

    fake.finish('xt', 0, cwd)
    await pending

    const shown = chunks.join('')
    expect(shown).toBe('a.txt\nb.txt\n')
    expect(shown).not.toContain('__NIOMA_DONE_')
  })

  it('holds back a marker line that arrives split across chunks', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const chunks: string[] = []
    const shell = shellWithListener(cwd, fake, chunks)

    const pending = shell.run('echo hi')
    await tick()
    const token = fake.writes.at(-1)?.match(/__NIOMA_DONE_(\d+)__/)?.[1]
    expect(token).toBeTruthy()

    fake.stream('hi\n')
    fake.stream(`__NIOMA_DONE_${token}__0|`)
    // 标记行还没收到换行，不能当成命令输出露出去。
    expect(chunks.join('')).toBe('hi\n')

    fake.stream(`${cwd}\n`)
    await pending
    expect(chunks.join('')).toBe('hi\n')
  })

  it('flushes a trailing line without a newline when the command ends', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const chunks: string[] = []
    const shell = shellWithListener(cwd, fake, chunks)

    const pending = shell.run('printf x')
    await tick()
    fake.stream('no-newline')
    expect(chunks.join('')).toBe('')

    fake.finish('', 0, cwd)
    await pending
    expect(chunks.join('')).toBe('no-newline\n')
  })

  it('flushes partial output when the shell is reset mid-command', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const chunks: string[] = []
    const shell = shellWithListener(cwd, fake, chunks)

    const pending = shell.run('sleep 100', 60_000)
    await tick()
    fake.stream('partial')
    shell.reset()
    const result = await pending

    expect(result.cancelled).toBe(true)
    expect(chunks.join('')).toBe('partial')
  })

  it('stops emitting once the listener is cleared', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const chunks: string[] = []
    const shell = shellWithListener(cwd, fake, chunks)

    const pending = shell.run('ls')
    await tick()
    shell.setOutputListener(undefined)
    fake.finish('b.txt', 0, cwd)
    await pending

    // 解绑之后到达的输出不再追加。
    expect(chunks.join('')).toBe('')
  })
})

/**
 * Windows: `$PWD` comes back in MSYS form (`/c/code/demo`) while grants are
 * Windows paths, so a literal prefix comparison would reset the shell after
 * every single command. Kept as a platform-injected case so it runs on macOS.
 */
describe('PersistentShell (windows)', () => {
  const root = 'C:\\code\\demo'

  it('accepts the MSYS form of the granted root', async () => {
    const fake = fakeSpawn()
    const shell = shellFor(fake, [root], undefined, 'win32')

    const pending = shell.run('ls')
    await tick()
    fake.finish('a.txt', 0, '/c/code/demo')
    const result = await pending

    expect(result.cwdReset).toBeUndefined()
    // 展示回本地形态，而不是把 `/c/...` 塞给用户。
    expect(result.cwd).toBe(root)
  })

  it('ignores case, as the Windows filesystem does', async () => {
    const fake = fakeSpawn()
    const shell = shellFor(fake, [root], undefined, 'win32')

    const pending = shell.run('ls')
    await tick()
    fake.finish('', 0, '/c/CODE/Demo')
    const result = await pending

    expect(result.cwdReset).toBeUndefined()
  })

  it('pulls the shell back to the root when it leaves the grant', async () => {
    const fake = fakeSpawn()
    const shell = shellFor(fake, [root], undefined, 'win32')

    const pending = shell.run('cd /d/other')
    await tick()
    fake.finish('', 0, '/d/other')
    const result = await pending

    expect(result.cwdReset).toBe(true)
    expect(result.cwd).toBe(root)
    // 回项目根要 `cd /c/code/demo`：Git Bash 只认 POSIX 形态。
    expect(fake.writes.at(-1)).toContain(`cd '/c/code/demo'`)
  })

  it('starts the shell reading commands from stdin, using the injected resolver', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const calls: Array<{ file: string; args: string[] }> = []
    const shell = new PersistentShell({
      root: cwd,
      allowedRoots: [cwd],
      writeRoots: [cwd],
      platform: 'win32',
      // Windows 上由运行时注入 Git Bash 的真实路径（pi 的 getShellConfig）。
      resolveShell: () => 'C:\\Program Files\\Git\\bin\\bash.exe',
      spawnShell: ((file: string, args: string[]) => {
        calls.push({ file, args })
        return fake.child
      }) as never,
    })

    const pending = shell.run('ls')
    await tick()
    fake.finish('', 0, cwd)
    await pending

    expect(calls).toHaveLength(1)
    expect(calls[0]?.file).toBe('C:\\Program Files\\Git\\bin\\bash.exe')
    // stdin 驱动，而不是把它当 `-c` 命令跑。
    expect(calls[0]?.args).toEqual(['-s'])
  })

  it('explains how to get a bash instead of spawning /bin/bash on windows', async () => {
    const cwd = projectRoot()
    const fake = fakeSpawn()
    const shell = new PersistentShell({
      root: cwd,
      allowedRoots: [cwd],
      writeRoots: [cwd],
      platform: 'win32',
      spawnShell: () => fake.child,
    })

    await expect(shell.run('ls')).rejects.toThrow('Git for Windows')
  })
})

describe('PersistentShell (windows, local-form cwd)', () => {
  it('does not report a reset when the shell reports the local root itself', async () => {
    const fake = fakeSpawn()
    const shell = shellFor(fake, ['C:\\code\\demo'], undefined, 'win32')

    const pending = shell.run('ls')
    await tick()
    // 中断/退出路径结算时传的是本地形态（配置里的项目根），不是 `$PWD`。
    fake.finish('', 0, 'C:\\code\\demo')
    const result = await pending

    expect(result.cwdReset).toBeUndefined()
    expect(result.cwd).toBe('C:\\code\\demo')
  })
})
