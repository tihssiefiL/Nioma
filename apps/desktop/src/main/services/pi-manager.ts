import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { piPolicies, type PiPolicy, type PiRequest, type PiStatus } from '@nioma/protocol'
import { builtin, currentSdk, sdkRoot, stable } from './pi-loader'
import { installPi, latestPi, probePi } from './pi-install'
import { cleanPiVersions } from './pi-cleanup'
import { compareVersions } from './update-check'

interface State {
  selected: string
  previous: string
  installed: string[]
  policy: PiPolicy
  trial?: boolean
  latest?: string
  error?: string
}
export function autoAllowed(policy: PiPolicy, current: string, next: string): boolean {
  if (!stable(next) || compareVersions(next, current) <= 0) return false
  return policy === 'latest' || (policy === 'compatible' && current.split('.')[0] === next.split('.')[0])
}

export class PiManager {
  private busy = false
  private cleanupMessage?: string
  private readonly path: string
  private state: State = { selected: builtin, previous: builtin, installed: [], policy: 'off' }

  constructor(private root = sdkRoot()) {
    this.path = join(root, 'active.json')
    if (!existsSync(this.path)) return
    try {
      const saved: State = JSON.parse(readFileSync(this.path, 'utf8'))
      const installed = saved.installed.filter(v => stable(v) && compareVersions(v, builtin) > 0)
      this.state = {
        installed,
        selected: installed.includes(saved.selected) ? saved.selected : builtin,
        previous: installed.includes(saved.previous) ? saved.previous : builtin,
        policy: piPolicies.includes(saved.policy) ? saved.policy : 'off',
        trial: saved.trial === true,
        latest: stable(saved.latest) ? saved.latest : undefined,
        error: typeof saved.error === 'string' ? saved.error : undefined,
      }
    } catch {
      this.state.error = '无法读取版本记录，已使用内置版本'
    }
  }

  private save(change: Partial<State>) {
    const next = { ...this.state, ...change }
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    writeFileSync(this.path + '.tmp', JSON.stringify(next), { mode: 0o600 })
    renameSync(this.path + '.tmp', this.path)
    this.state = next
  }

  // A read-only or full disk must not prevent Nioma from opening with the builtin SDK.
  private saveStartup(change: Partial<State>) {
    try {
      this.save(change)
    } catch {
      this.state = { ...this.state, ...change, policy: 'off', error: '无法保存 Pi SDK 启动状态，已暂停自动更新' }
    }
  }

  async boot() {
    process.env.NIOMA_ACTIVE_PI = builtin
    const { selected, previous, trial } = this.state
    if (selected === builtin) return
    try {
      if (trial) throw Error('上次启动未完成')
      this.save({ trial: true })
      await probePi(join(this.root, selected), selected)
      process.env.NIOMA_ACTIVE_PI = selected
    } catch {
      let fallback = builtin
      if (previous !== builtin && previous !== selected) {
        try {
          await probePi(join(this.root, previous), previous)
          fallback = previous
        } catch { /* Builtin is always available. */ }
      }
      process.env.NIOMA_ACTIVE_PI = fallback
      const error = selected + ' 启动检查失败，已回退至 ' + fallback + ' 并关闭自动更新'
      this.saveStartup({ selected: fallback, trial: false, previous: builtin, error, policy: 'off' })
    }
  }

  async ready() {
    if (this.state.trial) this.saveStartup({ trial: false })
    if (existsSync(this.root)) await this.manage({ action: 'cleanup', versions: [] }, '', true)
  }

  private removable() {
    const { selected, previous, installed } = this.state
    const current = currentSdk()
    return installed.filter(v => v !== selected && v !== previous && compareVersions(v, current) < 0)
  }

  private async cleanup(versions: string[], automatic: boolean) {
    const allowed = this.removable()
    if (!automatic && (!Array.isArray(versions) || !versions.length || versions.some(v => !allowed.includes(v)))) {
      throw Error('可清理版本已变化，请刷新后重试')
    }
    const { removed, failed } = await cleanPiVersions(this.root, automatic ? undefined : [...new Set(versions)])
    if (!automatic && removed.length) {
      this.save({ installed: this.state.installed.filter(v => !removed.includes(v)) })
    }
    this.cleanupMessage = [
      removed.length ? '已清理 Pi SDK ' + removed.join('、') : '',
      failed.length ? '未能清理 ' + failed.join('、') : '',
    ].filter(Boolean).join('。') || undefined
  }

  status(): PiStatus {
    const { selected, installed, policy, latest, error } = this.state
    return {
      current: currentSdk(), builtin, selected, installed, policy, latest, error, busy: this.busy,
      removable: this.removable(), cleanupMessage: this.cleanupMessage,
    }
  }

  async manage(request: PiRequest, cli: string, automatic = false): Promise<PiStatus> {
    if (request.action === 'status' || this.busy) return this.status()
    this.busy = true
    try {
      const current = currentSdk()
      const { installed, policy, selected } = this.state
      if (request.action === 'cleanup') {
        await this.cleanup(request.versions, automatic)
      } else if (request.action === 'policy' && piPolicies.includes(request.policy)) {
        this.save({ policy: request.policy, error: undefined })
      } else if (request.action === 'select' && (request.version === builtin || installed.includes(request.version))) {
        if (request.version !== builtin) await probePi(join(this.root, request.version), request.version)
        this.save({ selected: request.version, previous: current, policy: 'off', error: undefined })
      } else if (request.action === 'check' || request.action === 'install') {
        const latest = await latestPi()
        this.save({ latest, error: undefined })
        if (request.action === 'install' && request.version !== latest) throw Error('官方版本已变化，请重新选择')
        const install = automatic
          ? selected === current && autoAllowed(policy, current, latest)
          : request.action === 'install' && compareVersions(latest, current) > 0
        if (install) {
          const dir = join(this.root, latest)
          if (installed.includes(latest) && existsSync(dir)) await probePi(dir, latest)
          else await installPi(this.root, latest, cli)
          this.save({ selected: latest, previous: current, installed: [...new Set([latest, ...installed])] })
        }
      } else throw Error('无效的 SDK 操作')
    } catch (error) {
      if (request.action === 'cleanup') {
        this.cleanupMessage = 'PI_SDK_CLEANUP_FAILED: Pi SDK 清理失败，请检查目录或刷新后重试'
      } else {
        const detail = error instanceof Error ? error.message.split('\n')[0] : '请稍后重试'
        this.state.error = 'PI_SDK_UPDATE_FAILED: Pi SDK 更新失败（' +
          (detail?.startsWith('Command failed') ? '依赖安装或兼容性检查失败' : detail) + '）'
      }
    } finally {
      this.busy = false
    }
    return this.status()
  }
}
