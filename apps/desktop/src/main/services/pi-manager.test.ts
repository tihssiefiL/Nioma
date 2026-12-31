import { existsSync, mkdirSync, symlinkSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { autoAllowed, PiManager } from './pi-manager'
import { builtin, stable } from './pi-loader'
import { latestPi, installPi, probePi } from './pi-install'

vi.mock('./pi-install', () => ({ latestPi: vi.fn(), installPi: vi.fn(), probePi: vi.fn() }))
let root: string
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'nioma-pi-'))
  vi.stubEnv('NIOMA_ACTIVE_PI', builtin)
  vi.mocked(latestPi).mockResolvedValue('1.99.0')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetAllMocks()
  rmSync(root, { recursive: true, force: true })
})
it('only permits stable, newer versions under the chosen policy', () => {
  for (const value of ['../1.2.3', '1.2.3-beta', '01.2.3', '1.2.3/path', null]) expect(stable(value)).toBe(false)
  expect(autoAllowed('compatible', '1.9.0', '1.10.0')).toBe(true)
  expect(autoAllowed('compatible', builtin, '2.0.0')).toBe(false)
  expect(autoAllowed('latest', builtin, '2.0.0')).toBe(true)
  expect(autoAllowed('latest', builtin, '1.0.0')).toBe(false)
  expect(autoAllowed('notify', builtin, '2.0.0')).toBe(false)
})
it('pins the active session until restart, supports rollback and skips pending versions', async () => {
  const manager = new PiManager(root)
  await manager.manage({ action: 'policy', policy: 'compatible' }, '')
  const pending = await manager.manage({ action: 'check' }, '', true)
  expect(pending).toMatchObject({ current: builtin, selected: '1.99.0' })
  await manager.manage({ action: 'check' }, '', true)
  expect(installPi).toHaveBeenCalledTimes(1)
  const next = new PiManager(root)
  await next.boot()
  await next.ready()
  expect(next.status().current).toBe('1.99.0')
  expect(await next.manage({ action: 'select', version: builtin }, '')).toMatchObject({ policy: 'off', selected: builtin })
  await new PiManager(root).boot()
  expect(next.status().current).toBe(builtin)
})
it('rejects a failed installation without changing the selected version', async () => {
  vi.mocked(installPi).mockRejectedValueOnce(Error('bad signature'))
  const result = await new PiManager(root).manage({ action: 'install', version: '1.99.0' }, '')
  expect(result.selected).toBe(builtin)
  expect(result.error).toContain('bad signature')
})
it.each([true, false])('rolls back a failed launch (interrupted=%s)', async trial => {
  writeFileSync(join(root, 'active.json'), JSON.stringify({
    installed: ['1.98.0', '1.99.0'], previous: '1.98.0', selected: '1.99.0', policy: 'latest', trial,
  }))
  if (!trial) vi.mocked(probePi).mockRejectedValueOnce(Error())
  const manager = new PiManager(root)
  await manager.boot()
  expect(manager.status()).toMatchObject({ current: '1.98.0', selected: '1.98.0', policy: 'off' })
})
it('downloads a missing SDK again after falling back to builtin', async () => {
  writeFileSync(join(root, 'active.json'), JSON.stringify({
    installed: ['1.99.0'], previous: builtin, selected: '1.99.0', policy: 'latest',
  }))
  vi.mocked(probePi).mockRejectedValueOnce(Error('missing'))
  const manager = new PiManager(root)
  await manager.boot()
  expect(manager.status().current).toBe(builtin)
  const state = await manager.manage({ action: 'install', version: '1.99.0' }, 'npm-cli')
  expect(installPi).toHaveBeenCalledWith(root, '1.99.0', 'npm-cli')
  expect(state.selected).toBe('1.99.0')
})

function fixtureSdk(version: string) {
  const dir = join(root, version)
  mkdirSync(dir)
  const dependencies = Object.fromEntries(['pi-agent-core', 'pi-ai', 'pi-coding-agent', 'pi-mcp']
    .map(name => ['@earendil-works/' + name, version]))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, dependencies }))
  return dir
}

it('automatically reclaims only redundant independent copies, including unlisted installs', async () => {
  const old = fixtureSdk('1.0.0')
  const equal = fixtureSdk(builtin)
  const newer = fixtureSdk('1.99.0')
  const unrelated = join(root, '1.1.0')
  mkdirSync(unrelated)
  writeFileSync(join(unrelated, 'package.json'), '{}')
  const link = join(root, '1.2.0')
  symlinkSync(newer, link, 'junction')
  const manager = new PiManager(root)
  await manager.ready()
  expect([old, equal].some(dir => existsSync(dir))).toBe(false)
  expect([newer, unrelated, link].every(dir => existsSync(dir))).toBe(true)
  expect(manager.status().cleanupMessage).toContain(builtin)
})

it('protects active, pending, rollback and newer SDKs even if the renderer sends stale versions', async () => {
  const installed = ['1.50.0', '1.60.0', '1.70.0', '1.80.0', '1.90.0']
  installed.forEach(fixtureSdk)
  vi.stubEnv('NIOMA_ACTIVE_PI', '1.80.0')
  writeFileSync(join(root, 'active.json'), JSON.stringify({
    installed, selected: '1.70.0', previous: '1.60.0', policy: 'notify',
  }))
  const manager = new PiManager(root)
  expect(manager.status().removable).toEqual(['1.50.0'])
  for (const version of [...installed.slice(1), '../outside']) {
    const state = await manager.manage({ action: 'cleanup', versions: ['1.50.0', version] }, '')
    expect(state.cleanupMessage).toContain('PI_SDK_CLEANUP_FAILED')
    expect(installed.every(v => existsSync(join(root, v)))).toBe(true)
  }
  await manager.manage({ action: 'cleanup', versions: ['1.50.0'] }, '')
  expect(existsSync(join(root, '1.50.0'))).toBe(false)
  expect(new PiManager(root).status()).toMatchObject({ installed: installed.slice(1), policy: 'notify' })
})
