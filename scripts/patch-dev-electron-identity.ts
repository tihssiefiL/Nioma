import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

/**
 * On macOS the debug build runs the raw node_modules Electron bundle, whose
 * Info.plist still introduces itself as "Electron". The menu bar, app
 * switcher and Force Quit all inherit that bundle identity no matter what
 * app.setName() says, so we re-identify the local bundle as Nioma.
 *
 * Editing a sealed resource breaks the shipped code signature on arm64,
 * therefore the bundle is re-signed ad-hoc right after the patch. Safe to
 * run repeatedly: exits early once the bundle already claims the name.
 */
const PROJECT_ROOT = resolve(import.meta.dir, '..')
const DISPLAY_NAME = 'Nioma'
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'

function run(command: string, args: string[], options: { stdio?: 'inherit' } = {}): string {
  return execFileSync(command, args, { encoding: 'utf8', stdio: options.stdio?.[0] === 'inherit' ? 'inherit' : undefined }).trim()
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

  const currentName = run('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleName', infoPlist])
  if (currentName === DISPLAY_NAME) return

  for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
    run('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${DISPLAY_NAME}`, infoPlist])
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

  console.log(`[dev-identity] re-identified electron dist as "${DISPLAY_NAME}"`)
}

main()
