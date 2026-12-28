import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import * as pi from '@earendil-works/pi-coding-agent'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import * as Type from 'typebox'
import {
  DEFAULT_TOOL_TIMEOUT_MS,
  TASK_REMINDER_INTERVAL,
  REPEAT_LIMIT,
  SPILL_PREVIEW,
  SPILL_THRESHOLD,
  cleanSpillDirs,
  createToolGuard,
  spillPreview,
  PLAN_GATED_TOOLS,
  applyToolPipeline,
  timeoutForTool,
  withPlanGate,
  withSpill,
  withTimeout,
} from './tool-governance'
import { extractText } from './tool-events'

let tempDir: string | null = null

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true })
  tempDir = null
})

function spillDir(): string {
  tempDir = mkdtempSync(join(tmpdir(), 'nioma-spill-'))
  return join(tempDir, 'nested', 'spill')
}

/** Fake tool returning a fixed text result, with stable details. */
function fakeTool(
  name: string,
  text: string,
  opts: { isError?: boolean } = {},
): ToolDefinition {
  return pi.defineTool({
    name,
    label: name,
    description: 'test tool',
    parameters: Type.Object({ q: Type.Optional(Type.String()) }),
    execute: async () => ({
      content: [{ type: 'text' as const, text }],
      details: { marker: name },
      ...(opts.isError ? { isError: true } : {}),
    }),
  })
}

function call(tool: ToolDefinition, id: string, args: unknown = {}) {
  return tool.execute(id, args as never, undefined, undefined, undefined as never)
}

describe('withSpill', () => {
  it('passes short outputs through untouched and writes nothing', async () => {
    const dir = spillDir()
    const tool = withSpill(fakeTool('read', 'short output'), dir)

    const result = await call(tool, 't1')

    expect(extractText(result.content)).toBe('short output')
    expect(existsSync(dir)).toBe(false)
  })

  it('passes output exactly at the threshold through', async () => {
    const dir = spillDir()
    const text = 'x'.repeat(SPILL_THRESHOLD)
    const tool = withSpill(fakeTool('read', text), dir)

    const result = await call(tool, 't1')

    expect(extractText(result.content)).toBe(text)
    expect(existsSync(dir)).toBe(false)
  })

  it('spills oversized output to disk with preview + locator', async () => {
    const dir = spillDir()
    const text = 'y'.repeat(SPILL_THRESHOLD + 1)
    const tool = withSpill(fakeTool('read', text), dir)

    const result = await call(tool, 'call-42')
    const inline = extractText(result.content)

    const edge = SPILL_PREVIEW / 2
    expect(inline.startsWith('y'.repeat(edge))).toBe(true)
    expect(inline).toContain(`完整内容已落盘：${join(dir, 'call-42.txt')}`)
    expect(inline).toContain(String(text.length))
    expect(inline).toContain('offset/limit')
    expect(inline.length).toBeLessThan(text.length)
    expect(readFileSync(join(dir, 'call-42.txt'), 'utf8')).toBe(text)
  })

  it('keeps the tail of the output, not just the head', async () => {
    const dir = spillDir()
    // Distinct head and tail so a head-only preview would miss the conclusion.
    const text = `HEAD:${'a'.repeat(SPILL_THRESHOLD)}:TAIL:the failing test is here`
    const tool = withSpill(fakeTool('bash', text), dir)

    const inline = extractText((await call(tool, 't1')).content)

    expect(inline).toContain('HEAD:')
    expect(inline).toContain('the failing test is here')
    expect(inline).toContain('中间省略')
  })

  it('keeps the original result when the spill file cannot be written', async () => {
    // A path whose parent is a regular file cannot be a directory, so the
    // spill write fails; the successful call must still return its output.
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-spill-blocked-'))
    const blocker = join(tempDir, 'blocker')
    writeFileSync(blocker, 'not a directory')
    const text = 'w'.repeat(SPILL_THRESHOLD + 1)
    const tool = withSpill(fakeTool('read', text), join(blocker, 'spill'))

    const result = await call(tool, 't1')

    expect(extractText(result.content)).toBe(text)
    expect(result.isError).toBeUndefined()
  })

  it('renders a preview with both ends and the omitted count', () => {
    const edge = SPILL_PREVIEW / 2
    const text = `${'h'.repeat(edge)}${'m'.repeat(500)}${'t'.repeat(edge)}`

    const preview = spillPreview(text, '/tmp/x.txt')

    expect(preview.startsWith('h'.repeat(edge))).toBe(true)
    expect(preview).toContain('t'.repeat(edge))
    expect(preview).toContain('中间省略 500 字符')
    expect(preview).toContain(`共 ${text.length} 字符`)
  })

  it('preserves details and isError on spill', async () => {
    const dir = spillDir()
    const tool = withSpill(fakeTool('bash', 'z'.repeat(SPILL_THRESHOLD + 5), { isError: true }), dir)

    const result = await call(tool, 't1')

    expect(result.details).toEqual({ marker: 'bash' })
    expect(result.isError).toBe(true)
  })

  it('sanitizes unsafe tool call ids in the spill filename', async () => {
    const dir = spillDir()
    const tool = withSpill(fakeTool('read', 'a'.repeat(SPILL_THRESHOLD + 1)), dir)

    const result = await call(tool, '../../evil id')
    const inline = extractText(result.content)

    expect(inline).toContain(join(dir, '______evil_id.txt'))
    expect(existsSync(join(dir, '______evil_id.txt'))).toBe(true)
    expect(inline).not.toContain('..')
  })
})

describe('createToolGuard', () => {
  it('does not remind before the repeat limit', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'ok'))

    for (let i = 1; i < REPEAT_LIMIT; i += 1) {
      const result = await call(tool, `t${i}`, { q: 'same' })
      expect(extractText(result.content)).toBe('ok')
    }
  })

  it('appends a reminder on the Nth consecutive identical call', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'ok'))

    let result = await call(tool, 't1', { q: 'same' })
    result = await call(tool, 't2', { q: 'same' })
    result = await call(tool, 't3', { q: 'same' })

    const text = extractText(result.content)
    expect(text).toContain('ok')
    expect(text).toContain('[系统提醒]')
    expect(text).toContain('连续重复调用 3 次')
    expect(result.details).toEqual({ marker: 'read' })
  })

  it('keeps reminding and counts up beyond the limit', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'ok'))

    for (let i = 0; i < REPEAT_LIMIT; i += 1) await call(tool, `t${i}`, { q: 'same' })
    const result = await call(tool, 't4', { q: 'same' })

    expect(extractText(result.content)).toContain('连续重复调用 4 次')
  })

  it('resets the counter when args change', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'ok'))

    await call(tool, 't1', { q: 'a' })
    await call(tool, 't2', { q: 'a' })
    await call(tool, 't3', { q: 'b' })
    const result = await call(tool, 't4', { q: 'a' })

    expect(extractText(result.content)).not.toContain('[系统提醒]')
  })

  it('shares state across tools: interleaved calls break the streak', async () => {
    const guard = createToolGuard()
    const read = guard(fakeTool('read', 'ok'))
    const grep = guard(fakeTool('grep', 'ok'))

    await call(read, 't1', { q: 'same' })
    await call(read, 't2', { q: 'same' })
    await call(grep, 't3', { q: 'same' })
    const result = await call(read, 't4', { q: 'same' })

    expect(extractText(result.content)).not.toContain('[系统提醒]')
  })

  it('handles non-array content by wrapping the reminder', async () => {
    const guard = createToolGuard()
    const tool = guard({
      ...fakeTool('read', 'ok'),
      execute: async () => ({ content: 'plain string' as never, details: { marker: 'read' } }),
    })

    await call(tool, 't1', {})
    await call(tool, 't2', {})
    const result = await call(tool, 't3', {})

    expect(extractText(result.content)).toContain('[系统提醒]')
  })
})

describe('cleanSpillDirs', () => {
  const DAY = 24 * 60 * 60 * 1000

  function seedDir(root: string, name: string, ageMs: number, now: number): string {
    const path = join(root, name)
    mkdirSync(path, { recursive: true })
    writeFileSync(join(path, 'out.txt'), 'x')
    const t = (now - ageMs) / 1000
    utimesSync(path, t, t)
    return path
  }

  it('removes only directories older than the max age', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-clean-'))
    const now = Date.now()
    const old = seedDir(tempDir, 'run-old', 8 * DAY, now)
    const recent = seedDir(tempDir, 'run-recent', 1 * DAY, now)

    const removed = cleanSpillDirs(tempDir, 7 * DAY, now)

    expect(removed).toBe(1)
    expect(existsSync(old)).toBe(false)
    expect(existsSync(recent)).toBe(true)
  })

  it('ignores plain files and missing roots', () => {
    tempDir = mkdtempSync(join(tmpdir(), 'nioma-clean-'))
    const now = Date.now()
    const file = join(tempDir, 'stray.txt')
    writeFileSync(file, 'x')
    utimesSync(file, (now - 30 * DAY) / 1000, (now - 30 * DAY) / 1000)

    expect(cleanSpillDirs(tempDir, 7 * DAY, now)).toBe(0)
    expect(existsSync(file)).toBe(true)
    expect(cleanSpillDirs(join(tempDir, 'nope'), 7 * DAY, now)).toBe(0)
  })
})
describe('withTimeout', () => {
  /** Tool that never settles on its own; records the signal it received. */
  function hangingTool(name = 'web_fetch', seen?: { signal?: AbortSignal }) {
    return {
      ...fakeTool(name, ''),
      execute: async (
        _id: string,
        _args: unknown,
        signal?: AbortSignal,
        onUpdate?: (update: { content: { type: 'text'; text: string }[] }) => void,
      ) => {
        if (seen) seen.signal = signal
        onUpdate?.({ content: [{ type: 'text' as const, text: 'partial-progress' }] })
        return new Promise<never>(() => undefined)
      },
    } as unknown as ToolDefinition
  }

  it('passes a fast result through untouched', async () => {
    const tool = withTimeout(fakeTool('read', 'ok'), 1_000)

    const result = await call(tool, 't1')

    expect(extractText(result.content)).toBe('ok')
    expect(result.isError).toBeUndefined()
  })

  it('reports a readable timeout error instead of throwing', async () => {
    const tool = withTimeout(hangingTool(), 20)

    const result = await call(tool, 't1')

    expect(result.isError).toBe(true)
    const text = extractText(result.content)
    expect(text).toContain('TOOL_TIMEOUT')
    expect(text).toContain('已中止')
    expect(text).toContain('换一种做法')
  })

  it('includes the output already streamed before the timeout', async () => {
    const tool = withTimeout(hangingTool(), 20)

    const text = extractText((await call(tool, 't1')).content)

    expect(text).toContain('partial-progress')
  })

  it('aborts the underlying call so it stops working', async () => {
    const seen: { signal?: AbortSignal } = {}
    const tool = withTimeout(hangingTool('web_fetch', seen), 20)

    await call(tool, 't1')

    expect(seen.signal?.aborted).toBe(true)
  })

  it('propagates an outer abort as a rejection, not as a timeout', async () => {
    const controller = new AbortController()
    const tool = withTimeout(
      {
        ...fakeTool('read', ''),
        execute: async () => {
          controller.abort()
          throw new Error('cancelled by run')
        },
      } as unknown as ToolDefinition,
      5_000,
    )

    await expect(
      tool.execute('t1', {} as never, controller.signal, undefined, undefined as never),
    ).rejects.toThrow('cancelled by run')
  })

  it('treats a non-positive budget as "no wrapper"', () => {
    const tool = fakeTool('read', 'ok')

    expect(withTimeout(tool, 0)).toBe(tool)
  })

  it('gives long-running and interactive tools more room than the default', () => {
    expect(timeoutForTool('propose_plan')).toBe(0)
    expect(timeoutForTool('bash')).toBeGreaterThan(DEFAULT_TOOL_TIMEOUT_MS)
    // Must exceed the 600s answer window the broker enforces.
    expect(timeoutForTool('ask_user')).toBeGreaterThan(600_000)
    // Must exceed the 600s whole-batch deadline in delegation-service.
    expect(timeoutForTool('delegate_agents')).toBeGreaterThan(600_000)
    expect(timeoutForTool('some_mcp_tool')).toBe(DEFAULT_TOOL_TIMEOUT_MS)
  })
})

describe('withPlanGate', () => {
  function tool(name: string): ToolDefinition {
    return {
      name,
      label: name,
      description: '',
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: 'text' as const, text: `ran ${name}` }], details: {} }
      },
    } as unknown as ToolDefinition
  }

  it('blocks write until a plan is approved, then lets it through', async () => {
    let plan: string | undefined
    const gated = withPlanGate(tool('write'), { approvedPlan: () => plan })

    const blocked = await gated.execute(
      'call-1',
      {},
      undefined as never,
      undefined as never,
      undefined as never,
    )
    expect(blocked.isError).toBe(true)
    expect(extractText(blocked.content)).toContain('PLAN_REQUIRED')

    plan = 'plan-1'
    const allowed = await gated.execute(
      'call-2',
      {},
      undefined as never,
      undefined as never,
      undefined as never,
    )
    expect(allowed.isError).toBeUndefined()
    expect(extractText(allowed.content)).toBe('ran write')
  })

  it('covers edit and leaves read-only tools untouched', async () => {
    expect([...PLAN_GATED_TOOLS].sort()).toEqual(['edit', 'write'])

    const read = withPlanGate(tool('read'), { approvedPlan: () => undefined })
    const result = await read.execute(
      'call-3',
      {},
      undefined as never,
      undefined as never,
      undefined as never,
    )
    expect(result.isError).toBeUndefined()
    expect(extractText(result.content)).toBe('ran read')
  })
})

describe('applyToolPipeline', () => {
  function tool(name: string, run = async (): Promise<string> => 'ok'): ToolDefinition {
    return {
      name,
      label: name,
      description: '',
      parameters: Type.Object({}),
      async execute() {
        return { content: [{ type: 'text' as const, text: await run() }], details: {} }
      },
    } as unknown as ToolDefinition
  }

  function call(target: ToolDefinition) {
    return target.execute('call-1', {}, undefined as never, undefined as never, undefined as never)
  }

  it('gates write behind an approved plan and leaves read alone', async () => {
    let plan: string | undefined
    const [write, read] = applyToolPipeline([tool('write'), tool('read')], {
      spillRoot: '/tmp/nioma-pipeline',
      planApproval: true,
      approvedPlan: () => plan,
      guard: (item) => item,
    })

    const blocked = await call(write!)
    expect(blocked.isError).toBe(true)
    expect(extractText(blocked.content)).toContain('PLAN_REQUIRED')

    expect(extractText((await call(read!)).content)).toBe('ok')

    plan = 'plan-1'
    expect(extractText((await call(write!)).content)).toBe('ok')
  })

  it('does not gate anything when the session does not require a plan', async () => {
    const [write] = applyToolPipeline([tool('write')], {
      spillRoot: '/tmp/nioma-pipeline',
      planApproval: false,
      approvedPlan: () => undefined,
      guard: (item) => item,
    })

    expect(extractText((await call(write!)).content)).toBe('ok')
  })

  it('keeps the guard outermost so it still sees gated results', async () => {
    const seen: string[] = []
    const [write] = applyToolPipeline([tool('write')], {
      spillRoot: '/tmp/nioma-pipeline',
      planApproval: true,
      approvedPlan: () => undefined,
      guard: (item) => ({
        ...item,
        execute: async (...args: Parameters<ToolDefinition['execute']>) => {
          const result = await item.execute(...args)
          seen.push(extractText(result.content))
          return result
        },
      }),
    })

    await call(write!)
    // 门禁返回的错误也要经过 guard，否则“模型连续被拦”不会被识别为空转。
    expect(seen).toHaveLength(1)
    expect(seen[0]).toContain('PLAN_REQUIRED')
  })
})

describe('createToolGuard — 重复失败诊断（第五轮 P1）', () => {
  it('同一调用连续 3 次相同失败：追加停止原样重试的提示，保留原错误与 details', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('edit', 'Could not find the exact text in src/a.ts', { isError: true }))
    await call(tool, 't1', { q: 'same' })
    await call(tool, 't2', { q: 'same' })
    const result = await call(tool, 't3', { q: 'same' })
    const text = extractText(result.content)
    expect(text).toContain('Could not find the exact text in src/a.ts')
    expect(text).toContain('已连续失败 3 次')
    expect(text).toContain('停止原样重试')
    expect(result.isError).toBe(true)
    expect(result.details).toEqual({ marker: 'edit' })
  })

  it('低于重复阈值（2 次）不追加提示', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('read', 'not found', { isError: true }))
    await call(tool, 't1', { q: 'same' })
    const second = await call(tool, 't2', { q: 'same' })
    expect(extractText(second.content)).not.toContain('[系统提醒]')
  })

  it('参数相同但错误每次不同：不视为重复失败，不追加提示', async () => {
    const guard = createToolGuard()
    let n = 0
    const tool = guard({
      ...fakeTool('bash', 'x', { isError: true }),
      execute: async () => ({
        content: [{ type: 'text' as const, text: `error ${n++}` }],
        details: { marker: 'bash' },
        isError: true,
      }),
    })
    await call(tool, 't1', { q: 'same' })
    await call(tool, 't2', { q: 'same' })
    const third = await call(tool, 't3', { q: 'same' })
    expect(extractText(third.content)).not.toContain('[系统提醒]')
  })

  it('失败后恢复成功（文件变化后重新读取）：不把成功调用当成空转', async () => {
    const guard = createToolGuard()
    let n = 0
    const tool = guard({
      ...fakeTool('read', 'x'),
      execute: async () => {
        n += 1
        if (n <= 2) {
          return {
            content: [{ type: 'text' as const, text: 'File not found' }],
            details: {},
            isError: true,
          }
        }
        return { content: [{ type: 'text' as const, text: 'fresh content' }], details: {} }
      },
    })
    await call(tool, 't1', { q: 'same' })
    await call(tool, 't2', { q: 'same' })
    const third = await call(tool, 't3', { q: 'same' })
    expect(extractText(third.content)).toBe('fresh content')
    expect(extractText(third.content)).not.toContain('[系统提醒]')
  })
})

it('长任务跨工具提醒核对进度，完成后停止提醒', async () => {
  const guard = createToolGuard([])
  const plan = guard({ ...fakeTool('task_plan', ''), execute: async () => ({
    content: [], details: { saved: true, total: 1 },
  }) })
  const bash = guard(fakeTool('bash', 'ok'))
  const step = async (i: number) => extractText((await call(bash, String(i), { q: String(i) })).content)
  await call(plan, 'plan')
  for (let i = 1; i < TASK_REMINDER_INTERVAL; i++) expect(await step(i)).toBe('ok')
  expect(await step(TASK_REMINDER_INTERVAL)).toContain('task_set_status')
  await call(guard({ ...fakeTool('task_set_status', ''), execute: async () => ({
    content: [], details: { updated: true, id: 'a', status: 'completed' },
  }) }), 'done')
  for (let i = 1; i <= TASK_REMINDER_INTERVAL; i++) expect(await step(i)).toBe('ok')
})

describe('createToolGuard — 第九轮失败恢复与重复副作用治理', () => {
  it('失败结果追加可操作恢复建议（保留 isError 与 details）', async () => {
    const guard = createToolGuard()
    const tool = guard(fakeTool('edit', 'Could not find the exact text in src/a.ts', { isError: true }))
    const result = await call(tool, 't1', { q: 'a' })
    const text = extractText(result.content)
    expect(text).toContain('Could not find the exact text in src/a.ts')
    expect(text).toContain('[恢复建议]')
    expect(text).toContain('read')
    expect(result.isError).toBe(true)
    expect(result.details).toEqual({ marker: 'edit' })
  })

  it('连续第 4 次相同失败短路：不再执行工具', async () => {
    const guard = createToolGuard()
    let executions = 0
    const base = fakeTool('edit', 'Could not find the exact text in src/a.ts', { isError: true })
    const tool = guard({
      ...base,
      execute: async (...args: Parameters<ToolDefinition['execute']>) => {
        executions += 1
        return base.execute(...args)
      },
    })
    for (let i = 0; i < 3; i += 1) await call(tool, `t${i}`, { q: 'same' })
    expect(executions).toBe(3)
    const fourth = await call(tool, 't3', { q: 'same' })
    expect(executions).toBe(3)
    expect(extractText(fourth.content)).toContain('已跳过重复执行')
    expect(fourth.isError).toBe(true)
  })

  it('重新读取后允许再次尝试同一 edit', async () => {
    const guard = createToolGuard()
    let executions = 0
    const editBase = fakeTool('edit', 'Could not find the exact text', { isError: true })
    const edit = guard({
      ...editBase,
      execute: async (...args: Parameters<ToolDefinition['execute']>) => {
        executions += 1
        return editBase.execute(...args)
      },
    })
    const read = guard(fakeTool('read', 'file content'))
    for (let i = 0; i < 3; i += 1) await call(edit, `e${i}`, { q: 'same' })
    await call(read, 'r1', { q: 'same' })
    await call(edit, 'e4', { q: 'same' })
    expect(executions).toBe(4)
  })

  it('非幂等 write 以相同参数连续成功调用时不重复执行', async () => {
    const guard = createToolGuard()
    let executions = 0
    const writeBase = fakeTool('write', 'wrote')
    const write = guard({
      ...writeBase,
      execute: async (...args: Parameters<ToolDefinition['execute']>) => {
        executions += 1
        return writeBase.execute(...args)
      },
    })
    const first = await call(write, 'w1', { q: 'same' })
    const second = await call(write, 'w2', { q: 'same' })
    expect(executions).toBe(1)
    expect(extractText(first.content)).toBe('wrote')
    expect(extractText(second.content)).toContain('已跳过重复执行')
  })
})

it('在完整工具链中保留动态计划提醒，包括超长输出落盘和任务重新打开', async () => {
  const tools = applyToolPipeline([
    { ...fakeTool('task_plan', ''), execute: async () => ({
      content: [], details: { saved: true, total: 1 },
    }) },
    { ...fakeTool('task_set_status', ''), execute: async (_id, args) => ({
      content: [], details: { updated: true, id: 'a', status: (args as { status: string }).status },
    }) },
    fakeTool('bash', 'x'.repeat(SPILL_THRESHOLD + 1)),
  ], { guard: createToolGuard([]), spillRoot: spillDir(), planApproval: false, approvedPlan: () => undefined })
  await call(tools[0]!, 'plan')
  await call(tools[1]!, 'done', { status: 'completed' })
  await call(tools[1]!, 'again', { status: 'in_progress' })
  let text = ''
  for (let i = 0; i < TASK_REMINDER_INTERVAL; i++) {
    text = extractText((await call(tools[2]!, 'bash-' + i, { command: 'cat ' + i })).content)
  }
  expect(text).toContain('计划进度 0/1')
  expect(text).toContain('task_set_status')
})

describe('用户拒绝授权后的同一轮重复请求治理（第十五轮）', () => {
  it('同一调用被拒绝后，同一轮内重复请求不再执行也不再触发授权', async () => {
    const guard = createToolGuard()
    let executions = 0
    const base = fakeTool('bash', 'APPROVAL_REJECTED: 用户拒绝')
    const guarded = guard({
      ...base,
      execute: async () => {
        executions += 1
        return {
          content: [{ type: 'text' as const, text: 'APPROVAL_REJECTED: 用户拒绝' }],
          details: { marker: 'denied' },
          isError: true,
        }
      },
    })
    await call(guarded, 'u1', { q: 'rm -rf /' })
    const second = await call(guarded, 'u2', { q: 'rm -rf /' })
    expect(executions).toBe(1)
    expect(extractText(second.content)).toContain('不会再次请求同一授权')
    await call(guarded, 'u3', { q: 'pwd' })
    expect(executions).toBe(2)
  })

  it('审批拒绝抛出错误时同样短路，且不接受参数变更后的等价绕过', async () => {
    const guard = createToolGuard()
    let executions = 0
    const guarded = guard({
      ...fakeTool('bash', ''),
      execute: async () => {
        executions += 1
        throw new Error('APPROVAL_REJECTED: 用户拒绝')
      },
    })
    await expect(call(guarded, 't1', { q: 'same' })).rejects.toThrow('APPROVAL_REJECTED')
    await expect(call(guarded, 't2', { q: 'same' })).rejects.toThrow('不会再次请求同一授权')
    expect(executions).toBe(1)
    await expect(call(guarded, 't3', { q: 'other' })).rejects.toThrow('APPROVAL_REJECTED')
    expect(executions).toBe(2)
  })
})

describe('第十七轮：无进展循环治理与合理重试区分', () => {
  it('同一只读调用连续返回相同结果时，有界阻断后续重复执行', async () => {
    const guard = createToolGuard()
    let executions = 0
    const base = fakeTool('read', 'same content')
    const guarded = guard({
      ...base,
      execute: async (...args: Parameters<ToolDefinition['execute']>) => {
        executions += 1
        return base.execute(...args)
      },
    })
    for (let i = 0; i < REPEAT_LIMIT; i += 1) {
      const result = await call(guarded, `r${i}`, { path: 'a.txt' })
      expect(extractText(result.content)).toContain('same content')
    }
    expect(executions).toBe(REPEAT_LIMIT)
    const blocked = await call(guarded, 'r-next', { path: 'a.txt' })
    expect(executions).toBe(REPEAT_LIMIT)
    expect(extractText(blocked.content)).toContain('已跳过重复执行')
    expect(extractText(blocked.content)).toContain('无状态变化')
  })

  it('大文件分页读取（参数变化）不会被无进展治理阻断', async () => {
    const guard = createToolGuard()
    let executions = 0
    const guarded = guard({
      ...fakeTool('read', ''),
      execute: async (_id, args) => {
        executions += 1
        const offset = (args as { offset?: number }).offset ?? 0
        return {
          content: [{ type: 'text' as const, text: `chunk-${offset}` }],
          details: { offset },
        }
      },
    })
    for (let i = 0; i < 5; i += 1) {
      const offset = i * 100
      const result = await call(guarded, `p${offset}`, { path: 'big.txt', offset })
      expect(extractText(result.content)).toBe(`chunk-${offset}`)
    }
    expect(executions).toBe(5)
  })

  it('合理验收循环（失败→修改→重试成功）不会被误阻断', async () => {
    const guard = createToolGuard()
    let testRuns = 0
    const bash = guard({
      ...fakeTool('bash', ''),
      execute: async () => {
        testRuns += 1
        const ok = testRuns >= 3
        return {
          content: [{ type: 'text' as const, text: ok ? 'PASS' : 'FAIL src/a.test.ts' }],
          details: { run: testRuns },
          ...(ok ? {} : { isError: true as const }),
        }
      },
    })
    const edit = guard({
      ...fakeTool('edit', 'updated'),
      execute: async () => ({
        content: [{ type: 'text' as const, text: 'updated' }],
        details: {},
      }),
    })
    for (let cycle = 0; cycle < 3; cycle += 1) {
      const result = await call(bash, `test-${cycle}`, { command: 'bun test' })
      if (cycle < 2) {
        expect(extractText(result.content)).toContain('FAIL')
        await call(edit, `edit-${cycle}`, { path: 'a.ts', edits: [{ oldText: `v${cycle}`, newText: `v${cycle + 1}` }] })
      } else {
        expect(extractText(result.content)).toBe('PASS')
      }
    }
    expect(testRuns).toBe(3)
  })

  it('有副作用的写工具相同参数重复成功：第二次即跳过以避免重复副作用', async () => {
    const guard = createToolGuard()
    let executions = 0
    const guarded = guard({
      ...fakeTool('write', ''),
      execute: async () => {
        executions += 1
        return { content: [{ type: 'text' as const, text: 'written' }], details: {} }
      },
    })
    await call(guarded, 'w1', { path: 'a.txt', content: 'x' })
    const second = await call(guarded, 'w2', { path: 'a.txt', content: 'x' })
    expect(executions).toBe(1)
    expect(extractText(second.content)).toContain('避免重复副作用')
  })

  it('相同参数不同键顺序被归一为同一调用，重复无进展同样被阻断', async () => {
    const guard = createToolGuard()
    let executions = 0
    const base = fakeTool('read', 'same')
    const guarded = guard({
      ...base,
      execute: async (...args: Parameters<ToolDefinition['execute']>) => {
        executions += 1
        return base.execute(...args)
      },
    })
    await call(guarded, 'a', { path: 'a.txt', offset: 1 })
    await call(guarded, 'b', { offset: 1, path: 'a.txt' })
    await call(guarded, 'c', { path: 'a.txt', offset: 1 })
    const fourth = await call(guarded, 'd', { offset: 1, path: 'a.txt' })
    expect(executions).toBe(REPEAT_LIMIT)
    expect(extractText(fourth.content)).toContain('已跳过重复执行')
  })
})
