/**
 * 构建 nioma-core 并按平台/架构复制到桌面资源目录：
 *   bun run scripts/build-rust.ts [--release]
 * 产物：apps/nioma-core/target/<profile>/nioma-core(.exe)
 *      apps/desktop/resources/core/<platform>-<arch>/nioma-core(.exe)
 * 仅构建与复制，不修改 electron-builder.yml（打包签名/公证接入留待发布阶段）。
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

const release = process.argv.includes('--release')
const workspace = resolve('apps/nioma-core')
const profile = release ? 'release' : 'debug'
const exe = process.platform === 'win32' ? 'nioma-core.exe' : 'nioma-core'
const env = { ...process.env, CARGO_HOME: process.env.CARGO_HOME ?? resolve('.temp', 'cargo-home') }

const args = ['build', '--bin', 'nioma-core', ...(release ? ['--release'] : [])]
console.log(`[build-rust] cargo ${args.join(' ')} (cwd=${workspace})`)
const build = spawnSync('cargo', args, { cwd: workspace, stdio: 'inherit', env })
if (build.status !== 0) process.exit(build.status ?? 1)

const built = join(workspace, 'target', profile, exe)
if (!existsSync(built)) {
  console.error(`[build-rust] 构建产物缺失：${built}`)
  process.exit(1)
}

const version = spawnSync(built, ['--version'], { encoding: 'utf8' })
if (version.status !== 0) {
  console.error(`[build-rust] --version 校验失败：${version.stderr}`)
  process.exit(1)
}
const contract = spawnSync(built, ['--print-contract'], { encoding: 'utf8' })
if (contract.status !== 0 || !contract.stdout.includes('"protocolVersion": "0.1"')) {
  console.error(`[build-rust] --print-contract 校验失败：${contract.stderr}`)
  process.exit(1)
}

const targetDir = resolve('apps/desktop/resources/core', `${process.platform}-${process.arch}`)
mkdirSync(targetDir, { recursive: true })
const target = join(targetDir, exe)
copyFileSync(built, target)
if (process.platform !== 'win32') chmodSync(target, 0o755)
const sizeMb = (statSync(target).size / 1048576).toFixed(2)
console.log(`[build-rust] ${version.stdout.trim()} → ${target} (${sizeMb} MiB)`)
