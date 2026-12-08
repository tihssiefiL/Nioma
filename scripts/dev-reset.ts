/**
 * 开发期“模拟首次安装”。
 *
 * 把开发配置目录（默认 `~/.nioma-dev`）改名备份，然后重启 dev，
 * 启动后没有渠道、项目、会话与偏好，走的就是真实的首次引导。
 *
 * 用法：
 *   bun run dev:reset            备份后清空，并启动 dev
 *   bun run dev:reset --purge    不保留备份，直接删除
 *   bun run dev:reset --no-dev   只清空，不启动 dev
 *   bun run dev:reset --force    目标是正式目录 ~/.nioma 时才需要
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getConfigDir } from '../apps/desktop/src/main/config-paths'
import { isProductionConfigDir, resetDevData } from '../apps/desktop/src/main/services/dev-data-reset'

const args = process.argv.slice(2)
const purge = args.includes('--purge')
const skipDev = args.includes('--no-dev')
const allowProduction = args.includes('--force')

// 和 `bun run dev` 保持同一套目录规则：显式 NIOMA_HOME 优先，否则开发态走
// `.nioma-dev`。不设这一步，下面算出来的就是正式目录，清理动作会打偏。
if (!process.env.NIOMA_HOME) process.env.NIOMA_DEV = '1'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const configDir = getConfigDir()

if (isProductionConfigDir(configDir) && !allowProduction) {
  console.error(`目标是正式数据目录：${configDir}`)
  console.error('清空它会丢掉已安装版本里真实的渠道与密钥。确实要清就加 --force。')
  process.exit(1)
}

console.log(`配置目录：${configDir}`)

const result = resetDevData({
  configDir,
  mode: purge ? 'purge' : 'backup',
  allowProduction,
})

if (result.cleared === null) {
  console.log('目录本来就不存在，启动后就是首次安装状态。')
} else if (result.backupPath) {
  console.log(`已备份到：${result.backupPath}`)
  console.log(`想还原：先删掉重启后新建的同名目录，再把备份目录改名回 ${configDir}`)
} else {
  console.log('已删除，没有保留备份。')
}

// 第一次切换到独立开发目录时，用户已有的配置还在 `~/.nioma` 里。这里只提示，
// 不自动拷贝：把正式数据带进开发态应该是人的决定。
const productionDir = resolve(dirname(configDir), '.nioma')
if (result.cleared === null && basename(configDir) !== '.nioma' && existsSync(productionDir)) {
  console.log(`想沿用现有配置而不是从零开始：cp -r "${productionDir}" "${configDir}"`)
}

if (skipDev) {
  process.exit(0)
}

const bun = basename(process.execPath).toLowerCase().startsWith('bun') ? process.execPath : 'bun'
const child = spawn(bun, ['run', 'dev'], { cwd: repoRoot, stdio: 'inherit' })
child.on('exit', (code) => process.exit(code ?? 0))
child.on('error', (error) => {
  console.error('启动 dev 失败：', error.message)
  process.exit(1)
})
