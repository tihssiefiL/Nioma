import type { ToolDefinition } from '@earendil-works/pi-coding-agent'
import { describeError } from '@nioma/protocol'
import {
  type BackgroundJobs,
  type JobSnapshot,
} from './background-jobs'

type PiModule = typeof import('@earendil-works/pi-coding-agent')
type TypeBoxModule = typeof import('typebox')

/** One details shape for every branch, so Pi's tool generics infer a single type. */
type ToolDetails = Record<string, string | number | boolean | undefined>

function result(text: string, details: ToolDetails, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    details,
    ...(isError ? { isError: true as const } : {}),
  }
}

export interface BackgroundJobToolOptions {
  store: BackgroundJobs
  sessionId: string
  /** 生成作业 id；测试注入以固定输出。 */
  newId: () => string
  /**
   * 启动命令。由运行时接到现有 bash 工具上，因此策略、审批、沙箱与进程
   * 记账完全一致；这里只负责把输出转进作业缓冲。
   */
  run: (
    command: string,
    signal: AbortSignal,
    onChunk: (text: string) => void,
  ) => Promise<void>
}

const STATUS_LABEL: Record<JobSnapshot['status'], string> = {
  running: '运行中',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
}

/**
 * 后台作业三件套：启动、读输出、取消。
 *
 * 分开而不是给 bash 加一个 `background` 参数，是因为三者的返回值不同：启动要
 * 立刻交回 id，读输出可以反复调用，取消是一次性动作。合成一个工具会让“这次
 * 调用算不算等待”变得不可预测。
 */
export function createBackgroundJobTools(
  pi: PiModule,
  Type: TypeBoxModule,
  options: BackgroundJobToolOptions,
): ToolDefinition[] {
  const start = pi.defineTool({
    name: 'bash_background',
    label: '后台运行命令',
    description:
      '启动一条长时间运行的命令（构建、测试、dev server、tail 日志），立刻返回作业 id，不阻塞这一轮。' +
      '用 job_output 读取输出，用 job_cancel 停止。命令仍走同一套授权、危险命令确认与沙箱。' +
      '作业只存在于本次应用运行期间：应用退出后命令随之结束。',
    promptSnippet: 'bash_background(command) — 长命令放后台，立刻返回作业 id（job_output / job_cancel）',
    parameters: Type.Object({
      command: Type.String({ description: '要执行的命令，与 bash 相同' }),
    }),
    async execute(_toolCallId, params) {
      const command = typeof (params as { command?: unknown }).command === 'string'
        ? ((params as { command: string }).command as string)
        : ''
      if (!command.trim()) return result('命令不能为空。', { started: false }, true)

      const id = options.newId()
      try {
        options.store.start({
          id,
          sessionId: options.sessionId,
          command,
          run: (signal, onChunk) => options.run(command, signal, onChunk),
        })
      } catch (error) {
        return result(error instanceof Error ? error.message : String(error), { started: false }, true)
      }

      return result(
        `已在后台启动，作业 id：${id}\n${command}\n\n` +
          '这一轮可以继续做别的；稍后用 job_output 读输出、job_cancel 停止。',
        { started: true, jobId: id },
      )
    },
  })

  const output = pi.defineTool({
    name: 'job_output',
    label: '读取后台作业输出',
    description:
      '读取后台作业的输出与状态。offset 传上次返回的 nextOffset 可只取新增内容；' +
      '输出超过保留上限时，开头部分会被丢弃并如实说明。',
    promptSnippet: 'job_output(jobId, offset) — 读取后台作业输出与状态',
    parameters: Type.Object({
      jobId: Type.String({ description: 'bash_background 返回的作业 id' }),
      offset: Type.Optional(
        Type.Number({ description: '从第几个字符开始读；省略表示从头（保留范围内）' }),
      ),
    }),
    async execute(_toolCallId, params) {
      const record = (params ?? {}) as { jobId?: unknown; offset?: unknown }
      const jobId = typeof record.jobId === 'string' ? record.jobId : ''
      const offset = typeof record.offset === 'number' ? record.offset : 0
      // 只允许读本会话的作业：会话之间不共享后台输出。
      const read = options.store.output(jobId, offset, options.sessionId)
      if (!read) {
        return result(describeError('JOB_NOT_FOUND', jobId || '未提供 jobId'), { found: false }, true)
      }

      const { job } = read
      const header = [
        `作业 ${job.id}：${STATUS_LABEL[job.status]}`,
        job.status === 'running'
          ? `启动于 ${new Date(job.startedAt).toLocaleTimeString('zh-CN')}`
          : `耗时 ${Math.round(((job.finishedAt ?? job.startedAt) - job.startedAt) / 1000)} 秒`,
        ...(job.error ? [`失败原因：${job.error}`] : []),
        ...(read.skipped > 0
          ? [`注意：offset ${offset} 已超出保留范围，前 ${read.skipped} 个字符被跳过了。`]
          : []),
      ].join(' · ')

      const body = read.output.trim()
        ? `\n\n${read.output}`
        : job.status === 'running'
          ? '\n\n（还没有输出）'
          : '\n\n（没有输出）'
      const tail =
        read.nextOffset < job.droppedChars + job.size
          ? `\n\n[还有更多输出，用 offset=${read.nextOffset} 继续读]`
          : ''

      return result(`${header}${body}${tail}`, {
        found: true,
        status: job.status,
        nextOffset: read.nextOffset,
        ...(job.error ? { error: job.error } : {}),
      })
    },
  })

  const cancel = pi.defineTool({
    name: 'job_cancel',
    label: '停止后台作业',
    description: '停止一个后台作业并终止它的进程组。已在运行中的命令不会留下半截进程。',
    promptSnippet: 'job_cancel(jobId) — 停止后台作业',
    parameters: Type.Object({
      jobId: Type.String({ description: 'bash_background 返回的作业 id' }),
    }),
    async execute(_toolCallId, params) {
      const jobId = typeof (params as { jobId?: unknown }).jobId === 'string'
        ? ((params as { jobId: string }).jobId as string)
        : ''
      const job = options.store.cancel(jobId, options.sessionId)
      if (!job) {
        return result(describeError('JOB_NOT_FOUND', jobId || '未提供 jobId'), { cancelled: false }, true)
      }
      return result(
        job.status === 'cancelled'
          ? `已停止作业 ${job.id}。`
          : `作业 ${job.id} 当前状态是「${STATUS_LABEL[job.status]}」，不会再有新的输出。`,
        { cancelled: job.status === 'cancelled', status: job.status },
      )
    },
  })

  return [start, output, cancel]
}
