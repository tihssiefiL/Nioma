import { lstat, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { builtin, stable } from './pi-loader'
import { compareVersions } from './update-check'

// Older Nioma releases discarded obsolete versions from active.json. Only
// reclaim directories matching the exact manifest written by installPi.
async function ownedSdk(dir: string, version: string) {
  const path = join(dir, 'package.json')
  if (!(await lstat(dir)).isDirectory() || !(await lstat(path)).isFile()) return false
  const pkg = JSON.parse(await readFile(path, 'utf8'))
  return pkg.private === true && Object.keys(pkg).length === 2 &&
    Object.keys(pkg.dependencies ?? {}).length === 4 &&
    ['pi-agent-core', 'pi-ai', 'pi-coding-agent', 'pi-mcp'].every(
      name => pkg.dependencies['@earendil-works/' + name] === version,
    )
}

export async function cleanPiVersions(root: string, requested: string[] | undefined) {
  const removed: string[] = []
  const failed: string[] = []
  if (!(await lstat(root)).isDirectory()) throw Error('SDK 目录无效')
  const versions = requested ?? (await readdir(root)).filter(v => stable(v) && compareVersions(v, builtin) <= 0)
  for (const version of versions) {
    if (!stable(version)) continue
    const dir = join(root, version)
    try {
      if (!(await ownedSdk(dir, version))) {
        if (requested) failed.push(version)
        continue
      }
      await rm(dir, { recursive: true, maxRetries: 2 })
      removed.push(version)
    } catch (error) {
      if (requested || (error as NodeJS.ErrnoException).code !== 'ENOENT') failed.push(version)
    }
  }
  return { removed, failed }
}
