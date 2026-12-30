/**
 * Round 24.3 隔离工作区：每个任务独立临时目录，工具全部走无副作用 Mock 处理器。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  MockWorkspace,
  createWorkspaceToolHandlers,
  type MockWorkspaceSeed,
  type WorkspaceCallRecord,
} from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'

export interface IsolatedTaskWorkspace {
  root: string
  readFixtureFile(relativePath: string): string | null
  cleanup(): void
  listFixtureFiles(): string[]
}

/** 只写入隔离目录；拒绝逃逸路径；清理时整体删除。 */
export function createIsolatedTaskWorkspace(seed: MockWorkspaceSeed, baseRoot?: string | null): IsolatedTaskWorkspace {
  const parent = baseRoot ?? tmpdir()
  mkdirSync(parent, { recursive: true })
  const root = mkdtempSync(join(parent, 'nioma-r24.3-'))
  const files = seed.files ?? {}
  for (const [path, content] of Object.entries(files)) {
    const target = resolve(root, path)
    const rel = relative(root, target)
    if (rel.startsWith('..') || rel.includes(`..${sep}`)) {
      throw new Error(`fixture 路径逃逸隔离工作区：${path}`)
    }
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
  return {
    root,
    readFixtureFile(relativePath: string): string | null {
      const target = resolve(root, relativePath)
      const rel = relative(root, target)
      if (rel.startsWith('..') || rel.includes(`..${sep}`)) return null
      try {
        return readFileSync(target, 'utf8')
      } catch {
        return null
      }
    },
    listFixtureFiles(): string[] {
      return Object.keys(files)
    },
    cleanup(): void {
      rmSync(root, { recursive: true, force: true })
    },
  }
}

/**
 * 真实评测用无副作用工具执行器：所有工具仅操作内存 MockWorkspace 与隔离目录 fixture，
 * 不访问真实 shell、网络、真实项目文件或用户 MCP。
 */
export function createSideEffectFreeToolExecutor(seed: MockWorkspaceSeed): {
  workspace: MockWorkspace
  execute(name: string, args: Record<string, unknown>): Promise<{ ok: boolean; result?: unknown; error?: string }>
} {
  const workspace = new MockWorkspace(seed)
  const handlers = createWorkspaceToolHandlers(workspace) as unknown as Record<
    string,
    (args: Record<string, unknown>) => unknown
  >
  return {
    workspace,
    async execute(name, args) {
      try {
        const result = handlers[name]?.(args)
        return { ok: true, result }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    },
  }
}

export type { WorkspaceCallRecord }
