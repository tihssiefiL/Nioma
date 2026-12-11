/**
 * 确保 `node_modules/electron` 里的运行时可执行文件已经就位。
 *
 * Electron 45 的 npm 包里不再有 postinstall 脚本，二进制改成两种触发方式：
 * `require('electron')` 时的懒下载，或手动执行 `install-electron`。
 * electron-vite 两者都不走，它直接读 `node_modules/electron/path.txt`，
 * 文件缺失就是一句 `Error: Electron uninstall`，不会顺手把二进制下下来。
 * 于是全新的 node_modules 直接 `bun run dev` 必然失败，必须显式补这一步。
 *
 * 用法：
 *   bun run scripts/ensure-electron.ts
 *
 * 幂等：可执行文件已存在时只做一次 stat 就退出，可以安全地挂在每次 dev 前。
 * 默认源失败且未设置 ELECTRON_MIRROR 时，自动改用 npmmirror 重试一次。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'

const PROJECT_ROOT = resolve(import.meta.dir, '..')
const FALLBACK_MIRROR = 'https://npmmirror.com/mirrors/electron/'

const require = createRequire(resolve(PROJECT_ROOT, 'package.json'))
const electronDir = dirname(require.resolve('electron/package.json'))
const pathFile = resolve(electronDir, 'path.txt')

/**
 * 按 electron 自己的约定读 path.txt：文件里是 dist 内的相对路径。
 * 空文件和缺失文件同样视为未安装。
 */
function locateBinary(): string | null {
  if (!existsSync(pathFile)) return null
  const relative = readFileSync(pathFile, 'utf8').trim()
  if (!relative) return null
  const binary = resolve(electronDir, 'dist', relative)
  return existsSync(binary) ? binary : null
}

/**
 * 直接调包自带的安装脚本，而不是 `require('electron')`：后者下载失败时会把
 * 真实错误替换成一句 "please run npx install-electron"，排查时没有信息。
 */
function downloadBinaries(mirror?: string): void {
  const env = mirror ? { ...process.env, ELECTRON_MIRROR: mirror } : { ...process.env }
  const result = spawnSync(process.execPath, [resolve(electronDir, 'install.js')], {
    cwd: electronDir,
    env,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`install.js 退出码 ${result.status ?? `signal ${result.signal}`}`)
  }
}

function tryDownload(mirror?: string): string | null {
  try {
    downloadBinaries(mirror)
  } catch (error) {
    console.warn(`[electron] 安装失败${mirror ? `（镜像 ${mirror}）` : ''}：${describe(error)}`)
    return null
  }
  const binary = locateBinary()
  if (!binary) {
    console.warn('[electron] 安装脚本执行完毕，但 dist 里没有可执行文件')
  }
  return binary
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function main(): void {
  const existing = locateBinary()
  if (existing) return

  console.log('[electron] 缺少运行时可执行文件，开始下载…')
  let downloaded = tryDownload()
  if (!downloaded && !process.env.ELECTRON_MIRROR) {
    console.log(`[electron] 改用镜像 ${FALLBACK_MIRROR}`)
    downloaded = tryDownload(FALLBACK_MIRROR)
  }

  if (downloaded) {
    console.log(`[electron] 就绪：${downloaded}`)
    return
  }

  console.error('')
  console.error('[electron] 二进制下载失败，dev 与打包都无法启动。可选处理：')
  console.error('  1. 配国内镜像后重跑：setx ELECTRON_MIRROR "https://npmmirror.com/mirrors/electron/"')
  console.error('  2. 手动执行：node node_modules/electron/install.js')
  console.error('  3. 网络恢复后重跑：bun run scripts/ensure-electron.ts')
  process.exit(1)
}

main()
