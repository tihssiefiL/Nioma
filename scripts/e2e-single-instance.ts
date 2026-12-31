/**
 * 第三轮 P1：按数据目录隔离的单实例保护 Electron 集成验证。
 *
 * 覆盖：
 * 1. 同一数据目录连续启动：第二实例退出，已有窗口从隐藏/最小化状态被唤醒；
 * 2. 同一数据目录并发启动：只有一个主实例存活；
 * 3. 第二实例在退出前不执行凭据迁移 / 密钥生成 / 数据库写入；
 * 4. 主实例被强杀（崩溃）后可在同一数据目录重新启动（无永久失效锁）；
 * 5. 同一物理数据目录的符号链接别名共用同一把锁（第二实例退出、窗口唤醒、无重复初始化）；
 * 6. 不同数据目录可同时启动，各自持有独立锁与密钥文件。
 *
 * 不读取真实用户目录与真实 API Key：使用隔离 NIOMA_HOME 与占位渠道，
 * 使用 --use-mock-keychain 避免自动化触发系统钥匙串授权弹窗。
 * 默认用开发构建 out/main/index.js；追加 `-- --exe <Nioma.app/Contents/MacOS/Nioma>`
 * 可在打包产物上运行同一组场景。
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createCipheriv, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright'
import { prepareHarness, type Harness } from './lib/e2e-harness'
import { resolveElectronUserDataDir } from '../apps/desktop/src/main/config-paths'

const require = createRequire(import.meta.url)
const electronBinary = require('electron') as unknown as string
const ENTRY = resolve('apps/desktop/out/main/index.js')
const MOCK_KEYCHAIN = '--use-mock-keychain'
// 可选：用打包产物可执行文件运行同一组多实例场景（--exe /path/Nioma.app/Contents/MacOS/Nioma）。
const exeFlagIndex = process.argv.indexOf('--exe')
const packagedExe =
  exeFlagIndex >= 0 && process.argv[exeFlagIndex + 1]
    ? resolve(process.argv[exeFlagIndex + 1]!)
    : undefined

// 单实例用例需要真实显示、最小化和唤起窗口。
process.env.NIOMA_E2E_BACKGROUND = '0'

function electronLaunchOptions(env: Record<string, string>): Parameters<typeof electron.launch>[0] {
  return packagedExe
    ? { executablePath: packagedExe, args: [MOCK_KEYCHAIN], env }
    : { args: [ENTRY, MOCK_KEYCHAIN], env }
}

function instanceExecutableAndArgs(): { command: string; args: string[] } {
  return packagedExe
    ? { command: packagedExe, args: [MOCK_KEYCHAIN] }
    : { command: electronBinary, args: [ENTRY, MOCK_KEYCHAIN] }
}

interface CheckResult {
  name: string
  ok: boolean
  detail: Record<string, unknown>
}

const results: CheckResult[] = []
const userDataDirs = new Set<string>()
const childCleanup: ChildProcess[] = []

function record(name: string, ok: boolean, detail: Record<string, unknown>): void {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name} ${JSON.stringify(detail)}`)
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await sleep(50)
  }
  throw new Error(`超时等待：${label}`)
}

function appDataDir(): string {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support')
  if (process.platform === 'win32') return process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming')
  return process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
}

function trackUserData(home: string): void {
  const dir = resolveElectronUserDataDir(appDataDir(), home)
  userDataDirs.add(dir)
}

function launchPrimary(env: Record<string, string>, home: string): Promise<{ app: ElectronApplication; page: Page }> {
  trackUserData(home)
  return electron.launch(electronLaunchOptions(env)).then(async (app) => {
    const page = await app.firstWindow()
    await page.waitForLoadState('domcontentloaded')
    await page.getByText('文件与命令工具已启用').waitFor({ timeout: 30_000 })
    return { app, page }
  })
}

interface Spawned {
  child: ChildProcess
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null; durationMs: number }>
  stderr: () => string
  stdout: () => string
}

function spawnInstance(env: Record<string, string>, home: string): Spawned {
  trackUserData(home)
  const started = Date.now()
  let stdout = ''
  let stderr = ''
  const target = instanceExecutableAndArgs()
  const child = spawn(target.command, target.args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  childCleanup.push(child)
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString()
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString()
  })
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null; durationMs: number }>(
    (resolveExit) => {
      child.once('exit', (code, signal) => {
        resolveExit({ code, signal, durationMs: Date.now() - started })
      })
    },
  )
  return { child, exit, stderr: () => stderr, stdout: () => stdout }
}

function legacyEncrypt(key: Buffer, plain: string): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const encrypted = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return [
    'v1',
    iv.toString('base64'),
    cipher.getAuthTag().toString('base64'),
    encrypted.toString('base64'),
  ].join('.')
}

function seedLegacyCredentials(home: string, values: Record<string, string>): void {
  mkdirSync(home, { recursive: true })
  const key = randomBytes(32)
  writeFileSync(join(home, 'master.key'), key)
  const payloads: Record<string, string> = {}
  for (const [id, value] of Object.entries(values)) payloads[id] = legacyEncrypt(key, value)
  writeFileSync(join(home, 'secrets.json'), JSON.stringify(payloads, null, 2))
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

function credentialSnapshot(home: string): Record<string, string | null> {
  const files = ['master.key', 'secrets.json', 'secret-keys.json', 'secrets.state.json', 'secrets.v2.json', 'secrets.migration.json']
  return Object.fromEntries(
    files.map((file) => [file, existsSync(join(home, file)) ? readFileSync(join(home, file), 'utf8') : null]),
  )
}

function windowState(app: ElectronApplication): Promise<{ count: number; visible: boolean; minimized: boolean; focused: boolean }> {
  return app.evaluate(({ BrowserWindow, app: electronApp }) => {
    const windows = BrowserWindow.getAllWindows()
    const win = windows[0]
    return {
      count: windows.length,
      visible: win ? win.isVisible() : false,
      minimized: win ? win.isMinimized() : false,
      focused: win ? win.isFocused() : false,
      userData: electronApp.getPath('userData'),
    } as { count: number; visible: boolean; minimized: boolean; focused: boolean }
  }) as Promise<{ count: number; visible: boolean; minimized: boolean; focused: boolean }>
}

async function closePrimary(app: ElectronApplication): Promise<void> {
  try {
    await app.close()
  } catch {
    // 已退出/强杀的实例 close 可能抛错，忽略。
  }
}

async function scenarioSequentialWakeAndNoSecondWrites(): Promise<void> {
  const harness: Harness = prepareHarness({ prefix: 'single-seq', noCredentials: true })
  const values = { 'ch-1': 'sk-legacy-1', 'plugin.demo.token': 'tok-legacy' }
  seedLegacyCredentials(harness.home, values)
  let app: ElectronApplication | undefined
  try {
    const launched = await launchPrimary(harness.env, harness.home)
    app = launched.app
    // 主实例启动后完成旧版凭据迁移：旧文件清理、新版元数据一致。
    assert(!existsSync(join(harness.home, 'master.key')), '主实例应完成迁移并清理 master.key')
    assert(!existsSync(join(harness.home, 'secrets.json')), '主实例应完成迁移并清理 secrets.json')
    const registry = readJson(join(harness.home, 'secret-keys.json'))
    const keys = registry.keys as Record<string, Record<string, unknown>>
    assert(keys.credentials !== undefined, 'secret-keys.json 应含 credentials 密钥')
    const pointer = readJson(join(harness.home, 'secrets.state.json'))
    assert(pointer.keyId === keys.credentials.keyId, '版本指针 keyId 应与注册表一致')
    const data = readJson(join(harness.home, 'secrets.v2.json'))
    const entries = data.entries as Record<string, string>
    assert(Object.keys(entries).length === 2, '迁移后应有两条凭据')
    const migration = readJson(join(harness.home, 'secrets.migration.json'))
    assert(migration.state === 'committed', '迁移状态应为 committed')
    const migratedSnapshot = credentialSnapshot(harness.home)

    // 第二实例启动前，在数据目录放入「看起来需要迁移」的旧版文件；若第二实例
    // 执行了 CredentialStore，就会改写/清理这些文件。第二实例必须在初始化前退出。
    seedLegacyCredentials(harness.home, { 'ch-second': 'sk-must-not-run' })
    const beforeSecond = credentialSnapshot(harness.home)
    const spawned = spawnInstance(harness.env, harness.home)
    const exited = await Promise.race([
      spawned.exit,
      sleep(15_000).then(() => {
        throw new Error('第二实例 15s 内未退出')
      }),
    ])
    assert(exited.code === 0, `第二实例应以 0 退出，实际 code=${exited.code} signal=${exited.signal}`)
    await sleep(300)
    assert(existsSync(join(harness.home, 'master.key')), '第二实例不得迁移/清理旧版 master.key')
    assert(existsSync(join(harness.home, 'secrets.json')), '第二实例不得迁移/清理旧版 secrets.json')
    assert(
      JSON.stringify(credentialSnapshot(harness.home)) === JSON.stringify(beforeSecond),
      '第二实例退出前不得改写凭据文件',
    )
    console.log(`INFO second-exit code=${exited.code} durationMs=${exited.durationMs} stderr=${JSON.stringify(spawned.stderr().slice(0, 500))}`)
    // 主实例的凭据视图与文件不被第二实例干扰；清理注入的旧版文件后恢复快照对比。
    const afterSecond = credentialSnapshot(harness.home)
    for (const file of ['master.key', 'secrets.json']) {
      if (afterSecond[file] !== null) rmSync(join(harness.home, file), { force: true })
    }
    const restored = credentialSnapshot(harness.home)
    assert(
      JSON.stringify({ ...restored, 'master.key': null, 'secrets.json': null }) ===
        JSON.stringify({ ...migratedSnapshot, 'master.key': null, 'secrets.json': null }),
      '主实例凭据文件应保持不变',
    )
    const stateAfter = await windowState(app)
    assert(stateAfter.count === 1, '主实例应只有一个窗口')

    // 隐藏状态唤醒
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.hide()
    })
    await waitUntil(async () => !(await windowState(app!)).visible, 5000, '窗口隐藏')
    const spawnedHide = spawnInstance(harness.env, harness.home)
    const hideExit = await spawnedHide.exit
    assert(hideExit.code === 0, `隐藏状态第二次启动应退出 0，实际 ${hideExit.code}`)
    await waitUntil(async () => {
      const state = await windowState(app!)
      return state.visible && !state.minimized
    }, 8000, '隐藏窗口被唤醒显示')
    const awakeFromHide = await windowState(app)
    assert(awakeFromHide.count === 1, '唤醒后仍只有一个窗口')

    // 最小化状态唤醒
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.minimize()
    })
    await waitUntil(async () => (await windowState(app!)).minimized, 8000, '窗口最小化')
    const spawnedMin = spawnInstance(harness.env, harness.home)
    const minExit = await spawnedMin.exit
    assert(minExit.code === 0, `最小化状态第二次启动应退出 0，实际 ${minExit.code}`)
    await waitUntil(async () => {
      const state = await windowState(app!)
      return state.visible && !state.minimized
    }, 8000, '最小化窗口被恢复显示')
    const awakeFromMin = await windowState(app)
    assert(awakeFromMin.count === 1, '恢复后仍只有一个窗口')
    assert(awakeFromMin.visible && !awakeFromMin.minimized, '窗口应可见且不再最小化')

    // 清理注入的旧版文件，保证主实例退出前目录状态干净。
    rmSync(join(harness.home, 'master.key'), { force: true })
    rmSync(join(harness.home, 'secrets.json'), { force: true })
    record('same-dir-sequential-wake-and-no-second-writes', true, {
      secondExitCode: exited.code,
      secondDurationMs: exited.durationMs,
      hideExitCode: hideExit.code,
      minimizeExitCode: minExit.code,
      wakeFromHide: awakeFromHide,
      wakeFromMinimize: awakeFromMin,
    })
  } finally {
    if (app) await closePrimary(app)
    harness.cleanup()
  }
}

async function scenarioConcurrentSameDir(): Promise<void> {
  const harness: Harness = prepareHarness({ prefix: 'single-concurrent', noCredentials: true })
  seedLegacyCredentials(harness.home, { 'ch-1': 'sk-legacy-1', 'ch-2': 'sk-legacy-2' })
  const a = spawnInstance(harness.env, harness.home)
  const b = spawnInstance(harness.env, harness.home)
  try {
    // 等待两者之一退出；另一个保持存活。
    const deadline = Date.now() + 25_000
    let exitedCount = 0
    while (Date.now() < deadline) {
      const aExited = a.child.exitCode !== null || a.child.signalCode !== null
      const bExited = b.child.exitCode !== null || b.child.signalCode !== null
      exitedCount = Number(aExited) + Number(bExited)
      if (exitedCount >= 1) break
      await sleep(100)
    }
    assert(exitedCount === 1, `并发启动同一数据目录应恰好一个实例退出，实际退出数=${exitedCount}`)
    await sleep(800)
    const aExited = a.child.exitCode !== null || a.child.signalCode !== null
    const bExited = b.child.exitCode !== null || b.child.signalCode !== null
    assert(Number(aExited) + Number(bExited) === 1, '只能有一个实例退出，另一个必须继续运行')
    const loser = aExited ? a : b
    const winner = aExited ? b : a
    const loserExit = await loser.exit
    assert(loserExit.code === 0, `退出实例应为正常退出，实际 code=${loserExit.code} signal=${loserExit.signal}`)
    assert(winner.child.exitCode === null && winner.child.signalCode === null, '存活实例应仍在运行')

    // 存活实例完成唯一一次旧版迁移，密钥/密文/指针一致。
    await waitUntil(
      () =>
        existsSync(join(harness.home, 'secrets.v2.json')) &&
        existsSync(join(harness.home, 'secret-keys.json')) &&
        existsSync(join(harness.home, 'secrets.state.json')) &&
        !existsSync(join(harness.home, 'master.key')) &&
        !existsSync(join(harness.home, 'secrets.json')),
      25_000,
      '并发存活的实例完成旧版迁移',
    )
    const registry = readJson(join(harness.home, 'secret-keys.json'))
    const keys = registry.keys as Record<string, Record<string, unknown>>
    const credentialKeys = Object.entries(keys).filter(([key]) => key === 'credentials')
    assert(credentialKeys.length === 1, '应只有一个 credentials 密钥条目')
    const pointer = readJson(join(harness.home, 'secrets.state.json'))
    const data = readJson(join(harness.home, 'secrets.v2.json'))
    assert(pointer.keyId === keys.credentials!.keyId, '指针 keyId 应与注册表一致')
    assert(data.keyId === keys.credentials!.keyId, '密文 keyId 应与注册表一致')
    assert(Object.keys(data.entries as Record<string, string>).length === 2, '应保留两条旧版凭据')
    const migration = readJson(join(harness.home, 'secrets.migration.json'))
    assert(migration.state === 'committed', '迁移状态应为 committed')

    winner.child.kill('SIGKILL')
    await winner.exit
    record('same-dir-concurrent-single-winner', true, {
      loserExitCode: loserExit.code,
      loserDurationMs: loserExit.durationMs,
      winnerPid: winner.child.pid,
    })
  } finally {
    try {
      a.child.kill('SIGKILL')
      b.child.kill('SIGKILL')
    } catch {
      // ignore
    }
    harness.cleanup()
  }
}

async function scenarioCrashRecovery(): Promise<void> {
  const harness: Harness = prepareHarness({ prefix: 'single-crash', noCredentials: true })
  let app: ElectronApplication | undefined
  let relaunched: ElectronApplication | undefined
  try {
    const first = await launchPrimary(harness.env, harness.home)
    app = first.app
    const pid = first.app.process().pid
    assert(typeof pid === 'number', '应能取得主实例 pid')
    // 强杀，模拟崩溃（不执行 will-quit / 正常清理）。
    first.app.process().kill('SIGKILL')
    await waitUntil(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }, 8000, '主实例进程被强杀退出')
    // 同一数据目录重新启动：不得被已失效的锁阻塞。
    const launched = await launchPrimary(harness.env, harness.home)
    relaunched = launched.app
    const state = await windowState(relaunched)
    assert(state.count === 1 && state.visible, '崩溃后重启应正常显示窗口')
    record('crash-then-restart-same-dir', true, { killedPid: pid, windowCount: state.count })
  } finally {
    if (app) await closePrimary(app)
    if (relaunched) await closePrimary(relaunched)
    harness.cleanup()
  }
}

/**
 * 符号链接别名（同一物理数据目录的不同路径）必须共用同一把单实例锁：
 * 实例 A 使用真实目录；实例 B 使用指向它的符号链接 NIOMA_HOME。
 */
async function scenarioSymlinkAliasSameDataDir(): Promise<void> {
  const harness: Harness = prepareHarness({ prefix: 'single-symlink', noCredentials: true })
  const aliasRoot = join(tmpdir(), `nioma-single-alias-${process.pid}-${Date.now()}`)
  mkdirSync(aliasRoot, { recursive: true })
  const aliasHome = join(aliasRoot, 'home-link')
  symlinkSync(harness.home, aliasHome, process.platform === 'win32' ? 'junction' : 'dir')
  const aliasEnv = { ...harness.env, NIOMA_HOME: aliasHome }
  seedLegacyCredentials(harness.home, { 'ch-1': 'sk-legacy-1', 'ch-2': 'sk-legacy-2' })
  let app: ElectronApplication | undefined
  try {
    trackUserData(aliasHome)
    const launched = await launchPrimary(harness.env, harness.home)
    app = launched.app
    assert(!existsSync(join(harness.home, 'master.key')), '主实例应完成旧版凭据迁移')
    assert(!existsSync(join(harness.home, 'secrets.json')), '主实例应完成旧版凭据迁移清理')
    const implUserData = resolveElectronUserDataDir(appDataDir(), harness.home)
    const aliasUserData = resolveElectronUserDataDir(appDataDir(), aliasHome)
    assert(implUserData === aliasUserData, '真实目录与符号链接别名必须映射同一 userData')
    const runtimeUserData = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
    assert(runtimeUserData === implUserData, '主实例 userData 应与真实目录映射一致')

    const registryBefore = readJson(join(harness.home, 'secret-keys.json'))
    const indexKeyBefore = JSON.stringify((registryBefore.keys as Record<string, unknown>).index)
    const projectsPath = join(harness.home, 'projects.json')
    const projectsBefore = readFileSync(projectsPath, 'utf8')
    const indexDbPath = join(harness.home, 'index', 'index.db')
    await waitUntil(() => existsSync(indexDbPath), 15_000, '主实例索引数据库创建')
    await sleep(300)
    const dbBefore = statSync(indexDbPath)
    const dbSnapshotBefore = { ino: dbBefore.ino, size: dbBefore.size, mtimeMs: dbBefore.mtimeMs }

    // 主实例就绪后放入「看起来需要迁移」的旧版文件：第二实例若错误获得独立锁
    // 并初始化业务服务，会在这里迁移/清理或生成新密钥。
    seedLegacyCredentials(harness.home, { 'alias-should-not-run': 'sk-alias-must-not-write' })
    const beforeSecond = credentialSnapshot(harness.home)

    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.hide()
    })
    await waitUntil(async () => !(await windowState(app!)).visible, 5000, '主实例窗口隐藏')

    const spawned = spawnInstance(aliasEnv, aliasHome)
    const exited = await Promise.race([
      spawned.exit,
      sleep(15_000).then(() => {
        throw new Error('符号链接别名的第二实例 15s 内未退出（可能获得了不同锁）')
      }),
    ])
    assert(
      exited.code === 0,
      `符号链接别名第二实例应以 0 退出，实际 code=${exited.code} signal=${exited.signal}`,
    )
    await waitUntil(async () => {
      const state = await windowState(app!)
      return state.visible && !state.minimized
    }, 8000, '主实例窗口被别名第二实例唤醒')
    await sleep(200)

    const stateAfter = await windowState(app!)
    assert(stateAfter.count === 1, '符号链接别名场景仍应只有一个窗口')
    assert(
      JSON.stringify(credentialSnapshot(harness.home)) === JSON.stringify(beforeSecond),
      '第二实例不得改写/迁移/清理任何凭据文件或生成新密钥',
    )
    assert(readFileSync(projectsPath, 'utf8') === projectsBefore, '第二实例不得重复初始化项目文件')
    const registryAfter = readJson(join(harness.home, 'secret-keys.json'))
    assert(
      JSON.stringify((registryAfter.keys as Record<string, unknown>).index) === indexKeyBefore,
      '第二实例不得覆盖/轮换索引密钥',
    )
    const dbAfter = statSync(indexDbPath)
    assert(
      dbAfter.ino === dbSnapshotBefore.ino &&
        dbAfter.size === dbSnapshotBefore.size &&
        dbAfter.mtimeMs === dbSnapshotBefore.mtimeMs,
      '第二实例不得打开/重整主实例的索引数据库',
    )
    record('symlink-alias-same-data-dir-single-writer', true, {
      secondExitCode: exited.code,
      secondDurationMs: exited.durationMs,
      realUserData: implUserData,
      aliasUserData,
      windowState: stateAfter,
      dbSize: dbSnapshotBefore.size,
    })
  } finally {
    if (app) await closePrimary(app)
    rmSync(aliasRoot, { recursive: true, force: true })
    harness.cleanup()
  }
}

async function scenarioDifferentDirs(): Promise<void> {
  const harnessA: Harness = prepareHarness({ prefix: 'single-dir-a', noCredentials: true })
  const harnessB: Harness = prepareHarness({ prefix: 'single-dir-b', noCredentials: true })
  let a: ElectronApplication | undefined
  let b: ElectronApplication | undefined
  try {
    const [launchedA, launchedB] = await Promise.all([
      launchPrimary(harnessA.env, harnessA.home),
      launchPrimary(harnessB.env, harnessB.home),
    ])
    a = launchedA.app
    b = launchedB.app
    const stateA = await windowState(a)
    const stateB = await windowState(b)
    const userDataA = await a.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
    const userDataB = await b.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
    assert(stateA.visible && stateB.visible, '两个不同数据目录实例都应正常显示')
    assert(userDataA !== userDataB, '不同数据目录必须使用不同 userData（单实例锁作用域）')
    record('different-data-dirs-concurrent', true, { userDataA, userDataB })
  } finally {
    if (a) await closePrimary(a)
    if (b) await closePrimary(b)
    harnessA.cleanup()
    harnessB.cleanup()
  }
}

/**
 * 模拟开发态 ~/.nioma-dev 与正式态 ~/.nioma 同时运行：使用伪造 HOME 目录，
 * 避免接触真实用户目录。
 */
async function scenarioDevAndProdHome(): Promise<void> {
  const fakeHome = join(tmpdir(), `nioma-fake-home-${Date.now()}`)
  mkdirSync(fakeHome, { recursive: true })
  const devHome = join(fakeHome, '.nioma-dev')
  const prodHome = join(fakeHome, '.nioma')
  const projectRoot = join(fakeHome, 'project')
  mkdirSync(projectRoot, { recursive: true })
  const now = Date.now()
  const seedConfig = (configDir: string): void => {
    mkdirSync(configDir, { recursive: true })
    writeFileSync(
      join(configDir, 'channels.json'),
      JSON.stringify([
        {
          id: 'placeholder-channel',
          provider: 'openai',
          label: '占位渠道',
          baseUrl: 'https://example.invalid/v1',
          models: ['placeholder-model'],
          createdAt: now,
          updatedAt: now,
        },
      ]),
    )
    writeFileSync(
      join(configDir, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: [{ id: 'dev-prod-project', name: '隔离项目', root: projectRoot, createdAt: now, updatedAt: now }],
        sessions: [
          {
            id: 'default',
            projectId: 'dev-prod-project',
            mode: 'agent',
            title: '默认会话',
            channelId: '',
            modelId: '',
            status: 'idle',
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
    )
    writeFileSync(
      join(configDir, 'ui.json'),
      JSON.stringify({ theme: 'dark', selection: { mode: 'agent', projectId: 'dev-prod-project', sessionId: 'default' } }),
    )
  }
  seedConfig(devHome)
  seedConfig(prodHome)
  const baseEnv: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'NIOMA_HOME' && key !== 'NIOMA_DEV') baseEnv[key] = value
  }
  baseEnv.HOME = fakeHome
  baseEnv.NIOMA_DISABLE_UPDATE_CHECK = '1'
  const devEnv = { ...baseEnv, NIOMA_DEV: '1' }
  let devApp: ElectronApplication | undefined
  let prodApp: ElectronApplication | undefined
  try {
    const [devLaunched, prodLaunched] = await Promise.all([
      launchPrimary(devEnv, devHome),
      launchPrimary(baseEnv, prodHome),
    ])
    devApp = devLaunched.app
    prodApp = prodLaunched.app
    const devUserData = await devApp.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
    const prodUserData = await prodApp.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
    assert(devUserData !== prodUserData, '开发态与正式态的 userData 必须不同')
    assert(existsSync(join(devHome, 'projects.json')), '开发态应使用 ~/.nioma-dev')
    assert(existsSync(join(prodHome, 'projects.json')), '正式态应使用 ~/.nioma')
    record('dev-and-prod-home-concurrent', true, { devUserData, prodUserData })
  } finally {
    if (devApp) await closePrimary(devApp)
    if (prodApp) await closePrimary(prodApp)
    rmSync(fakeHome, { recursive: true, force: true })
  }
}

async function main(): Promise<void> {
  const scenarios = [
    scenarioSequentialWakeAndNoSecondWrites,
    scenarioConcurrentSameDir,
    scenarioCrashRecovery,
    scenarioSymlinkAliasSameDataDir,
    scenarioDifferentDirs,
    scenarioDevAndProdHome,
  ]
  let failed = false
  for (const scenario of scenarios) {
    try {
      await scenario()
    } catch (error) {
      const detail = { error: error instanceof Error ? error.stack ?? error.message : String(error) }
      record(scenario.name, false, detail)
      failed = true
    }
  }
  // 清理测试产生的隔离 userData（仅临时数据目录映射出来的 Nioma-* 目录）。
  for (const dir of userDataDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore
    }
  }
  for (const child of childCleanup) {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    } catch {
      // ignore
    }
  }
  const summary = {
    total: results.length,
    passed: results.filter((item) => item.ok).length,
    failed: results.filter((item) => !item.ok).length,
    results,
  }
  console.log(`SUMMARY ${JSON.stringify(summary)}`)
  if (failed) process.exitCode = 1
}

void main()
