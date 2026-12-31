import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import {
  assertSafeCommand,
  commandWritesTo,
  createGrantedBashTool,
  extractAbsoluteCandidates,
  findBlockedWriteScopes,
  isDeviceNode,
  isProtectedWriteRoot,
  primaryCommandWord,
  preserveCheckExit,
  probeWritableInSandbox,
  wrapWithCwdGuard,
  writeProbeCandidates,
  writeProbeTarget,
} from './granted-bash'
import { buildSandboxProfile, createSandboxTaskTempDir, SANDBOX_SHIM_DIR, shellQuote, toShellPaths, wrapWithSandbox } from './shell-sandbox'
import { ProcessRegistry } from './process-registry'
import type { WorkspaceGrant } from './workspace'

let tempDir: string | null = null

function grants(root: string): WorkspaceGrant[] {
  return [{ root, mode: 'write', source: 'project', grantedAt: Date.now() }]
}

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

/**
 * README 已声明当前仅支持 macOS：这些用例依赖 POSIX 路径语义与真实 bash
 * （`/bin/bash`、`/dev`、`/etc`），Windows 上跳过而不是伪装通过。
 */
const itPosix = it.skipIf(process.platform === 'win32')

describe('assertSafeCommand', () => {
  itPosix('blocks destructive root commands', () => {
    expect(() => assertSafeCommand('rm -rf /')).toThrow('BLOCKED_COMMAND')
    expect(() => assertSafeCommand('sudo rm -rf /')).toThrow('BLOCKED_COMMAND')
    expect(() => assertSafeCommand('mkfs.ext4 /dev/sda1')).toThrow('BLOCKED_COMMAND')
  })

  it('allows ordinary project commands', () => {
    expect(() => assertSafeCommand('rm -rf node_modules')).not.toThrow()
    expect(() => assertSafeCommand('npm test')).not.toThrow()
    expect(() => assertSafeCommand('git status')).not.toThrow()
  })
})

describe('granted bash tool', () => {
  itPosix('runs a command in the granted root', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi)

    const result = await tool.execute('t1', { command: 'echo hello-bash' }, undefined, undefined, undefined as never)
    const text = JSON.stringify(result.content)

    expect(text).toContain('hello-bash')
  })

  it('rejects a blocked command', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi)

    await expect(
      tool.execute('t1', { command: 'rm -rf /' }, undefined, undefined, undefined as never),
    ).rejects.toThrow()
  })

  it('contains cd escapes at the tool level', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi)

    const result = await tool.execute(
      't1',
      { command: 'cd /tmp && echo escaped' },
      undefined,
      undefined,
      undefined as never,
    )
    expect(JSON.stringify(result.content)).toContain('NIOMA_PATH_GUARD')
  })

  // Without governance any detected write scope throws instead of asking, so
  // this passing is proof that `2>/dev/null` reaches no approval at all.
  it.skipIf(process.platform !== 'darwin')(
    'runs a diagnostic that redirects to /dev/null without asking',
    async () => {
      tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
      const tool = createGrantedBashTool(grants(tempDir!), pi)

      const result = await tool.execute(
        't1',
        { command: 'sysctl -n hw.ncpu 2>/dev/null; echo done 2>/dev/null' },
        undefined,
        undefined,
        undefined as never,
      )
      expect(JSON.stringify(result.content)).toContain('done')
    },
  )

  it.skipIf(process.platform !== 'darwin')('refuses a device write instead of prompting', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi)

    await expect(
      tool.execute(
        't1',
        { command: 'printf x > /dev/tty' },
        undefined,
        undefined,
        undefined as never,
      ),
    ).rejects.toThrow('设备节点')
  })
})

describe('toShellPaths (windows path forms)', () => {
  it('spells a drive path the way MSYS and Cygwin do', () => {
    expect(toShellPaths('C:\\code\\demo', 'win32')).toEqual([
      '/c/code/demo',
      '/cygdrive/c/code/demo',
    ])
  })

  it('keeps a bare drive root usable', () => {
    expect(toShellPaths('C:\\', 'win32')).toEqual(['/c', '/cygdrive/c'])
    expect(toShellPaths('c:', 'win32')).toEqual(['/c', '/cygdrive/c'])
  })

  it('maps a UNC share to its double-slash form', () => {
    expect(toShellPaths('\\\\server\\share\\dir', 'win32')).toEqual(['//server/share/dir'])
  })

  it('leaves POSIX paths alone', () => {
    expect(toShellPaths('/Users/me/work', 'win32')).toEqual(['/Users/me/work'])
    expect(toShellPaths('C:\\code\\demo', 'darwin')).toEqual(['C:\\code\\demo'])
  })
})

describe('wrapWithCwdGuard (windows roots)', () => {
  const script = wrapWithCwdGuard('pwd', ['C:\\code\\demo'], 'win32')

  it('matches the POSIX spelling the shell actually reports', () => {
    expect(script).toContain('"/c/code/demo/"*)')
    expect(script).toContain('"/cygdrive/c/code/demo/"*)')
  })

  it('matches case-insensitively and restores the setting afterwards', () => {
    expect(script).toContain('shopt -s nocasematch')
    expect(script).toContain('shopt -u nocasematch')
    expect(script.indexOf('shopt -u nocasematch')).toBeLessThan(
      script.indexOf('trap __nioma_guard DEBUG'),
    )
  })

  it('rejects a directory outside the root', () => {
    expect(script).toContain('exit 126')
    expect(script).not.toContain('"C:\\code\\demo/"*)')
  })
})

describe('wrapWithCwdGuard (real bash)', () => {
  function run(root: string, command: string): { status: number; stdout: string; stderr: string } {
    const wrapped = wrapWithCwdGuard(command, [root])
    const result = spawnSync('/bin/bash', ['-c', wrapped], { cwd: root, encoding: 'utf8' })
    return {
      status: result.status ?? -1,
      stdout: result.stdout ?? '',
      stderr: result.stderr ?? '',
    }
  }

  itPosix('allows commands and cd inside the granted root', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-guard-'))
    const root = realpathSync(tempDir)
    mkdirSync(join(root, 'sub'))

    expect(run(root, 'echo inside').status).toBe(0)
    expect(run(root, 'cd sub && pwd').stdout).toContain('sub')
  })

  itPosix('blocks cd escapes including subshells and command substitution', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-guard-'))
    const root = realpathSync(tempDir)

    for (const command of [
      'cd /tmp && echo escaped',
      'cd /tmp; echo escaped',
      '(cd /tmp; echo escaped)',
    ]) {
      const result = run(root, command)
      expect(result.status, command).toBe(126)
      expect(result.stderr, command).toContain('NIOMA_PATH_GUARD')
      expect(result.stdout, command).not.toContain('escaped')
    }

    // Inside command substitution the guard kills the subshell; the outer
    // echo still runs but must not leak the outside path.
    const substitution = run(root, 'echo $(cd /tmp && pwd)')
    expect(substitution.stderr).toContain('NIOMA_PATH_GUARD')
    expect(substitution.stdout.trim()).toBe('')
  })

  itPosix('accepts symlink aliases via the physical-path fallback', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-guard-'))
    const logical = tempDir // /var/folders/... on macOS
    const physical = realpathSync(tempDir) // /private/var/folders/...

    // Grant root is physical; cd through the logical alias must still pass.
    const result = run(physical, `cd ${logical} && pwd`)
    expect(result.status).toBe(0)
  })

  itPosix('handles roots with spaces and dollar signs', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-guard-'))
    mkdirSync(join(tempDir, 'a b$c'))
    const tricky = realpathSync(join(tempDir, 'a b$c'))

    const result = run(tricky, 'echo tricky-ok')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('tricky-ok')
  })
})

describe('seatbelt write sandbox (real sandbox-exec)', () => {
  let outsideDir: string | null = null

  afterEach(() => {
    if (outsideDir) rmSync(outsideDir, { recursive: true, force: true })
    outsideDir = null
  })

  function sandboxRun(root: string, command: string) {
    // 产品每次执行都会建一个任务私有临时目录（经 TMPDIR 注入），这里用同一路径。
    const tempRoot = createSandboxTaskTempDir()
    try {
      const wrapped = wrapWithSandbox(wrapWithCwdGuard(command, [root]), [root], undefined, [tempRoot])
      const result = spawnSync('/bin/bash', ['-c', wrapped], { cwd: root, encoding: 'utf8' })
      return {
        status: result.status ?? -1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
        tempRoot,
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true })
    }
  }

  it.skipIf(process.platform !== 'darwin')('allows writes inside the granted root', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-sbx-'))
    const root = realpathSync(tempDir)

    const result = sandboxRun(root, 'echo hello > inside.txt && cat inside.txt')
    expect(result.status).toBe(0)
    expect(result.stdout).toContain('hello')
  })

  it.skipIf(process.platform !== 'darwin')('denies absolute-path writes outside grants', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-sbx-'))
    const root = realpathSync(tempDir)
    // A real directory outside every allowed zone (home, not temp).
    outsideDir = mkdtempSync(join(homedir(), '.nioma-sbx-outside-'))
    const target = join(realpathSync(outsideDir), 'pwned.txt')

    const result = sandboxRun(root, `echo pwned > ${target}`)
    expect(result.status).not.toBe(0)
    expect(result.stderr.toLowerCase()).toContain('not permitted')
    expect(existsSync(target)).toBe(false)
  })

  it.skipIf(process.platform !== 'darwin')('keeps /dev/null and the task-private temp dir writable, not shared tmp', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-sbx-'))
    const root = realpathSync(tempDir)

    expect(sandboxRun(root, 'echo x > /dev/null').status).toBe(0)
    const mktemp = sandboxRun(root, 'f=$(mktemp) && echo ok > "$f" && cat "$f"')
    expect(mktemp.status).toBe(0)
    expect(mktemp.stdout).toContain('ok')

    // 其任务之间共享的临时根与 /tmp 不再可写（每次执行只放开自己的 TMPDIR）。
    const shared = join(tmpdir(), `nioma-shared-tmp-${process.pid}-${Date.now()}.txt`)
    const sharedWrite = sandboxRun(root, `echo leaked > '${shared}'`)
    expect(sharedWrite.status).not.toBe(0)
    expect(existsSync(shared)).toBe(false)
    const tmpWrite = sandboxRun(root, `echo leaked > '/tmp/nioma-shared-tmp-${process.pid}.txt'`)
    expect(tmpWrite.status).not.toBe(0)
    expect(existsSync(`/tmp/nioma-shared-tmp-${process.pid}.txt`)).toBe(false)
  })

  it.skipIf(process.platform !== 'darwin')('still contains cd escapes inside the sandbox', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-sbx-'))
    const root = realpathSync(tempDir)

    const result = sandboxRun(root, 'cd /tmp && echo escaped')
    expect(result.status).toBe(126)
    expect(result.stderr).toContain('NIOMA_PATH_GUARD')
  })

  it.skipIf(process.platform !== 'darwin')('allows reads outside grants (toolchain compatibility)', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-sbx-'))
    const root = realpathSync(tempDir)

    const result = sandboxRun(root, 'head -c 20 /etc/hosts')
    expect(result.status).toBe(0)
    expect(result.stdout.length).toBeGreaterThan(0)
  })
})

describe('sandbox profile helpers', () => {
  it('builds a deny-writes profile with granted roots, task temp and caches only', () => {
    const profile = buildSandboxProfile(['/proj/a', '/proj/b'], '/Users/tester')
    expect(profile).toContain('(version 1)')
    expect(profile).toContain('(deny file-write*)')
    expect(profile).toContain('(allow file-write* (subpath "/proj/a"))')
    expect(profile).toContain('(allow file-write* (subpath "/proj/b"))')
    // 共享临时树不再全局放开（旧行为曾导致工作区外 “outside” 目录可写）。
    expect(profile).not.toContain('(subpath "/private/var/folders")')
    expect(profile).not.toContain('(subpath "/var/folders")')
    expect(profile).not.toContain('(subpath "/tmp")')
    expect(profile).not.toContain('(subpath "/private/tmp")')
    expect(profile).toContain('(subpath "/Users/tester/.npm")')
    expect(profile).toContain('(subpath "/Users/tester/.bun")')
    expect(profile).toContain('(subpath "/Users/tester/Library/Caches")')
    expect(profile).toContain('(literal "/dev/null")')
    // deny must come before the re-allows (later rules win in SBPL)
    expect(profile.indexOf('(deny file-write*)')).toBeLessThan(profile.indexOf('(subpath "/proj/a")'))
  })

  it('only widens writes to the task-private temp root passed for this execution', () => {
    const profile = buildSandboxProfile(['/proj/a'], '/Users/tester', undefined, ['/private/tmp/nioma-bash-task1'])
    expect(profile).toContain('(allow file-write* (subpath "/private/tmp/nioma-bash-task1"))')
    expect(profile).not.toContain('(subpath "/private/tmp"))')
    expect(profile).not.toContain('(subpath "/private/var/folders")')

    const other = buildSandboxProfile(['/proj/a'], '/Users/tester', undefined, ['/private/tmp/nioma-bash-task2'])
    expect(other).not.toContain('nioma-bash-task1')
  })

  itPosix('installs a mktemp shim that routes default calls into the task temp dir', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'nioma-shim-')))
    try {
      wrapWithSandbox('mktemp', [root], undefined, [root])
      const shimDir = join(root, SANDBOX_SHIM_DIR)
      const shim = join(shimDir, 'mktemp')
      expect(existsSync(shim)).toBe(true)

      const env = { ...process.env, TMPDIR: root, PATH: `${shimDir}:${process.env.PATH ?? ''}` }
      // macOS BSD mktemp 默认不读 TMPDIR，而是用共享的 Darwin 临时根；shim 把它送回任务私有目录。
      const bare = spawnSync('/usr/bin/env', ['mktemp'], { env, encoding: 'utf8' })
      expect(bare.status).toBe(0)
      expect(bare.stdout.trim().startsWith(`${root}/`)).toBe(true)
      expect(existsSync(bare.stdout.trim())).toBe(true)

      const prefixed = spawnSync('/usr/bin/env', ['mktemp', '-t', 'nioma-t'], { env, encoding: 'utf8' })
      expect(prefixed.status).toBe(0)
      expect(prefixed.stdout.trim().startsWith(`${root}/nioma-t.`)).toBe(true)
      expect(existsSync(prefixed.stdout.trim())).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('grants device sinks as literal-only writes', () => {
    const profile = buildSandboxProfile(['/proj/a'], '/Users/tester')
    expect(profile).toContain('(literal "/dev/null")')

    const narrowed = buildSandboxProfile(['/proj/a'], '/Users/tester', ['/dev/tty'])
    expect(narrowed).toContain('(literal "/dev/tty")')
    expect(narrowed).not.toContain('(literal "/dev/null")')
    expect(narrowed).not.toContain('(subpath "/dev")')
  })

  it('escapes SBPL strings and shell single quotes', () => {
    const profile = buildSandboxProfile(['/pro"j\\x'])
    expect(profile).toContain('(subpath "/pro\\"j\\\\x")')
    expect(shellQuote("a'b")).toBe("'a'\\''b'")
    expect(shellQuote('plain')).toBe("'plain'")
  })
})

describe('write-scope detection', () => {
  itPosix('extracts absolute paths, expands ~, and ignores relative paths', () => {
    expect(extractAbsoluteCandidates('rm /project/a.png', '/project')).toEqual(['/project/a.png'])
    expect(extractAbsoluteCandidates('touch ~/Downloads/x.png', '/project')).toEqual([
      join(homedir(), 'Downloads/x.png'),
    ])
    expect(extractAbsoluteCandidates('node s.js --out=/tmp/r.json', '/project')).toEqual([
      '/tmp/r.json',
    ])
    expect(extractAbsoluteCandidates('cat relative/file && echo done', '/project')).toEqual([])
  })

  it('separates write intent from read-only use', () => {
    expect(commandWritesTo('rm /a/b.png', '/a/b.png')).toBe(true)
    expect(commandWritesTo('echo x > /a/b.txt', '/a/b.txt')).toBe(true)
    expect(commandWritesTo('echo x >> /a/b.txt', '/a/b.txt')).toBe(true)
    expect(commandWritesTo('ls /a', '/a')).toBe(false)
    expect(commandWritesTo('cat /a/b.txt', '/a/b.txt')).toBe(false)
    expect(commandWritesTo('grep needle /a/b.txt', '/a/b.txt')).toBe(false)
  })

  it('skips wrappers, flags and assignments when reading the command word', () => {
    expect(primaryCommandWord('rm -f /a')).toBe('rm')
    expect(primaryCommandWord('sudo rm -f /a')).toBe('rm')
    expect(primaryCommandWord('env FOO=1 rm /a')).toBe('rm')
    expect(primaryCommandWord('/bin/rm /a')).toBe('rm')
  })

  it('probes the containing directory for a file target', () => {
    const dir = mkdtempSync(join(process.cwd(), '.nioma-probe-'))
    try {
      const file = join(dir, 'file.txt')
      mkdirSync(join(dir, 'nested'))
      expect(writeProbeTarget(dir)).toBe(dir)
      expect(writeProbeTarget(join(dir, 'nested'))).toBe(join(dir, 'nested'))
      expect(writeProbeTarget(file)).toBe(dir)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('probes an existing file itself before its directory', () => {
    const dir = mkdtempSync(join(process.cwd(), '.nioma-probe-'))
    try {
      const file = join(dir, 'file.txt')
      mkdirSync(join(dir, 'nested'))
      writeFileSync(file, 'x')
      expect(writeProbeCandidates(file)).toEqual([file, dir])
      expect(writeProbeCandidates(join(dir, 'nested'))).toEqual([join(dir, 'nested')])
      expect(writeProbeCandidates(join(dir, 'missing.txt'))).toEqual([dir])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  itPosix('treats the device tree, home and system trees as protected write roots', () => {
    expect(isProtectedWriteRoot('/dev')).toBe(true)
    expect(isProtectedWriteRoot('/etc')).toBe(true)
    expect(isProtectedWriteRoot('/private/var')).toBe(true)
    expect(isProtectedWriteRoot(homedir())).toBe(true)
    expect(isProtectedWriteRoot(join(homedir(), 'Downloads'))).toBe(false)
  })

  itPosix('recognizes device nodes', () => {
    expect(isDeviceNode('/dev/null')).toBe(true)
    expect(isDeviceNode(process.execPath)).toBe(false)
  })

  it.skipIf(process.platform !== 'darwin')(
    'flags writes outside the granted root under real seatbelt',
    () => {
      // Not tmpdir(): 虽然共享 /private/var/folders 已不再放开，这里仍用项目外的
      // 独立目录验证未授权写入：任何不在强制写根内的目录都必须被拒绝，
      // 否则临时路径的写权限会掩盖拒绝。
      const granted = mkdtempSync(join(process.cwd(), '.nioma-grant-'))
      const outside = mkdtempSync(join(process.cwd(), '.nioma-outside-'))
      try {
        const command = `rm ${join(outside, 'target.png')}`
        const blocked = findBlockedWriteScopes(command, granted, [granted], [granted])
        expect(blocked).toHaveLength(1)
        expect(blocked[0]?.root).toBe(outside)
        expect(blocked[0]?.blocked).toEqual([join(outside, 'target.png')])

        // A command that only reads the same path needs no grant.
        expect(findBlockedWriteScopes(`ls ${outside}`, granted, [granted], [granted])).toEqual([])
        // A write inside the granted root needs no grant either.
        expect(
          findBlockedWriteScopes(`rm ${join(granted, 'a.png')}`, granted, [granted], [granted]),
        ).toEqual([])
      } finally {
        rmSync(granted, { recursive: true, force: true })
        rmSync(outside, { recursive: true, force: true })
      }
    },
  )

  itPosix('asks for a delete of an existing file outside the granted root', () => {
    const granted = mkdtempSync(join(process.cwd(), '.nioma-grant-'))
    const outside = mkdtempSync(join(process.cwd(), '.nioma-outside-'))
    const target = join(outside, 'existing.png')
    writeFileSync(target, 'x')
    try {
      // 文件已存在时 access(W_OK) 可能仍为真；删除命令必须按父目录探测，
      // 否则沙箱会在执行时才报 Operation not permitted。
      const blocked = findBlockedWriteScopes(`rm ${target}`, granted, [granted], [granted])
      expect(blocked).toHaveLength(1)
      expect(blocked[0]?.root).toBe(outside)
      expect(blocked[0]?.blocked).toEqual([target])

      // 同一路径改用只读命令不触发
      expect(findBlockedWriteScopes(`ls ${target}`, granted, [granted], [granted])).toEqual([])
    } finally {
      rmSync(granted, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'darwin')(
    'never asks about a device sink a redirect names',
    () => {
      // The report that started this: a read-only diagnostic writing 2>/dev/null
      // was read as "wants to write the /dev directory".
      const granted = mkdtempSync(join(process.cwd(), '.nioma-grant-'))
      try {
        const diagnostic =
          'sysctl -n hw.ncpu hw.memsize 2>/dev/null; echo "---"; sw_vers 2>/dev/null | head -3'
        expect(findBlockedWriteScopes(diagnostic, granted, [granted], [granted])).toEqual([])
        expect(findBlockedWriteScopes('echo x > /dev/null', granted, [granted], [granted])).toEqual(
          [],
        )
        expect(findBlockedWriteScopes('echo x > /dev/null 2>&1', granted, [granted], [granted])).toEqual(
          [],
        )
      } finally {
        rmSync(granted, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform !== 'darwin')(
    'narrows a protected write root to the exact files it names',
    () => {
      const granted = mkdtempSync(join(process.cwd(), '.nioma-grant-'))
      const outside = mkdtempSync(join(process.cwd(), '.nioma-outside-'))
      try {
        // Writing one file straight into $HOME must not grant the whole home.
        const target = join(homedir(), '.nioma-protected-scope')
        const scope = findBlockedWriteScopes(`echo x > ${target}`, granted, [granted], [granted])[0]
        expect(scope?.root).toBe(homedir())
        expect(scope?.literalsOnly).toBe(true)
        expect(scope?.blocked).toEqual([target])

        // A directory deep in the tree is still granted as a directory.
        const dirScope = findBlockedWriteScopes(
          `rm ${join(outside, 'x.png')}`,
          granted,
          [granted],
          [granted],
        )[0]
        expect(dirScope?.root).toBe(outside)
        expect(dirScope?.literalsOnly).toBeUndefined()
      } finally {
        rmSync(granted, { recursive: true, force: true })
        rmSync(outside, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform !== 'darwin')(
    'refuses to make a device node an approvable write scope',
    () => {
      const granted = mkdtempSync(join(process.cwd(), '.nioma-grant-'))
      try {
        const scope = findBlockedWriteScopes('printf x > /dev/tty', granted, [granted], [granted])[0]
        expect(scope?.unapprovable).toBe('设备节点不能授权写入：/dev/tty')
        expect(scope?.literalsOnly).toBeUndefined()
      } finally {
        rmSync(granted, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform !== 'darwin')(
    'sees an approved literal file as writable on the next probe',
    () => {
      const granted = mkdtempSync(join(process.cwd(), '.nioma-grant-'))
      try {
        // This is what lets the escalation loop finish after one approval
        // instead of re-asking for the same /dev path every round.
        expect(probeWritableInSandbox(['/dev/tty'], [granted], ['/dev/tty']).has('/dev/tty')).toBe(
          true,
        )
        expect(probeWritableInSandbox(['/dev/tty'], [granted], []).has('/dev/tty')).toBe(false)
      } finally {
        rmSync(granted, { recursive: true, force: true })
      }
    },
  )
})

describe('write-scope approval', () => {
  // 沙箱外写入只在 macOS 生效；其他平台走 PWD guard，不会触发写入授权。
  function outsideDir(): string {
    // 刻意放在仓库目录下：`/var/folders` 是 profile 默认放行的临时区，
    // 放在那里的话“需要授权”这个前提根本不成立。
    return mkdtempSync(join(process.cwd(), '.nioma-outside-'))
  }

  function governanceFor(
    outside: string,
    answer: 'session' | 'deny',
    audit: string[],
  ): Parameters<typeof createGrantedBashTool>[2] {
    return {
      sessionId: 's1',
      runId: 'r1',
      registry: new ProcessRegistry(join(outside, 'registry', 's1.tsv')),
      approve: async () => ({ decision: answer, source: 'user' }),
      audit: (entry) => audit.push(entry.decision),
    }
  }

  it.skipIf(process.platform !== 'darwin')(
    'runs the command when the user grants the directory for this session',
    async () => {
      tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
      const outside = outsideDir()
      const decisions: string[] = []
      try {
        const tool = createGrantedBashTool(
          grants(tempDir),
          pi,
          governanceFor(outside, 'session', decisions),
        )

        await tool.execute(
          't1',
          { command: `touch ${outside}/made.txt` },
          undefined,
          undefined,
          undefined as never,
        )

        expect(existsSync(join(outside, 'made.txt'))).toBe(true)
        // 授权本身也要留痕，否则放宽文件访问范围会完全没有记录。
        expect(decisions).toContain('approved-session')
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    },
  )

  it.skipIf(process.platform !== 'darwin')(
    'keeps the command blocked and reports the denial when the user declines',
    async () => {
      tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
      const outside = outsideDir()
      const decisions: string[] = []
      try {
        const tool = createGrantedBashTool(
          grants(tempDir),
          pi,
          governanceFor(outside, 'deny', decisions),
        )

        await expect(
          tool.execute(
            't1',
            { command: `touch ${outside}/made.txt` },
            undefined,
            undefined,
            undefined as never,
          ),
        ).rejects.toThrow('USER_DENIED')

        expect(existsSync(join(outside, 'made.txt'))).toBe(false)
        expect(decisions).toContain('denied-user')
      } finally {
        rmSync(outside, { recursive: true, force: true })
      }
    },
  )
})

/**
 * 面板镜像：命令头与输出都从真实执行链路旁挂出来，
 * 保证人看到的与模型拿到的是同一份数据。
 */
describe('granted bash display mirror', () => {
  itPosix('reports the command before running and streams its output', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const commands: string[] = []
    const chunks: string[] = []
    const tool = createGrantedBashTool(grants(tempDir), pi, {
      sessionId: 's1',
      runId: 'r1',
      registry: new ProcessRegistry(join(tempDir, 'registry.tsv')),
      approve: async () => ({ decision: 'deny', source: 'user' }),
      onCommandStart: (command) => {
        const id = `cmd-${commands.length}`
        commands.push(`${id}:${command}`)
        return id
      },
      onCommandOutput: (chunk, commandId) => chunks.push(`${commandId}:${chunk}`),
    })

    await tool.execute(
      't1',
      { command: 'echo hello-mirror' },
      undefined,
      undefined,
      undefined as never,
    )

    expect(commands).toEqual(['cmd-0:echo hello-mirror'])
    expect(chunks.join('')).toContain('cmd-0:hello-mirror')
  })

  itPosix('pairs each interleaved execution with its own command id', async () => {
    // 后台作业挂起时前台命令交错执行：结束事件必须拿着各自 start 返回的 id，
    // 否则后台作业被外部停止后，它的记录会永远停在「执行中」。
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    let seq = 0
    const started: string[] = []
    const ended: Array<{ id: string; exitCode: number | null } | undefined> = []
    const tool = createGrantedBashTool(grants(tempDir), pi, {
      sessionId: 's1',
      runId: 'r1',
      registry: new ProcessRegistry(join(tempDir, 'registry.tsv')),
      approve: async () => ({ decision: 'deny', source: 'user' }),
      onCommandStart: (command) => {
        const id = `cmd-${seq}`
        seq += 1
        started.push(`${id}:${command}`)
        return id
      },
      onCommandEnd: (info, commandId) => {
        ended.push(commandId ? { id: commandId, exitCode: info.exitCode } : undefined)
      },
    })

    // 不等第一条结束就启动第二条：模拟后台作业与前台命令交错。
    const first = tool.execute(
      't1',
      { command: 'sleep 0.3 && echo first-done' },
      undefined,
      undefined,
      undefined as never,
    )
    const second = tool.execute(
      't2',
      { command: 'echo second-done' },
      undefined,
      undefined,
      undefined as never,
    )
    await Promise.all([first, second])

    expect(started).toHaveLength(2)
    expect(ended).toHaveLength(2)
    expect(ended.every((item) => item !== undefined)).toBe(true)
    expect(new Set(ended.map((item) => item?.id))).toEqual(
      new Set(started.map((item) => item?.split(':')[0])),
    )
  })

  itPosix('keeps working when no mirror listener is attached', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir), pi, {
      sessionId: 's1',
      runId: 'r1',
      registry: new ProcessRegistry(join(tempDir, 'registry.tsv')),
      approve: async () => ({ decision: 'deny', source: 'user' }),
    })

    const result = await tool.execute(
      't1',
      { command: 'echo no-mirror' },
      undefined,
      undefined,
      undefined as never,
    )

    expect(JSON.stringify(result.content)).toContain('no-mirror')
  })
})

/**
 * 命令白名单：独立验收子会话只该跑计划申报过的那几条命令。它比风险评估更严，
 * 且必须先于风险评估——清单外的命令连「要不要审批」都不该问。
 */
describe('granted bash command allowlist', () => {
  itPosix('runs a command that is on the list', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi, undefined, ['echo verified'])

    const result = await tool.execute('t1', { command: 'echo verified' }, undefined, undefined, undefined as never)
    expect(JSON.stringify(result.content)).toContain('verified')
  })

  itPosix('refuses a command that is not on the list', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi, undefined, ['bun run test'])

    await expect(
      tool.execute('t1', { command: 'echo something-else' }, undefined, undefined, undefined as never),
    ).rejects.toThrow('BLOCKED_COMMAND')
  })

  itPosix('refuses an equivalent-looking command with extra arguments', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi, undefined, ['bun run test'])

    // 加参数、换写法都不算「同一条命令」：否则白名单等于没设。
    await expect(
      tool.execute('t1', { command: 'bun run test --watch' }, undefined, undefined, undefined as never),
    ).rejects.toThrow('BLOCKED_COMMAND')
  })

  itPosix('treats whitespace differences as the same command', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    const tool = createGrantedBashTool(grants(tempDir!), pi, undefined, ['echo   hello'])

    const result = await tool.execute('t1', { command: '  echo hello  ' }, undefined, undefined, undefined as never)
    expect(JSON.stringify(result.content)).toContain('hello')
  })

  itPosix('still blocks a listed command that is itself destructive', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    // 白名单是收窄，不是豁免：清单里写了危险命令也照样拦。
    const tool = createGrantedBashTool(grants(tempDir!), pi, undefined, ['rm -rf /'])

    await expect(
      tool.execute('t1', { command: 'rm -rf /' }, undefined, undefined, undefined as never),
    ).rejects.toThrow()
  })

  itPosix('does not restrict anything when the list is empty or absent', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-bash-'))
    for (const list of [undefined, [] as string[]]) {
      const tool = createGrantedBashTool(grants(tempDir!), pi, undefined, list)
      const result = await tool.execute('t1', { command: 'echo unrestricted' }, undefined, undefined, undefined as never)
      expect(JSON.stringify(result.content)).toContain('unrestricted')
    }
  })
})

itPosix('验证命令截取输出时保留失败码，普通管道不受影响', () => {
  for (const command of [
    'tsc --noEmit 2>&1 | head -20',
    'cd . && tsc --noEmit | tail -n 10',
    'echo start\ntsc --noEmit | head',
  ]) {
    const script = 'tsc() { echo bad; return 2; }\n' + preserveCheckExit(command)
    expect(spawnSync('/bin/bash', ['-c', script]).status).toBe(2)
  }
  const original = '/opt/homebrew/bin/bunx tsc --noEmit -p tsconfig.json 2>&1 | head -20'
  expect(preserveCheckExit(original)).toContain('set -o pipefail')
  for (const command of ['grep x a | head', 'echo "tsc | head"', 'tsc --noEmit', 'cat <<EOF\ntsc | head\nEOF']) {
    expect(preserveCheckExit(command)).toBe(command)
  }
})
