import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs'
import { globSync } from 'node:fs'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
import { assertInsideGrant, toReal, type WorkspaceGrant } from './workspace'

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
  const raw = pi.createGrepTool('.', {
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
      const searchDir =
        typeof (args as { path?: unknown }).path === 'string'
          ? ((args as { path: string }).path as string)
          : '.'
      assertInsideGrant(toReal(searchDir === '.' ? '.' : searchDir), grants)
      void ctx
      void toolCallId
      return raw.execute(toolCallId, args as never, signal)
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
