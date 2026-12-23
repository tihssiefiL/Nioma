// 跨平台打包前置：在非目标平台上构建安装包时，补上 @number0/iroh 对应平台的原生包。
// 用法：bun run scripts/fetch-iroh-native.ts win-x64 | win-arm64
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

const TARGETS: Record<string, string> = {
  'win-x64': '@number0/iroh-win32-x64-msvc',
  'win-arm64': '@number0/iroh-win32-arm64-msvc',
}

const target = process.argv[2] ?? ''
const pkg = TARGETS[target]
if (!pkg) {
  console.error(`fetch-iroh-native: unknown target "${target}" (expected ${Object.keys(TARGETS).join(' | ')})`)
  process.exit(1)
}

const desktopDir = resolve(import.meta.dir, '../apps/desktop')
const irohPkgPath = join(desktopDir, 'node_modules/@number0/iroh/package.json')
if (!existsSync(irohPkgPath)) {
  console.error(`fetch-iroh-native: ${irohPkgPath} not found; run bun install first`)
  process.exit(1)
}
const irohPkg = JSON.parse(readFileSync(irohPkgPath, 'utf8')) as { version: string }
const version = irohPkg.version
const destination = join(desktopDir, 'node_modules', ...pkg.split('/'))

if (existsSync(join(destination, 'package.json'))) {
  console.log(`fetch-iroh-native: ${pkg}@${version} already present`)
  process.exit(0)
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const staging = mkdtempSync(join(tmpdir(), 'nioma-iroh-'))
try {
  console.log(`fetch-iroh-native: downloading ${pkg}@${version}`)
  execFileSync(npm, ['pack', `${pkg}@${version}`, '--pack-destination', staging], { stdio: 'inherit' })
  const archive = readdirSync(staging).find((name) => name.endsWith('.tgz'))
  if (!archive) throw new Error(`npm pack produced no tarball for ${pkg}@${version}`)
  execFileSync('tar', ['-xzf', join(staging, archive), '-C', staging], { stdio: 'inherit' })
  const unpacked = join(staging, 'package')
  if (!existsSync(join(unpacked, 'package.json'))) throw new Error('unexpected tarball layout')
  mkdirSync(dirname(destination), { recursive: true })
  rmSync(destination, { recursive: true, force: true })
  renameSync(unpacked, destination)
  console.log(`fetch-iroh-native: installed ${pkg}@${version} -> ${destination}`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
