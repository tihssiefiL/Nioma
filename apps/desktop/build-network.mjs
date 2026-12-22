import { existsSync, mkdirSync, readdirSync, rmSync, statSync, renameSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

// The optional native module is built from the adjacent private mobile repo.
const source = fileURLToPath(new URL('../../../Nioma-Remote/desktop-network/', import.meta.url))
const out = fileURLToPath(new URL('./resources/network/', import.meta.url))
const suffix = { darwin: 'dylib', linux: 'so', win32: 'dll' }[process.platform]
const dest = join(out, `nioma-${process.platform}-${process.arch}.${suffix}`)
if (existsSync(source)) {
  mkdirSync(out, { recursive: true })
  const modified = existsSync(dest) ? statSync(dest).mtimeMs : 0
  const stale = [source, join(source, '../tailnet')].some(dir => readdirSync(dir).some(file =>
    /\.(go|mod|sum)$/.test(file) && statSync(join(dir,file)).mtimeMs > modified))
  if (!modified || stale) {
    const tmp = join(out, `network-${process.pid}.${suffix}`)
    execFileSync('go', ['build', '-tags', 'ts_omit_logtail', '-buildmode=c-shared', '-ldflags=-s -w', '-o', tmp, '.'],
      { cwd: source, env: { ...process.env, CGO_ENABLED: '1' }, stdio: 'inherit' })
    renameSync(tmp, dest)
    // go build -buildmode=c-shared 会在产物旁生成同名 cgo 头文件，Koffi 只用动态库。
    rmSync(tmp.replace(/\.(dylib|so|dll)$/, '.h'), { force: true })
  }
} else if (!existsSync(dest)) {
  console.warn('未找到内嵌 Tailscale 模块，此构建无法启用手机远程连接。')
}
