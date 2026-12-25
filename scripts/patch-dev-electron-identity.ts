import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { copyFileSync, existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * On macOS the debug build runs the raw node_modules Electron bundle, whose
 * Info.plist still introduces itself as "Electron" and whose CFBundleIconFile
 * is still Electron's atom logo. The menu bar, app switcher, Force Quit, the
 * dock tile and the standard About panel all inherit that bundle identity no
 * matter what app.setName() or app.dock.setIcon() say, so we re-identify the
 * local bundle as Nioma.
 *
 * The About panel is the strict one: app.setAboutPanelOptions() exposes
 * iconPath on Windows/Linux only, macOS always draws the bundle icon.
 *
 * Swapping Contents/Resources/electron.icns is necessary but not sufficient:
 * the standard About panel resolves its icon by bundle *identifier*, and
 * com.github.Electron is shared by every Electron install on the machine (a
 * bun cache copy and other checkouts among them), so Launch Services can hand
 * back an untouched foreign bundle's atom logo. Giving the dev bundle its own
 * identifier makes that lookup unambiguous. Nothing keys user data, secrets or
 * the safeStorage-wrapped data key off the identifier: userData is pinned to
 * appData/Nioma in bootstrap.ts and the credential store protects its data key
 * with Electron safeStorage (wrapped key + metadata in secret-keys.json).
 *
 * Editing sealed resources breaks the shipped code signature on arm64,
 * therefore the bundle is re-signed ad-hoc right after the patch. Safe to
 * run repeatedly: exits early once the bundle already claims the name and
 * ships the Nioma icon.
 */
const PROJECT_ROOT = resolve(import.meta.dir, '..')
const DISPLAY_NAME = 'Nioma'
const DEV_BUNDLE_ID = 'com.nioma.app.dev'
const APP_ICON = join(PROJECT_ROOT, 'apps', 'desktop', 'build', 'icon.icns')

/**
 * TCC usage descriptions. macOS refuses access to these protected folders
 * without them, and it refuses *silently* — no prompt, just EPERM. The
 * packaged app gets them from electron-builder's `mac.extendInfo`; the dev
 * bundle runs raw Electron, so its Info.plist has to be patched here.
 */
const USAGE_DESCRIPTIONS: Record<string, string> = {
  NSDownloadsFolderUsageDescription:
    'Nioma 需要访问「下载」文件夹，以读取和整理你在其中提到的文件。',
  NSDesktopFolderUsageDescription:
    'Nioma 需要访问「桌面」文件夹，以读取和整理你在其中提到的文件。',
  NSDocumentsFolderUsageDescription:
    'Nioma 需要访问「文稿」文件夹，以读取和整理你在其中提到的文件。',
}
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

function run(command: string, args: string[], options: { stdio?: 'inherit' } = {}): string {
  return execFileSync(command, args, { encoding: 'utf8', stdio: options.stdio?.[0] === 'inherit' ? 'inherit' : undefined }).trim()
}

/**
 * Byte-compare two files. The icon is ~1.6 MB, so hashing buys nothing over a
 * direct memcmp, but bail out on size first to keep the common case cheap.
 */
function sameFile(left: string, right: string): boolean {
  if (!existsSync(left) || !existsSync(right)) return false
  if (statSync(left).size !== statSync(right).size) return false
  return readFileSync(left).equals(readFileSync(right))
}

function plistValue(infoPlist: string, key: string): string | null {
  try {
    return run('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, infoPlist])
  } catch {
    return null
  }
}

function main(): void {
  if (process.platform !== 'darwin') return

  const require = createRequire(join(PROJECT_ROOT, 'package.json'))
  const electronPackage = dirname(require.resolve('electron/package.json'))
  const appBundle = join(electronPackage, 'dist', 'Electron.app')
  const infoPlist = join(appBundle, 'Contents', 'Info.plist')
  if (!existsSync(infoPlist)) return // electron dist not installed yet

  // Refuse to touch bundles that resolve outside this project, so a shared
  // package cache on another machine can never be modified from here.
  if (!realpathSync(appBundle).startsWith(realpathSync(PROJECT_ROOT))) {
    console.warn('[dev-identity] electron dist resolves outside the project, skipping')
    return
  }

  // CFBundleIconFile points at electron.icns; overwriting that file in place
  // keeps the plist untouched and still covers the dock tile, the About panel
  // and the app switcher.
  const bundleIcon = join(appBundle, 'Contents', 'Resources', 'electron.icns')

  const currentName = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleName', infoPlist])
  const currentBundleId = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', infoPlist])
  const namePatched = currentName === DISPLAY_NAME
  const bundleIdPatched = currentBundleId === DEV_BUNDLE_ID
  const iconPatched = sameFile(APP_ICON, bundleIcon)
  const missingUsage = Object.keys(USAGE_DESCRIPTIONS).filter(
    (key) => plistValue(infoPlist, key) === null,
  )
  if (namePatched && bundleIdPatched && iconPatched && missingUsage.length === 0) return

  if (!namePatched) {
    for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
      run('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${DISPLAY_NAME}`, infoPlist])
    }
  }

  if (!bundleIdPatched) {
    run('/usr/libexec/PlistBuddy', ['-c', `Set :CFBundleIdentifier ${DEV_BUNDLE_ID}`, infoPlist])
  }

  let iconApplied = false
  if (!iconPatched) {
    if (existsSync(APP_ICON)) {
      copyFileSync(APP_ICON, bundleIcon)
      iconApplied = true
    } else {
      console.warn(`[dev-identity] missing ${APP_ICON}, leaving the Electron icon in place`)
    }
  }

  for (const key of missingUsage) {
    const value = USAGE_DESCRIPTIONS[key]
    if (!value) continue
    run('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string "${value}"`, infoPlist])
  }

  // The shipped signature sealed the original Info.plist; re-sign ad-hoc or
  // arm64 macOS kills the modified binary on next launch.
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', appBundle], { stdio: 'inherit' })

  // Refresh the Launch Services registration so the new name shows up
  // immediately instead of after the next cache rotation.
  try {
    execFileSync(LSREGISTER, ['-f', appBundle], { stdio: 'ignore' })
  } catch {
    // Non-fatal: the name still applies after a normal re-registration.
  }

  console.log(
    `[dev-identity] re-identified electron dist as "${DISPLAY_NAME}" (${DEV_BUNDLE_ID})` +
      `${iconApplied ? ' with the Nioma icon' : ''}` +
      `${missingUsage.length > 0 ? ` + ${missingUsage.length} TCC usage descriptions` : ''}` +
      `${namePatched ? ' (name already patched)' : ''}`,
  )
}

main()
