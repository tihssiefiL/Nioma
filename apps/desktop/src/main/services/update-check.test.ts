import { describe, expect, it } from 'vitest'
import { checkForUpdate, compareVersions } from './update-check'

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

describe('checkForUpdate', () => {
  const base = { currentVersion: '0.1.0' }

  it('reports a newer release as available with the html_url', async () => {
    const result = await checkForUpdate({
      ...base,
      fetchImpl: respond({ tag_name: 'v0.2.0', html_url: 'https://github.com/tihssiefiL/Nioma/releases/tag/v0.2.0' }),
    })
    expect(result.status).toBe('available')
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
