import { spawn } from 'node:child_process'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  cleanProcessRegistries,
  ProcessRegistry,
  processRegistrationPrelude,
  processRegistryPath,
} from './process-registry'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function makeRegistry(): ProcessRegistry {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-procreg-'))
  return new ProcessRegistry(processRegistryPath(tempDir, 'session/with spaces'))
}

function appendStart(registry: ProcessRegistry, pid: number, pgid: number, label: string): void {
  // Mirror the shell prelude format exactly.
  const encoded = Buffer.from(label, 'utf8').toString('base64')
  writeFileSync(
    join(tempDir as string, 'session_with_spaces.tsv'),
    `start\t${pid}\t${pgid}\t${Date.now()}\t${encoded}\n`,
    { flag: 'a' },
  )
}

describe('ProcessRegistry', () => {
  // README 已声明当前仅支持 macOS：该用例需要真实 bash 与 POSIX 进程组，
  // Windows 上跳过而不是伪装通过。
  it.skipIf(process.platform === 'win32')('tracks only live groups and resolves labels', async () => {
    const registry = makeRegistry()
    const child = spawn('bash', ['-c', 'sleep 30'], {
      detached: true,
      stdio: 'ignore',
    })
    const pid = child.pid
    expect(pid).toBeTypeOf('number')

    appendStart(registry, pid as number, pid as number, 'npm run dev')

    const entries = registry.list()
    expect(entries.some((entry) => entry.pgid === pid)).toBe(true)
    const entry = entries.find((item) => item.pgid === pid)
    expect(entry?.label).toBe('npm run dev')
    expect(registry.ownedPgids()).toContain(pid)
    expect(registry.isOwnedPid(pid as number)).toBe(true)

    expect(registry.killOwnedGroup(pid as number, 'SIGTERM')).toBe(true)
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))

    expect(registry.list().some((item) => item.pgid === pid)).toBe(false)
  })

  it('drops stale entries whose process group is gone', () => {
    const registry = makeRegistry()
    appendStart(registry, 999_999, 999_999, 'dead shell')

    expect(registry.list()).toEqual([])
    expect(registry.ownedPgids()).toEqual([])
  })

  it('refuses to signal groups it does not own', () => {
    const registry = makeRegistry()
    expect(registry.killOwnedGroup(999_999, 'SIGTERM')).toBe(false)
  })

  it('never reports the runtime process group as owned', () => {
    const registry = makeRegistry()
    const ownPid = process.pid
    appendStart(registry, ownPid, ownPid, 'self')
    expect(registry.ownedPgids()).not.toContain(ownPid)
  })
})

describe('process registry housekeeping', () => {
  it('removes registry files older than the retention window', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-procreg-clean-'))
    const old = join(tempDir, 'old.tsv')
    const fresh = join(tempDir, 'fresh.tsv')
    writeFileSync(old, 'start\t1\t2\t3\t\n')
    writeFileSync(fresh, 'start\t1\t2\t3\t\n')

    const past = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000)
    utimesSync(old, past, past)

    const removed = cleanProcessRegistries(tempDir, 7 * 24 * 60 * 60 * 1000)
    expect(removed).toBe(1)
    expect(readdirSync(tempDir)).toEqual(['fresh.tsv'])
  })
})

it('only suppresses signal exits for the invocation stopped from the toolbar', () => {
  const registry = makeRegistry()
  const reader = new ProcessRegistry(registry.path)
  registry.markServiceStop('a', true)
  expect(reader.isServiceStopExit('a', 143)).toBe(true)
  expect(reader.isServiceStopExit('a', 137)).toBe(true)
  expect(reader.isServiceStopExit('a', null)).toBe(true)
  expect(reader.isServiceStopExit('a', 1)).toBe(false)
  expect(reader.isServiceStopExit('b', 143)).toBe(false)
  registry.markServiceStop('a', false)
  expect(reader.isServiceStopExit('a', 143)).toBe(false)
})

describe('processRegistrationPrelude', () => {
  it.skipIf(process.platform === 'win32')('records the shell pid and process group', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-procreg-prelude-'))
    const registryPath = join(tempDir, 'pid.tsv')
    const script = `${processRegistrationPrelude(registryPath, 'echo hi', 'invocation')}\necho ok`
    const child = spawn('bash', ['-c', script], { detached: true, stdio: 'ignore' })
    await new Promise<void>((resolve) => child.once('exit', () => resolve()))

    const registry = new ProcessRegistry(registryPath)
    // The shell exits immediately, so its group is gone; the file must still
    // contain a well-formed registration line written before the command ran.
    const text = readFileSync(registryPath, 'utf8')
    expect(text.endsWith('\tinvocation\n')).toBe(true)
    expect(text).toMatch(/^start\t\d+\t\d+\t\d+\t/)
    expect(registry.list()).toEqual([])
  })
})