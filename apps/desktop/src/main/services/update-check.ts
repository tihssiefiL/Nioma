import { RELEASES_URL, type UpdateCheckResult, type UpdateInstallerAsset } from '@nioma/protocol'

/**
 * 检查更新。
 *
 * 只做「有没有新版」一件事：拉 GitHub Releases 的 latest，按 semver 比较，
 * 给出结论和 Release 页地址。不下载、不安装 —— 未签名的应用没有静默更新的
 * 通路，把用户带到 Release 页或直接下安装包，比假装能自动升级诚实。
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

/**
 * 从 release assets 里挑本机平台对应的安装包。
 *
 * 按扩展名 + 架构匹配，不写死文件名：发版产物改名也能工作。
 * mac 认 `.dmg`（arm64 包优先，本机是 x64 时认 `x64`/`intel` 标记），
 * win 认 `.exe`（挑 x64；electron-builder 的 NSIS x64 产物通常不带
 * 架构后缀，arm64 单独命名）。
 */
export function pickInstallerAsset(
  assets: Array<{ name: string; url: string; size: number }>,
  platform: NodeJS.Platform,
  arch: string,
): UpdateInstallerAsset | null {
  const isMac = platform === 'darwin'
  const isWin = platform === 'win32'
  if (!isMac && !isWin) return null
  const ext = isMac ? '.dmg' : '.exe'
  const arm64 = arch === 'arm64'

  const candidates = assets.filter(
    (a) => a.name.toLowerCase().endsWith(ext) && !a.name.toLowerCase().endsWith('.blockmap'),
  )
  if (candidates.length === 0) return null
  const archMark = (name: string): 'arm64' | 'x64' | 'unknown' => {
    const n = name.toLowerCase()
    if (n.includes('arm64')) return 'arm64'
    if (n.includes('x64') || n.includes('x86') || n.includes('intel')) return 'x64'
    return 'unknown'
  }
  // 三级回退：明确匹配架构 → 未标记架构 → 排除对方架构后的全部候选。
  // 同级多个候选按体积取最大的：NSIS web 安装器明显更小，不该被选中。
  const exact = candidates.filter((a) => archMark(a.name) === (arm64 ? 'arm64' : 'x64'))
  const unmarked = candidates.filter((a) => archMark(a.name) === 'unknown')
  const notOtherArch = candidates.filter((a) => archMark(a.name) !== (arm64 ? 'x64' : 'arm64'))
  const pool = exact.length > 0 ? exact : unmarked.length > 0 ? unmarked : notOtherArch
  const chosen = [...pool].sort((a, b) => b.size - a.size)[0]
  if (!chosen) return null
  return { name: chosen.name, url: chosen.url, size: chosen.size }
}

export interface UpdateCheckDeps {
  /** 当前应用版本（`app.getVersion()`）。 */
  currentVersion: string
  fetchImpl?: typeof fetch
  /** 覆盖 latest release 接口地址；测试注入。 */
  latestUrl?: string
  platform?: NodeJS.Platform
  arch?: string
}

/**
 * 自动化脚本要不要跳过联网检查。
 *
 * smoke / e2e 要的是确定性，而「GitHub 上有没有新版」会随仓库发版变化：一旦
 * 真有新版，打开应用就会跳到「设置 → 关于」，从对话页出发的断言全部失配。
 * 这些脚本用隔离的 NIOMA_HOME 启动，同样可以在这里关掉联网：设了
 * `NIOMA_DISABLE_UPDATE_CHECK=1` 就按「已是最新」回报，不联网也不跳转。
 */
export function updateCheckDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NIOMA_DISABLE_UPDATE_CHECK === '1'
}

interface ReleaseBody {
  body?: unknown
  tag_name?: unknown
  html_url?: unknown
  draft?: unknown
  assets?: unknown
}

export async function checkForUpdate(deps: UpdateCheckDeps): Promise<UpdateCheckResult> {
  try {
    return await checkReleaseApi(deps)
  } catch (error) {
    // API 配额耗尽或 api.github.com 不可达时，公开网页仍可能正常。
    // 只读本站 latest 的跳转，不跟随外部地址，也不推测安装包文件名。
    const page = RELEASES_URL.page
    const response = await (deps.fetchImpl ?? fetch)(`${page}/latest`, {
      method: 'HEAD',
      redirect: 'manual',
      signal: AbortSignal.timeout(6_000),
    }).catch(() => null)
    const location = response?.headers.get('location')
    if (!response || response.status < 300 || response.status >= 400 || !location) throw error
    const url = URL.parse(location, page)
    const prefix = `${page}/tag/`
    if (!url?.href.startsWith(prefix)) throw error
    const tag = url.href.slice(prefix.length)
    if (!/^v?\d+\.\d+\.\d+$/.test(tag)) throw error
    const latestVersion = tag.replace(/^v/, '')
    const currentVersion = deps.currentVersion
    const releasesUrl = url.href
    return compareVersions(latestVersion, currentVersion) > 0
      ? { status: 'available', currentVersion, latestVersion, releasesUrl }
      : { status: 'up-to-date', currentVersion, latestVersion, releasesUrl }
  }
}

async function checkReleaseApi(deps: UpdateCheckDeps): Promise<UpdateCheckResult> {
  const {
    currentVersion,
    fetchImpl = fetch,
    latestUrl = RELEASES_URL.latest,
    platform = process.platform,
    arch = process.arch,
  } = deps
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
  const body = (await response.json()) as ReleaseBody
  const tag = typeof body.tag_name === 'string' ? body.tag_name : ''
  const latest = tag.replace(/^v/, '')
  if (!latest) throw new Error('UPDATE_PARSE: 返回数据里没有版本号')
  const releasesUrl = typeof body.html_url === 'string' ? body.html_url : RELEASES_URL.page

  const comparison = compareVersions(latest, currentVersion)
  if (comparison <= 0) {
    return { status: 'up-to-date', currentVersion, latestVersion: latest, releasesUrl }
  }

  // 有新版才找安装包；assets 缺失/没匹配上时 installer 省略，UI 退回「打开 Release 页」。
  const assets = Array.isArray(body.assets) ? body.assets : []
  const parsed = assets
    .map((a) => {
      const asset = a as { name?: unknown; browser_download_url?: unknown; size?: unknown }
      if (typeof asset.name !== 'string' || typeof asset.browser_download_url !== 'string') return null
      const size = typeof asset.size === 'number' ? asset.size : 0
      return { name: asset.name, url: asset.browser_download_url, size }
    })
    .filter((a): a is { name: string; url: string; size: number } => a !== null)
  return {
    status: 'available',
    currentVersion,
    latestVersion: latest,
    releasesUrl,
    releaseNotes: typeof body.body === 'string' ? body.body.trim() || undefined : undefined,
    installer: pickInstallerAsset(parsed, platform, arch) ?? undefined,
  }
}
