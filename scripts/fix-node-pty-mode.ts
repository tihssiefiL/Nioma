/**
 * 修复 node-pty 预编译的 `spawn-helper` 可执行位。
 *
 * node-pty 1.1.0 的 npm tarball 把 darwin 的 `prebuilds/<平台>-<架构>/spawn-helper`
 * 打成 0644，而 `pty.node` 是直接 `execv` 它来 fork 伪终端（`src/unix/pty.cc`），
 * 权限位缺失时 `pty.spawn()` 只会抛出 `Error: posix_spawnp failed.`，没有任何
 * 提示指向文件权限。bun 解包不会补位，安装脚本被拦截时也不会有人补。
 *
 * 用法：
 *   bun run scripts/fix-node-pty-mode.ts
 *
 * 幂等：已可执行时只做一次 stat 就退出。非 darwin 无操作。
 */
import { accessSync, chmodSync, constants, existsSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'

const PROJECT_ROOT = resolve(import.meta.dir, '..')

if (process.platform !== 'darwin') {
  process.exit(0)
}

const require = createRequire(resolve(PROJECT_ROOT, 'apps', 'desktop', 'package.json'))
const packageDir = dirname(require.resolve('node-pty/package.json'))
const helper = join(packageDir, 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper')

if (!existsSync(helper)) {
  // 依赖被裁剪或换了安装方式，交给真正用到终端时的加载错误处理。
  process.exit(0)
}

try {
  accessSync(helper, constants.X_OK)
  process.exit(0)
} catch {
  // 没有执行位，补回 0755（保留 owner 写权限）。
}

const mode = statSync(helper).mode & 0o777
chmodSync(helper, mode | 0o111)
console.log(`[fix-node-pty-mode] chmod +x ${helper}`)
