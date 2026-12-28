import { describe, expect, it, vi } from 'vitest'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { withStrictArgumentGuard } from './granted-write-tools'

function fakeTool(
  name: string,
  execute = vi.fn(async (..._args: unknown[]) => ({ content: [{ type: 'text', text: 'ok' }] })),
): ToolDefinition {
  return { name, description: name, parameters: {} as never, execute } as unknown as ToolDefinition
}

describe('withStrictArgumentGuard（第二十一轮：不完整工具参数保护）', () => {
  it('write 缺少 content 或参数不是对象时绝不调用底层写入', async () => {
    const execute = vi.fn(async (..._args: unknown[]) => ({ content: [] }))
    const guarded = withStrictArgumentGuard(fakeTool('write', execute))
    await expect(guarded.execute('c1', null as never, undefined, undefined, {} as never)).rejects.toThrow(
      /INVALID_TOOL_ARGUMENTS/,
    )
    await expect(
      guarded.execute('c1', { path: 'a.txt' } as never, undefined, undefined, {} as never),
    ).rejects.toThrow(/INVALID_TOOL_ARGUMENTS/)
    await expect(
      guarded.execute('c1', { path: '', content: 'x' } as never, undefined, undefined, {} as never),
    ).rejects.toThrow(/INVALID_TOOL_ARGUMENTS/)
    await expect(
      guarded.execute('c1', { path: 'a.txt', content: 123 } as never, undefined, undefined, {} as never),
    ).rejects.toThrow(/INVALID_TOOL_ARGUMENTS/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('edit 缺少 edits / oldText 为空 / newText 非字符串时不执行', async () => {
    const execute = vi.fn(async (..._args: unknown[]) => ({ content: [] }))
    const guarded = withStrictArgumentGuard(fakeTool('edit', execute))
    await expect(
      guarded.execute('c1', { path: 'a.ts', edits: [] } as never, undefined, undefined, {} as never),
    ).rejects.toThrow(/INVALID_TOOL_ARGUMENTS/)
    await expect(
      guarded.execute(
        'c1',
        { path: 'a.ts', edits: [{ oldText: '', newText: 'x' }] } as never,
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow(/INVALID_TOOL_ARGUMENTS/)
    await expect(
      guarded.execute(
        'c1',
        { path: 'a.ts', edits: [{ oldText: 'a', newText: null }] } as never,
        undefined,
        undefined,
        {} as never,
      ),
    ).rejects.toThrow(/INVALID_TOOL_ARGUMENTS/)
    expect(execute).not.toHaveBeenCalled()
  })

  it('合法参数原样传给底层工具', async () => {
    const execute = vi.fn(async (..._args: unknown[]) => ({ content: [] }))
    const guarded = withStrictArgumentGuard(fakeTool('write', execute))
    await guarded.execute(
      'c1',
      { path: 'a.txt', content: '' } as never,
      undefined,
      undefined,
      {} as never,
    )
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[1]).toEqual({ path: 'a.txt', content: '' })
  })
})
