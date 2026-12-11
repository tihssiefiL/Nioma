import { RELEASES_URL, type UpdateCheckResult } from '@nioma/protocol'

/**
 * 检查更新。
 *
 * 只做「有没有新版」一件事：拉 GitHub Releases 的 latest，按 semver 比较，
 * 给出结论和 Release 页地址。不下载、不安装 —— 未签名的应用没有静默更新的
 * 通路，把用户带到 Release 页自己挑产物比假装能自动升级诚实。
 *
 * 版本比较不引第三方库：这个应用的版本号就是 `0.1.0` 形态，按数字逐段比
 * 即可；对非数字段（如 `beta`）只判相等。GitHub 没有 latest release 时
 * （刚公开的仓库）如实报「没有发布」，不算错误。
 */

/** 逐段比较 `a` 和 `b`，返回正数/负数/0。只认数字段与纯文本段。 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.')
  const pb = b.split('.')
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    // 缺段补 0：`0.1` 与 `0.1.0` 是同一个版本，不按段数分胜负。
    const xa = pa[i] ?? '0'
    const xb = pb[i] ?? '0'
    if (xa === xb) continue
    const na = Number(xa)
    const nb = Number(xb)
    if (Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na - nb
      continue
    }
    return xa < xb ? -1 : 1
  }
  return 0
}

export interface UpdateCheckDeps {
  /** 当前应用版本（`app.getVersion()`）。 */
  currentVersion: string
  fetchImpl?: typeof fetch
  /** 覆盖 latest release 接口地址；测试注入。 */
  latestUrl?: string
}

export async function checkForUpdate(deps: UpdateCheckDeps): Promise<UpdateCheckResult> {
  const { currentVersion, fetchImpl = fetch, latestUrl = RELEASES_URL.latest } = deps
  let response: Response
  try {
    response = await fetchImpl(latestUrl, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10_000),
    })
  } catch (cause) {
    throw new Error(`UPDATE_NETWORK: 无法连接 GitHub（${String(cause)}）`)
  }
  if (response.status === 404) {
    // 仓库还没有任何正式发布；不是故障，给「去 Release 页看看」的出路。
    return { status: 'no-release', currentVersion, releasesUrl: RELEASES_URL.page }
  }
  if (!response.ok) {
    throw new Error(`UPDATE_HTTP_${response.status}: GitHub 返回了非预期状态`)
  }
  const body = (await response.json()) as {
    tag_name?: unknown
    html_url?: unknown
    draft?: unknown
  }
  const tag = typeof body.tag_name === 'string' ? body.tag_name : ''
  const latest = tag.replace(/^v/, '')
  if (!latest) throw new Error('UPDATE_PARSE: 返回数据里没有版本号')
  const releasesUrl = typeof body.html_url === 'string' ? body.html_url : RELEASES_URL.page
  const comparison = compareVersions(latest, currentVersion)
  return {
    status: comparison > 0 ? 'available' : 'up-to-date',
    currentVersion,
    latestVersion: latest,
    releasesUrl,
  }
}
