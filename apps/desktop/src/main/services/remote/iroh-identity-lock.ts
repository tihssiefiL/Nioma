import { createPrivateKey, createPublicKey } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/**
 * 远程实例互斥锁：同一个 iroh 身份（EndpointId）在同一台机器上只能由一个进程监听。
 *
 * 背景：iroh 身份密钥保存在配置目录的 `remote/iroh-identity.json`。复制配置目录、
 * 或用同一份配置同时启动两个 Nioma，会让两个进程以同一个 EndpointId 绑定端点；
 * 手机的发现/中继可能连到其中任意一个，而另一个实例的设备列表可能是旧的，
 * 表现为 `REMOTE_DEVICE_UNKNOWN` 或设备列表不一致。
 *
 * 锁按 EndpointId 命名并放在用户级共享目录（不在配置目录里），所以跨配置目录同样生效；
 * 进程退出后由下一次获取检测失效 PID 并清理。
 */
export class IrohIdentityLockedError extends Error {
  constructor(readonly pid: number | undefined) {
    super(
      pid
        ? `远程身份正被另一个 Nioma 实例（PID ${pid}）使用。请关闭那个实例后重试；如果这是复制来的配置目录，删除 remote/iroh-identity.json 可生成本实例的新身份（需重新配对）。`
        : '远程身份正被另一个 Nioma 实例使用。请关闭那个实例后重试；如果这是复制来的配置目录，删除 remote/iroh-identity.json 可生成本实例的新身份（需重新配对）。',
    )
    this.name = 'IrohIdentityLockedError'
  }
}

export interface IrohIdentityLock {
  release(): void
}

/** 本进程持有的锁：正常退出时在 exit 钩子里主动释放，避免留下残留文件。 */
const activeLocks = new Set<() => void>()
let exitHookInstalled = false

function installExitHook(): void {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.once('exit', () => {
    for (const release of [...activeLocks]) release()
  })
}

export interface IrohIdentityLockOptions {
  /** 锁目录；默认 `~/.nioma/locks`（按用户共享，跨配置目录生效）。 */
  dir?: string
  pid?: number
  now?: () => number
}

/** iroh 身份种子（32 字节）推导 EndpointId（Ed25519 公钥十六进制）。 */
export function endpointIdOfSecret(secret: Uint8Array): string {
  const seed = Buffer.from(secret)
  if (seed.length !== 32) throw new Error('iroh 身份密钥必须是 32 字节')
  // Ed25519 PKCS#8 DER 前缀（RFC 8410）：30 2e 02 01 00 30 05 06 03 2b 65 70 04 22 04 20 + 32 字节种子。
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed])
  const key = createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  const spki = createPublicKey(key).export({ type: 'spki', format: 'der' })
  return spki.subarray(spki.length - 32).toString('hex')
}

function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** 获取某个 iroh 身份的监听锁；已有存活进程持有时抛 {@link IrohIdentityLockedError}。 */
export function acquireIrohIdentityLock(
  endpointId: string,
  options: IrohIdentityLockOptions = {},
): IrohIdentityLock {
  const dir = options.dir ?? join(homedir(), '.nioma', 'locks')
  const pid = options.pid ?? process.pid
  const file = join(dir, `iroh-${endpointId.slice(0, 32)}.lock`)
  mkdirSync(dir, { recursive: true })

  const tryCreate = (): boolean => {
    try {
      writeFileSync(
        file,
        JSON.stringify({ pid, endpointId, startedAt: (options.now ?? Date.now)() }),
        { flag: 'wx', mode: 0o600 },
      )
      return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false
      throw error
    }
  }

  if (!tryCreate()) {
    let holder: { pid?: number } = {}
    try {
      holder = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number }
    } catch {
      holder = {}
    }
    if (typeof holder.pid === 'number' && holder.pid !== pid && isAlive(holder.pid)) {
      throw new IrohIdentityLockedError(holder.pid)
    }
    // 持有者已退出（或锁文件损坏）：清理后重试一次。
    rmSync(file, { force: true })
    if (!tryCreate()) throw new IrohIdentityLockedError(holder.pid)
  }

  let released = false
  const release = (): void => {
    if (released) return
    released = true
    activeLocks.delete(release)
    try {
      const current = JSON.parse(readFileSync(file, 'utf8')) as { pid?: number }
      if (current.pid === pid) rmSync(file, { force: true })
    } catch {
      // 锁文件已被清理或损坏：无需处理。
    }
  }
  activeLocks.add(release)
  installExitHook()
  return { release }
}
