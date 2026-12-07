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

/** Let queued microtasks run: `run()` schedules its spawn/写入 on the next tick. */
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0))

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true })
  root = null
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

function shellFor(fake: FakeChild, allowedRoots: string[], writeRoots = allowedRoots) {
  return new PersistentShell({
    root: allowedRoots[0]!,
    allowedRoots,
    writeRoots,
    spawnShell: () => fake.child,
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
    const outside = realpathSync('/etc')

    const pending = shell.run('cd /etc')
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
