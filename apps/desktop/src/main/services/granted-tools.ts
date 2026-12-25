import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { globSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
import { assertInsideGrant, toReal, type WorkspaceGrant } from './workspace'

/**
 * 把工具参数里的路径解析成授权检查用的绝对路径。
 *
 * 相对路径必须基于**当前会话工作目录**（运行时传入的 ctx.cwd = 当前授权工作目录 /
 * 项目根）解析，而不是运行时进程的 process.cwd()：多项目 / 多会话共用一个
 * utilityProcess 时，进程 cwd 与项目根无关，按它解析会把合法的项目内相对路径
 * 误报成 PATH_OUTSIDE_GRANT，也会让不同项目的相对路径解析错位。
 */
function resolveToolPath(requested: string, cwd: string): string {
  const raw = requested.trim()
  if (!raw || raw === '.') return cwd
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) return join(homedir(), raw.slice(2))
  return isAbsolute(raw) ? raw : resolve(cwd, raw)
}

export function createGrantedReadTool(grants: WorkspaceGrant[], pi: PiModule): ToolDefinition {
  return pi.createReadTool('.', {
    operations: {
      readFile: async (path) => {
        assertInsideGrant(path, grants)
        return readFileSync(path)
      },
      access: async (path) => {
        assertInsideGrant(path, grants)
        if (!existsSync(path)) throw new Error(`文件不存在: ${path}`)
      },
      createReadStream: (path) => {
        assertInsideGrant(path, grants)
        const nodeStream = createReadStream(path)

        async function* toChunks(): AsyncIterable<Uint8Array> {
          for await (const chunk of nodeStream) {
            yield chunk as Buffer
          }
        }

        return toChunks()
      },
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
