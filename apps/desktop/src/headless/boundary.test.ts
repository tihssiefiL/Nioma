import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

/** H0 架构守卫：Headless 入口及其传递依赖中不得出现 Electron import。 */
function collectRelativeImports(entry: string): string[] {
  const seen = new Set<string>()
  const stack = [resolve(fileURLToPath(new URL('.', import.meta.url)), entry)]
  const electronImports: string[] = []
  while (stack.length > 0) {
    const file = stack.pop()!
    if (seen.has(file)) continue
    seen.add(file)
    const source = readFileSync(file, 'utf8')
    const pattern = /(?:from\s+|import\s*)['"]([^'"]+)['"]/g
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1]!
      if (specifier === 'electron' || specifier.startsWith('electron/')) {
        electronImports.push(`${file} -> ${specifier}`)
        continue
      }
      if (!specifier.startsWith('.')) continue
      const base = resolve(dirname(file), specifier)
      const candidates = [base, `${base}.ts`, `${base}/index.ts`]
      const target = candidates.find((candidate) => {
        try {
          readFileSync(candidate)
          return true
        } catch {
          return false
        }
      })
      if (target) stack.push(target)
    }
  }
  return electronImports
}

describe('Headless 边界（H0/H1）', () => {
  it('主进程 services 不再直接 import electron', () => {
    const servicesDir = resolve(fileURLToPath(new URL('.', import.meta.url)), '../main/services')
    const allowed = new Set<string>([])
    const offenders: string[] = []
    const directAllowed: string[] = []
    const collect = (dir: string, prefix = ''): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          collect(resolve(dir, entry.name), `${prefix}${entry.name}/`)
          continue
        }
        if (!entry.name.endsWith('.ts') || entry.name.endsWith('.test.ts')) continue
        const source = readFileSync(resolve(dir, entry.name), 'utf8')
        if (!/from\s+['"]electron['"]/.test(source)) continue
        const rel = `${prefix}${entry.name}`
        if (allowed.has(rel)) directAllowed.push(rel)
        else offenders.push(rel)
      }
    }
    collect(servicesDir)
    expect(offenders).toEqual([])
    expect(directAllowed).toEqual([])
  })

  it('headless 入口与传递依赖不 import electron', () => {
    expect(collectRelativeImports('entry.ts')).toEqual([])
    expect(collectRelativeImports('server.ts')).toEqual([])
  })

  it('已迁移的传输无关 IPC 路由模块不 import electron', () => {
    for (const file of [
      '../main/ipc/session.ts',
      '../main/ipc/attachments.ts',
      '../main/ipc/backup-task.ts',
      '../main/ipc/update.ts',
      '../main/ipc/services.ts',
      '../main/ipc/schedule.ts',
      '../main/ipc/execution-records.ts',
      '../main/ipc/plugin.ts',
      '../main/ipc/worker.ts',
      '../main/ipc/git.ts',
      '../main/ipc/analysis.ts',
      '../main/ipc/projects.ts',
      '../main/ipc/files.ts',
      '../main/ipc/diagnostics.ts',
      '../main/ipc/grants.ts',
      '../main/ipc/pi-sdk.ts',
      '../main/ipc/references.ts',
      '../main/ipc/credentials.ts',
      '../main/ipc/remote.ts',
      '../main/ipc/handoff.ts',
      '../main/ipc/usage.ts',
      '../main/ipc/channels.ts',
      '../main/ipc/memory.ts',
      '../main/ipc/mcp.ts',
      '../main/ipc/library.ts',
      '../main/ipc/search-index.ts',
      '../main/ipc/store-recovery.ts',
      '../main/ipc/disk.ts',
      '../main/ipc/skill.ts',
      '../main/ipc/clipboard.ts',
    ]) {
      expect(collectRelativeImports(file), file).toEqual([])
    }
  })
})
