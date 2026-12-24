import { describe, expect, it } from 'vitest'
import { checkForUpdate, compareVersions, pickInstallerAsset, updateCheckDisabled } from './update-check'

/**
 * 检查更新的纯逻辑。
 *
 * 不发真网络请求：fetchImpl 注入静态响应，只锁「HTTP 状态 → 结论」的映射
 * 与版本比较规则。UI 侧的按钮联动不在本文件。
 */
function respond(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch
}

describe('compareVersions', () => {
  it('compares numeric segments across lengths', () => {
    expect(compareVersions('0.2.0', '0.1.0')).toBeGreaterThan(0)
    expect(compareVersions('0.1.0', '0.2.0')).toBeLessThan(0)
    expect(compareVersions('0.1.0', '0.1.0')).toBe(0)
    expect(compareVersions('0.1', '0.1.0')).toBe(0)
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0)
    expect(compareVersions('0.1', '0.1.5')).toBeLessThan(0)
  })

  it('falls back to text comparison for non-numeric segments', () => {
    expect(compareVersions('0.1.0-beta', '0.1.0')).not.toBe(0)
    expect(compareVersions('0.1.0-beta', '0.1.0-beta')).toBe(0)
  })
})

describe('pickInstallerAsset', () => {
  const assets = [
    { name: 'Nioma-0.1.0-arm64.dmg', url: 'https://x/Nioma-0.1.0-arm64.dmg', size: 100 },
    { name: 'Nioma-0.1.0-arm64.dmg.blockmap', url: 'https://x/bm1', size: 1 },
    { name: 'Nioma Setup 0.1.0.exe', url: 'https://x/setup.exe', size: 200 },
    { name: 'Nioma Setup 0.1.0.exe.blockmap', url: 'https://x/bm2', size: 2 },
  ]

  it('picks the dmg on mac arm64 and skips blockmaps', () => {
    const picked = pickInstallerAsset(assets, 'darwin', 'arm64')
    expect(picked?.name).toBe('Nioma-0.1.0-arm64.dmg')
  })

  it('picks the nsis installer on windows x64 and never the mac asset', () => {
    const picked = pickInstallerAsset(assets, 'win32', 'x64')
    expect(picked?.name).toBe('Nioma Setup 0.1.0.exe')
  })

  it('returns null on unsupported platforms', () => {
    expect(pickInstallerAsset(assets, 'linux', 'x64')).toBeNull()
  })

  it('prefers a matching-arch asset and falls back to the biggest unmarked one', () => {
    // arm64 机器：候选里 arm64 标记的优先，没标记的不排除。
    const mixed = [
      { name: 'Nioma Setup 0.1.0.exe', url: 'https://x/setup.exe', size: 200 },
      { name: 'Nioma Setup 0.1.0-arm64.exe', url: 'https://x/arm64.exe', size: 180 },
    ]
    expect(pickInstallerAsset(mixed, 'win32', 'arm64')?.name).toBe('Nioma Setup 0.1.0-arm64.exe')
    // x64 机器：明确 arm64 的排除，剩下两个都算 x64/未标记，取体积最大的。
    expect(pickInstallerAsset(mixed, 'win32', 'x64')?.name).toBe('Nioma Setup 0.1.0.exe')
    // darwin 没有可用安装包时如实返回 null。
    expect(pickInstallerAsset(mixed, 'darwin', 'arm64')).toBeNull()
  })
})

describe('checkForUpdate', () => {
  const base = { currentVersion: '0.1.0' }

  it('detects v0.1.10 from the official redirect when the API is rate limited', async () => {
    const location = 'https://github.com/tihssiefiL/Nioma/releases/tag/v0.1.10'
    const fetchImpl = (async (url, init) => {
      if (init?.method !== 'HEAD') return new Response(null, { status: 403 })
      expect(String(url)).toBe('https://github.com/tihssiefiL/Nioma/releases/latest')
      expect(init.redirect).toBe('manual')
      return new Response(null, { status: 302, headers: { location } })
    }) as typeof fetch
    expect(await checkForUpdate({ currentVersion: '0.1.9', fetchImpl })).toEqual({
      status: 'available', currentVersion: '0.1.9', latestVersion: '0.1.10', releasesUrl: location,
    })
    expect((await checkForUpdate({ currentVersion: '0.1.10', fetchImpl })).status).toBe('up-to-date')
  })

  it('rejects redirects to an unrelated repository and preserves the API error', async () => {
    const fetchImpl = (async (_, init) => init?.method === 'HEAD'
      ? Response.redirect('https://github.com/other/repo/releases/tag/v9.9.9')
      : new Response(null, { status: 429 })) as typeof fetch
    await expect(checkForUpdate({ ...base, fetchImpl })).rejects.toThrow('UPDATE_HTTP_429')
  })

  it('reports a newer release as available with the html_url', async () => {
    const result = await checkForUpdate({
      ...base,
      fetchImpl: respond({ tag_name: 'v0.2.0', body: ' 新版说明 ', html_url: 'https://github.com/tihssiefiL/Nioma/releases/tag/v0.2.0' }),
    })
    expect(result.status).toBe('available')
    expect(result.releaseNotes).toBe('新版说明')
    expect(result.latestVersion).toBe('0.2.0')
    expect(result.releasesUrl).toBe('https://github.com/tihssiefiL/Nioma/releases/tag/v0.2.0')
  })

  it('reports an equal version as up-to-date', async () => {
    const result = await checkForUpdate({
      ...base,
      fetchImpl: respond({ tag_name: 'v0.1.0', html_url: 'https://github.com/tihssiefiL/Nioma/releases/tag/v0.1.0' }),
    })
    expect(result.status).toBe('up-to-date')
  })

  it('treats a 404 as no-release, not an error', async () => {
    const result = await checkForUpdate({ ...base, fetchImpl: respond({}, 404) })
    expect(result.status).toBe('no-release')
    expect(result.releasesUrl).toContain('/releases')
  })

  it('throws a coded error for unexpected HTTP status', async () => {
    await expect(
      checkForUpdate({ ...base, fetchImpl: respond({}, 500) }),
    ).rejects.toThrow('UPDATE_HTTP_500')
  })

  it('throws a coded error when the body has no version', async () => {
    await expect(
      checkForUpdate({ ...base, fetchImpl: respond({ html_url: 'https://github.com/tihssiefiL/Nioma' }) }),
    ).rejects.toThrow('UPDATE_PARSE')
  })

  it('wraps network failures in a coded error', async () => {
    const failing = (async () => {
      throw new Error('offline')
    }) as typeof fetch
    await expect(checkForUpdate({ ...base, fetchImpl: failing })).rejects.toThrow('UPDATE_NETWORK')
  })
})

describe('updateCheckDisabled', () => {
  it('only switches off when the automation flag is exactly 1', () => {
    expect(updateCheckDisabled({ NIOMA_DISABLE_UPDATE_CHECK: '1' })).toBe(true)
    expect(updateCheckDisabled({ NIOMA_DISABLE_UPDATE_CHECK: '0' })).toBe(false)
    expect(updateCheckDisabled({})).toBe(false)
    expect(updateCheckDisabled({ NIOMA_DISABLE_UPDATE_CHECK: 'true' })).toBe(false)
  })
})
