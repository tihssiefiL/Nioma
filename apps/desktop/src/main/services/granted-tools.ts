import { existsSync, readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { globSync } from 'node:fs'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
import { assertInsideGrant, resolveWorkspacePath, toReal, type WorkspaceGrant } from './workspace'
import { contentVersion, coordinationKey, type FileAccessTracker } from './file-coordination'

/**
 * 把工具参数里的路径解析成授权检查用的绝对路径。
 *
 * 相对路径必须基于**当前会话工作目录**（运行时传入的 ctx.cwd = 当前授权工作目录 /
 * 项目根）解析，而不是运行时进程的 process.cwd()：多项目 / 多会话共用一个
 * utilityProcess 时，进程 cwd 与项目根无关，按它解析会把合法的项目内相对路径
 * 误报成 PATH_OUTSIDE_GRANT，也会让不同项目的相对路径解析错位。
 * 规则统一在 workspace.resolveWorkspacePath，结果证据探针复用同一实现。
 */
const resolveToolPath = resolveWorkspacePath

export interface GrantedReadVirtualOperations {
  /** 返回 null 表示不是虚拟受控路径，走正常磁盘校验。 */
  readFile?: (path: string) => Promise<Buffer | null>
  access?: (path: string) => Promise<boolean | null>
}

export function createGrantedReadTool(
  grants: WorkspaceGrant[],
  pi: PiModule,
  tracker?: FileAccessTracker,
  virtual?: GrantedReadVirtualOperations,
): ToolDefinition {
  return pi.createReadTool('.', {
    operations: {
      readFile: async (path) => {
        assertInsideGrant(path, grants)
        if (virtual?.readFile) {
          const resolved = await virtual.readFile(path)
          if (resolved !== null) {
            tracker?.observe(coordinationKey(path), contentVersion(resolved))
            return resolved
          }
        }
        const buffer = readFileSync(path)
        // 记录本运行观察到的文件版本：并发保护在 write 前据此判断是否已被他人修改。
        tracker?.observe(coordinationKey(path), contentVersion(buffer))
        // 记录请求字面路径与真实目标的对应关系，供写入时发现链接切换。
        tracker?.observeAlias(resolve(path), coordinationKey(path))
        return buffer
      },
      access: async (path) => {
        assertInsideGrant(path, grants)
        if (virtual?.access) {
          const handled = await virtual.access(path)
          if (handled !== null) {
            if (!handled) throw new Error(`文件不存在: ${path}`)
            return
          }
        }
        if (!existsSync(path)) throw new Error(`文件不存在: ${path}`)
      },
      // 不提供 createReadStream：Pi 的 read 工具在有流实现时会绕过 readFile，
      // 这里必须走 readFile 才能在读取时记录版本快照（并发写保护依赖它）。
    },
  })
}

export function createGrantedGrepTool(grants: WorkspaceGrant[], pi: PiModule): ToolDefinition {
  const baseRoot = grants[0]?.root ?? '.'
  const raw = pi.createGrepTool(baseRoot, {
    operations: {
      isDirectory: (path) => {
        assertInsideGrant(path, grants)
        try {
          return statSync(path).isDirectory()
        } catch {
          throw new Error(`路径不存在: ${path}`)
        }
      },
    },
  })

  return {
    ...raw,
    async execute(toolCallId, args, signal, onUpdate, ctx) {
      const requestedArg = (args as { path?: unknown }).path
      const requested =
        typeof requestedArg === 'string' && requestedArg.trim().length > 0 ? requestedArg : '.'
      // 当前会话工作目录 = 项目根 / 授权根；ctx.cwd 缺失或为空时退到授权根（永不使用进程 cwd）。
      const cwd = ctx?.cwd || baseRoot
      assertInsideGrant(toReal(resolveToolPath(requested, cwd)), grants)
      // 必须把 ctx 原样转发给 Pi 的 grep 实现：它用 `ctx?.cwd || cwd` 解析相对路径，
      // 之前这里丢掉 ctx，导致实际搜索路径也按进程 cwd 解析。
      // （Pi 的 AgentTool.execute 类型声明省略了运行时仍会接收的 ctx 参数，这里显式转发。）
      const forward = raw.execute as unknown as (
        toolCallId: string,
        params: unknown,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: unknown,
      ) => ReturnType<typeof raw.execute>
      return forward(toolCallId, args, signal, onUpdate, ctx)
    },
  }
}

export function createGrantedFindTool(grants: WorkspaceGrant[], pi: PiModule): ToolDefinition {
  return pi.createFindTool('.', {
    operations: {
      exists: (path) => {
        try {
          assertInsideGrant(path, grants)
          return existsSync(path)
        } catch {
          return false
        }
      },
      glob: (pattern, cwd, options) => {
        assertInsideGrant(cwd, grants)
        const results = globSync(pattern, { cwd, exclude: options.ignore })
        return options.limit > 0 ? results.slice(0, options.limit) : results
      },
    },
  })
}
