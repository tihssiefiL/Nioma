// 仅用于隔离的临时测试夹具。Windows chmod 不支持拒绝读或禁止在目录内创建文件。
import { execFileSync } from 'node:child_process'
import { chmodSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, relative, sep } from 'node:path'

const denied = new Set<string>()
export function setFixtureMode(path: string, mode: number): void {
  if (process.platform !== 'win32') return chmodSync(path, mode)
  const rights = mode === 0 ? 'RD,WD,AD' : mode === 0o555 ? 'DC,WD,AD' : mode === 0o400 ? 'WD,AD,DE' : mode === 0o500 ? 'WD,AD' : ''
  if (!rights && !denied.has(path)) return
  const rel = relative(realpathSync.native(tmpdir()), realpathSync.native(path))
  if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error('Expected a temporary fixture')
  const account = execFileSync('whoami.exe', [], { encoding: 'utf8' }).trim()
  if (rights) {
    if (denied.has(path)) return
    execFileSync('icacls.exe', [path, '/deny', `${account}:(${rights})`])
    denied.add(path)
  } else {
    execFileSync('icacls.exe', [path, '/remove:d', account])
    denied.delete(path)
  }
}
