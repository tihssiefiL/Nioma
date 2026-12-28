import { mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { describeError } from '@nioma/protocol'
import { extractText } from './tool-events'
import { recoveryHintText } from './tool-recovery'

/** Tool outputs above this many characters are spilled to disk. */
export const SPILL_THRESHOLD = 8000
/**
 * Characters kept inline when a spill happens, split between head and tail.
 * The tail matters: grep hit lists, test failure summaries and `git log` all
 * put their conclusion at the end, so a head-only preview reads as noise.
 */
export const SPILL_PREVIEW = 2000
/** Consecutive identical calls before the guard reminds the model. */
export const REPEAT_LIMIT = 3
/** Spill directories older than this are removed at app startup. */
export const SPILL_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Remove per-run spill directories older than maxAgeMs (by mtime).
 * Runs at startup; recent spills stay readable for session restore.
 * Returns the number of directories removed. Never throws.
 */
export function cleanSpillDirs(
  spillRoot: string,
  maxAgeMs: number = SPILL_MAX_AGE_MS,
  now: number = Date.now(),
): number {
  let entries: string[]
  try {
    entries = readdirSync(spillRoot)
  } catch {
    return 0
  }

  let removed = 0
  for (const entry of entries) {
    const path = join(spillRoot, entry)
    try {
      const stat = statSync(path)
      if (!stat.isDirectory()) continue
      if (now - stat.mtimeMs < maxAgeMs) continue
      rmSync(path, { recursive: true, force: true })
      removed += 1
    } catch {
      // Best effort: skip entries we cannot stat or remove.
    }
  }
  return removed
}

type Execute = ToolDefinition['execute']

/** Characters kept from each end of an oversized output. */
const SPILL_EDGE = Math.floor(SPILL_PREVIEW / 2)

/**
 * Build the inline replacement for an oversized tool output: the first and
 * last SPILL_EDGE characters, a marker naming how much was omitted, and a
 * locator plus the retrieval hint the model needs to read the rest itself.
 */
export function spillPreview(text: string, path: string): string {
  const omitted = text.length - SPILL_EDGE * 2
  const head = text.slice(0, SPILL_EDGE)
  const tail = text.slice(text.length - SPILL_EDGE)
  return (
    `${head}\n\n…（中间省略 ${omitted} 字符）…\n\n${tail}\n\n` +
    `[输出过长（共 ${text.length} 字符），完整内容已落盘：${path}。` +
    '需要全文时用 read 工具读取该路径；只关心某一段时用 read 的 offset/limit 分段读取。]'
  )
}

/**
 * Spill oversized tool outputs to disk and return a preview + locator,
 * keeping the model context small (DSH-style spill). Pure fs + types only,
 * so the runtime can import this statically.
 *
 * A failed write keeps the original inline result: losing the spill is an
 * acceptable degradation, turning a successful call into a failed one is not.
 */
export function withSpill(
  tool: ToolDefinition,
  spillDir: string,
  writeSpill?: (path: string, text: string) => void,
): ToolDefinition {
  const execute: Execute = async (toolCallId, args, signal, onUpdate, ctx) => {
    const result = await tool.execute(toolCallId, args, signal, onUpdate, ctx)
    const text = extractText(result.content)
    if (text.length <= SPILL_THRESHOLD) return result

    const safeId = toolCallId.replace(/[^A-Za-z0-9_-]/g, '_')
    const path = join(spillDir, `${safeId}.txt`)
    try {
      if (writeSpill) {
        writeSpill(path, text)
      } else {
        mkdirSync(spillDir, { recursive: true })
        writeFileSync(path, text, 'utf8')
      }
    } catch {
      return result
    }

    return {
      ...result,
      content: [{ type: 'text' as const, text: spillPreview(text, path) }],
    }
  }
  return { ...tool, execute }
}

/**
 * Shared consecutive-repetition guard. When the model issues the same call
 * (tool name + args) REPEAT_LIMIT times in a row, append a reminder to the
 * result so it changes approach instead of burning tokens (DSH-style guard).
 */
export const TASK_REMINDER_INTERVAL = 12

/** 递归按键排序的稳定序列化：同样参数的不同键顺序视为同一调用。 */
function stableArgsKey(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined'
  if (Array.isArray(value)) return `[${value.map((item) => stableArgsKey(item)).join(',')}]`
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).sort()
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableArgsKey(record[key])}`).join(',')}}`
}

export function createToolGuard(
  tasks?: readonly { id: string; status: string }[],
): (tool: ToolDefinition) => ToolDefinition {
  let lastSignature: string | null = null
  let repeats = 0
  let total = tasks?.length ?? 0
  const completed = new Set(tasks?.filter(item => item.status === 'completed').map(item => item.id))
  let callsSinceUpdate = 0
  // 第九轮：连续失败治理与非幂等操作去重（跨工具共享状态，按调用顺序串行更新）。
  let lastCallKey: string | null = null
  let consecutiveFailures = 0
  let lastFailedOutcome: { kind: 'result'; result: Awaited<ReturnType<Execute>> } | { kind: 'throw'; message: string } | null = null
  let lastSucceededKey: string | null = null
  let lastSucceededResult: Awaited<ReturnType<Execute>> | null = null
  // 用户/审批明确拒绝过的调用：同一轮内不再执行，也不再重复弹同一授权。
  // 参数/目标不同的调用不受影响；新一轮 guard 重建后失效（用户可重新决定）。
  const deniedOutcomes = new Map<
    string,
    | { kind: 'result'; result: Awaited<ReturnType<Execute>> }
    | { kind: 'throw'; message: string }
  >()
  const DENIED_PATTERN = /(?:APPROVAL_REJECTED|审批被拒绝|用户拒绝|方案被拒绝)/i

  return (tool) => {
    const execute: Execute = async (toolCallId, args, signal, onUpdate, ctx) => {
      const key = `${tool.name}:${stableArgsKey(args ?? {})}`
      const mutating = tool.name === 'edit' || tool.name === 'write'

      const denied = deniedOutcomes.get(key)
      if (denied) {
        const reminder =
          `\n\n[系统提醒] 该调用（${tool.name}）已被用户/审批明确拒绝，同一轮内不会再次请求同一授权，已跳过重复执行。` +
          '请停止原样重试或换等价方式绕过；向用户说明阻塞，或询问是否调整要求。'
        if (denied.kind === 'throw') throw new Error(`${denied.message}${reminder}`)
        return appendContent(denied.result, reminder)
      }

      // 1) 同一调用连续失败达到上限后短路：不再重复执行，返回上一份失败结果 + 提醒。
      if (lastCallKey === key && consecutiveFailures >= REPEAT_LIMIT && lastFailedOutcome) {
        consecutiveFailures += 1
        repeats += 1
        const reminder =
          `\n\n[系统提醒] 同一调用（${tool.name}）已连续失败 ${consecutiveFailures} 次且参数与错误相同，已跳过重复执行以避免无效重试/重复副作用。` +
          '请先重新读取最新状态、修正参数或换一种做法，或向用户说明当前阻塞。'
        if (lastFailedOutcome.kind === 'throw') {
          throw new Error(`${lastFailedOutcome.message}${reminder}`)
        }
        return appendContent(lastFailedOutcome.result, reminder)
      }

      // 2) 幂等性保护：非幂等写工具以相同参数连续成功调用时跳过重复执行。
      if (mutating && lastCallKey === key && lastSucceededKey === key && lastSucceededResult) {
        return appendContent(
          lastSucceededResult,
          `\n\n[系统提醒] ${tool.name} 已以相同参数成功执行过一次，已跳过重复执行以避免重复副作用；如需再次修改，请先读取文件最新内容。`,
        )
      }
      // 3) 无进展保护：同一（只读/无变化）调用连续多次返回完全相同结果时，
      // 后续重复直接短路返回上一份结果并提醒换方法。参数变化（分页 offset、
      // 批量文件）或中间发生任何其它工具调用都会重置，不会误伤合理分批操作。
      if (
        !mutating &&
        lastCallKey === key &&
        lastSucceededKey === key &&
        lastSucceededResult &&
        repeats >= REPEAT_LIMIT
      ) {
        repeats += 1
        return appendContent(
          lastSucceededResult,
          `\n\n[系统提醒] 工具 ${tool.name} 已连续重复调用 ${repeats} 次（参数相同）且返回相同结果、无状态变化，已跳过重复执行；请基于已有结果继续或换一种方法。`,
        )
      }

      let result: Awaited<ReturnType<Execute>>
      try {
        result = await tool.execute(toolCallId, args, signal, onUpdate, ctx)
      } catch (error) {
        // Pi 工具常见失败方式是 throw（edit/read/write），这里统一记录并追加恢复建议。
        const rawMessage = error instanceof Error ? error.message : String(error)
        consecutiveFailures = lastCallKey === key ? consecutiveFailures + 1 : 1
        lastFailedOutcome = { kind: 'throw', message: rawMessage }
        lastSucceededKey = null
        lastSucceededResult = null
        lastCallKey = key
        if (DENIED_PATTERN.test(rawMessage)) deniedOutcomes.set(key, { kind: 'throw', message: rawMessage })
        let message = `${rawMessage}${recoveryHintText(tool.name, rawMessage)}`
        if (consecutiveFailures >= REPEAT_LIMIT) {
          message +=
            `\n\n[系统提醒] 同一调用（${tool.name}）已连续失败 ${consecutiveFailures} 次，且参数与错误相同。` +
            '请停止原样重试：按上面的错误信息更换做法（重新读取最新内容、修正参数或换工具），或向用户说明当前阻塞。'
        }
        throw new Error(message)
      }
      const failed = result.isError === true

      if (failed) {
        consecutiveFailures = lastCallKey === key ? consecutiveFailures + 1 : 1
        lastFailedOutcome = { kind: 'result', result }
        lastSucceededKey = null
        lastSucceededResult = null
        if (DENIED_PATTERN.test(extractText(result.content))) {
          deniedOutcomes.set(key, { kind: 'result', result })
        }
      } else {
        consecutiveFailures = 0
        lastFailedOutcome = null
        lastSucceededKey = key
        lastSucceededResult = result
      }
      lastCallKey = key

      // 失败结果追加可操作恢复建议（不改变 isError / details，不改写原错误）。
      const annotated = failed
        ? appendContent(result, recoveryHintText(tool.name, extractText(result.content)))
        : result

      // 第五轮 P1：只有同名同参、且结果状态与错误文本都一致时才算同一次重复。
      const signature = `${key}\u0000${failed ? 'error' : 'ok'}\u0000${extractText(annotated.content)}`
      if (signature === lastSignature) {
        repeats += 1
      } else {
        lastSignature = signature
        repeats = 1
      }

      // 仅提醒模型核对，工具调用次数不能证明任何步骤已通过验证。
      if (tasks) {
        const details = annotated.details as Record<string, unknown> | undefined
        if (!failed && tool.name === 'task_plan' && details?.saved && typeof details.total === 'number') {
          total = details.total
          completed.clear()
          callsSinceUpdate = 0
        } else if (!failed && tool.name === 'task_clear') {
          total = callsSinceUpdate = 0
          completed.clear()
        } else if (!failed && tool.name === 'task_set_status' && details?.updated && typeof details.id === 'string') {
          if (details.status === 'completed') completed.add(details.id)
          else completed.delete(details.id)
          callsSinceUpdate = 0
        } else if (total > completed.size && ++callsSinceUpdate >= TASK_REMINDER_INTERVAL && repeats < REPEAT_LIMIT) {
          callsSinceUpdate = 0
          return appendContent(
            annotated,
            `\n\n[系统提醒] 计划进度 ${completed.size}/${total}，已连续 ${TASK_REMINDER_INTERVAL} 次调用未同步。` +
            '现在用 task_list 核对并用 task_set_status 更新当前步骤，已验证的才标为完成。不要等到最后批量更新。',
          )
        }
      }

      if (repeats < REPEAT_LIMIT) return annotated

      const reminder = failed
        ? `\n\n[系统提醒] 同一调用（${tool.name}）已连续失败 ${repeats} 次，且参数与错误相同。` +
          '请停止原样重试：按上面的错误信息更换做法（重新读取最新内容、修正参数或换工具），或向用户说明当前阻塞。'
        : `\n\n[系统提醒] 工具 ${tool.name} 已连续重复调用 ${repeats} 次（参数相同）。` +
          '请换一种方法，或基于已有结果继续，不要继续空转。'
      return appendContent(annotated, reminder)
    }
    return { ...tool, execute }
  }
}

function appendContent(
  result: Awaited<ReturnType<Execute>>,
  text: string,
): Awaited<ReturnType<Execute>> {
  const content = Array.isArray(result.content)
    ? [...result.content, { type: 'text' as const, text }]
    : [{ type: 'text' as const, text }]
  return { ...result, content }
}

/**
 * Per-tool execution budgets, in milliseconds.
 *
 * Budgets must sit above the deadlines the tool itself enforces, otherwise the
 * outer wrapper would cut a legitimate wait short: `ask_user` owns a 600s
 * answer window, `delegate_agents` a 600s whole-batch deadline, so both need
 * headroom. `bash` gets the longest budget because builds and test suites are
 * the reason a caller waits at all.
 */
export const DEFAULT_TOOL_TIMEOUT_MS = 120_000

const TOOL_TIMEOUT_MS: Record<string, number> = {
  bash: 600_000,
  /**
   * 启动器只负责把命令交出去，几毫秒就返回；真正的时长由作业自己承担，
   * 所以不套用调用预算（0 = 不限制）。
   */
  bash_background: 0,
  /**
   * 持久 shell 的单条命令允许最长 600s（工具自己按 1–600s 截断），
   * 外层预算必须比它大，否则会在命令结束前先被砍掉。
   */
  shell_run: 660_000,
  // InteractionBroker 独占方案截止时间，含排队冻结和取消。
  propose_plan: 0,
  ask_user: 660_000,
  delegate_agent: 660_000,
  delegate_agents: 660_000,
  web_fetch: 60_000,
  web_search: 90_000,
}

/** Resolve the execution budget for one tool name. */
export function timeoutForTool(name: string): number {
  return TOOL_TIMEOUT_MS[name] ?? DEFAULT_TOOL_TIMEOUT_MS
}

/**
 * Cap one tool call's wall-clock time.
 *
 * On timeout the call is aborted and reported to the model as a readable error
 * result that carries whatever output had already streamed in, so it can change
 * approach instead of retrying blind. A readable result is used rather than a
 * thrown error because the model needs to read the reason to recover.
 *
 * This is a per-call budget; it is unrelated to the whole-batch deadline that
 * `delegation-service` enforces across every child session.
 */
export function withTimeout(tool: ToolDefinition, timeoutMs: number): ToolDefinition {
  if (timeoutMs <= 0) return tool

  const execute: Execute = async (toolCallId, args, signal, onUpdate, ctx) => {
    const controller = new AbortController()
    const forward = () => controller.abort(signal?.reason)
    if (signal?.aborted) forward()
    else signal?.addEventListener('abort', forward, { once: true })

    let partial = ''
    const capture = (update: Parameters<NonNullable<typeof onUpdate>>[0]) => {
      const text = extractText(update?.content)
      if (text) partial = text
      onUpdate?.(update)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const TIMEOUT = Symbol('timeout')
    const deadline = new Promise<typeof TIMEOUT>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true
        controller.abort()
        resolve(TIMEOUT)
      }, timeoutMs)
    })

    const run = tool
      .execute(toolCallId, args, controller.signal, capture, ctx)
      .then((result) => ({ kind: 'result' as const, result }))
    // The call keeps running after a timeout; make sure its eventual rejection
    // cannot surface as an unhandled rejection.
    run.catch(() => undefined)

    try {
      const settled = await Promise.race([run, deadline])
      if (settled !== TIMEOUT) return settled.result

      const detail = `超过 ${Math.round(timeoutMs / 1000)}s 未返回，已中止`
      const preview = partial.trim()
        ? `\n\n[中止前已输出的内容]\n${partial.trim().slice(-SPILL_EDGE * 2)}`
        : ''
      return {
        content: [
          {
            type: 'text' as const,
            text: `${describeError('TOOL_TIMEOUT', detail)}${preview}\n\n` +
              '这个调用不会自己恢复。请换一种做法：缩小范围、换工具，或先把已知结果用起来。',
          },
        ],
        details: undefined,
        isError: true,
      }
    } finally {
      if (timer) clearTimeout(timer)
      signal?.removeEventListener('abort', forward)
      if (!timedOut) controller.abort()
    }
  }

  return { ...tool, execute }
}

/**
 * Tools that must not run until the plan for this run is approved.
 *
 * `write` / `edit` only: they mutate the workspace unconditionally. `bash`
 * is deliberately not gated — most invocations are inspection (`ls`, `git
 * status`, `bun run test`), and forcing a plan before those would tax every
 * read-only task. Commands with real side effects already stop at the command
 * policy and approval gate, which is a per-command decision and strictly
 * narrower than a per-task plan.
 */
export const PLAN_GATED_TOOLS = new Set(['write', 'edit'])

export interface PlanGateOptions {
  /** The approved plan id for this run, or undefined while none is approved. */
  approvedPlan: () => string | undefined
}

/**
 * Block plan-gated tools until `propose_plan` has been approved.
 *
 * Returns a readable error result rather than throwing: the model needs to read
 * why the write did not happen so it can call `propose_plan` and continue in
 * the same turn. The result is not counted as a tool failure by the UI because
 * nothing was executed.
 */
export function withPlanGate(tool: ToolDefinition, options: PlanGateOptions): ToolDefinition {
  if (!PLAN_GATED_TOOLS.has(tool.name)) return tool

  const execute: Execute = async (toolCallId, args, signal, onUpdate, ctx) => {
    if (options.approvedPlan()) {
      return tool.execute(toolCallId, args, signal, onUpdate, ctx)
    }
    return {
      content: [
        {
          type: 'text' as const,
          text:
            `${describeError('PLAN_REQUIRED')}。\n\n` +
            '先调用 propose_plan 提交目标、步骤、涉及范围与验收方式；用户批准后再执行本次写入。' +
            '只读调查（read / grep / find）与查询类命令不受限制。',
        },
      ],
      details: undefined,
      isError: true,
    }
  }
  return { ...tool, execute }
}

export interface ToolPipelineOptions {
  /** 超长输出落盘目录（每个 run 一个）。 */
  spillRoot: string
  /** 加密模式：由宿主的受保护存储写 spill 内容（不落明文临时文件）。 */
  spillWriter?: (path: string, text: string) => void
  /** 本轮是否要求先交方案；false 时不加写入门禁。 */
  planApproval: boolean
  /** 本轮已批准的计划 id；门禁据此放行。 */
  approvedPlan: () => string | undefined
  /** 重复调用守卫。必须复用同一个实例：它按调用序列计数。 */
  guard: (tool: ToolDefinition) => ToolDefinition
}

/**
 * 一条工具调用的完整包装链，顺序固定：
 *
 * ```text
 * guard( planGate( timeout( spill( tool ) ) ) )
 * ```
 *
 * 顺序是有原因的：
 * - `planGate` 在最外层（guard 内）：方案没批时直接返回可读错误，不必先付
 *   超时与 spill 的开销；
 * - `guard` 最外层：它要看见真实结果，包括门禁返回的错误，才能判断“模型在空转”；
 * - `timeout` 包住 `spill`：落盘是工具执行的一部分，不该逃出预算。
 *
 * 抽成纯函数是为了可测：这里一旦顺序错了，症状是“超时不再生效”或“spill 悄悄
 * 消失”，都不容易被普通冒烟测试发现。
 */
export function applyToolPipeline(
  tools: ToolDefinition[],
  options: ToolPipelineOptions,
): ToolDefinition[] {
  return tools.map((tool) => {
    const timed = withTimeout(
      withSpill(tool, options.spillRoot, options.spillWriter),
      timeoutForTool(tool.name),
    )
    const gated =
      options.planApproval === true
        ? withPlanGate(timed, { approvedPlan: options.approvedPlan })
        : timed
    return options.guard(gated)
  })
}
