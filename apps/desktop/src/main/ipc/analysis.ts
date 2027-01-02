import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  ANALYSIS_IPC,
  EXPERT_IPC,
  isExpertCategory,
  type AnalysisAskInput,
  type AnalysisBudget,
  type AnalysisCreateInput,
  type AnalysisCreateResult,
  type AnalysisTaskBatchEditInput,
  type AnalysisTaskEditInput,
  type AnalysisTaskPatch,
  type AnalysisState,
  type ExpertInput,
  type ExpertProfile,
  type ProjectStack,
  type SessionExportResult,
} from '@nioma/protocol'
import type { AnalysisBudgetStore } from '../services/analysis-budget-store'
import type { AnalysisService } from '../services/analysis-service'
import { renderPlanMarkdown } from '../services/analysis-text'
import type { ExpertStore } from '../services/expert-store'
import { detectProjectStack } from '../services/project-stack'
import type { ProjectSessionStore } from '../services/project-session-store'
import { assertWorkspaceActive, workspaceRootOf } from '../services/workspace-authorization'
import type { CoreIpcRouter } from '../core/ipc-router'
import type { PlatformDialogs } from '../core/platform'

function assertString(value: unknown, message: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(message)
  return value
}

function asStringList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

/**
 * 需求分析 + 数字员工的 IPC。
 *
 * 审批只在这里：`ANALYSIS_APPROVE` 没有被注册成任何 Agent 工具，模型即使被提示词
 * 说服也调不到，阶段转换的合法性最终由主进程判定。
 */
export function registerAnalysisIpc(
  service: AnalysisService,
  experts: ExpertStore,
  budget: AnalysisBudgetStore,
  projects: ProjectSessionStore,
  router: CoreIpcRouter,
  dialogs: PlatformDialogs,
  documentsDir: string,
): void {
  router.handle(EXPERT_IPC.LIST, (): ExpertProfile[] => experts.list())

  /**
   * 项目技术栈画像。
   *
   * 只读项目根的标志文件，不递归扫描；项目不存在时抛错而不是猜一个栈。
   * 推荐阵容用它做第二路信号，避免「需求里带个页面词就推前端专家」。
   */
  router.handle(EXPERT_IPC.PROJECT_STACK, (_event, projectId: unknown): ProjectStack => {
    const project = projects.getProject(assertString(projectId, '项目 ID 无效'))
    if (!project) throw new Error('项目不存在，请先导入项目')
    assertWorkspaceActive(project, '扫描项目技术栈')
    return detectProjectStack(workspaceRootOf(project))
  })

  router.handle(EXPERT_IPC.SAVE, (_event, input: unknown): ExpertProfile => {
    const record = (input ?? {}) as Partial<ExpertInput>
    return experts.save({
      ...(typeof record.id === 'string' ? { id: record.id } : {}),
      name: assertString(record.name, '专家名称不能为空'),
      description: assertString(record.description, '角色说明不能为空'),
      // 分类非法或缺失时回落「通用」：旧渲染层或旧配置不该让保存直接失败。
      // 内置条目的分类在后面被存储层强制换成模板值。
      category: isExpertCategory(record.category) ? record.category : 'general',
      systemPrompt: assertString(record.systemPrompt, '角色指令不能为空'),
      capabilities: asStringList(record.capabilities),
      limitations: asStringList(record.limitations),
      allowedTools: asStringList(record.allowedTools),
      writeScope: record.writeScope === 'project' ? 'project' : 'readonly',
      ...(typeof record.enabled === 'boolean' ? { enabled: record.enabled } : {}),
    })
  })

  router.handle(EXPERT_IPC.REMOVE, (_event, id: unknown): void => {
    experts.remove(assertString(id, '专家 ID 无效'))
  })

  router.handle(ANALYSIS_IPC.CREATE, (_event, input: unknown): AnalysisCreateResult => {
    const record = (input ?? {}) as Partial<AnalysisCreateInput>
    return service.create({
      projectId: assertString(record.projectId, '必须先绑定项目'),
      requirement: assertString(record.requirement, '需求不能为空'),
      expertIds: asStringList(record.expertIds),
      ...(typeof record.channelId === 'string' ? { channelId: record.channelId } : {}),
      ...(typeof record.modelId === 'string' ? { modelId: record.modelId } : {}),
      ...(typeof record.title === 'string' ? { title: record.title } : {}),
    })
  })

  router.handle(ANALYSIS_IPC.STATE, (_event, sessionId: unknown): AnalysisState => {
    return service.getState(assertString(sessionId, '会话 ID 无效'))
  })

  router.handle(ANALYSIS_IPC.ASK, async (_event, input: unknown): Promise<AnalysisState> => {
    const record = (input ?? {}) as Partial<AnalysisAskInput>
    return service.ask({
      sessionId: assertString(record.sessionId, '会话 ID 无效'),
      question: assertString(record.question, '追问内容不能为空'),
      ...(Array.isArray(record.expertIds) ? { expertIds: asStringList(record.expertIds) } : {}),
      // 协议里带的阵容调整字段要和追问一起转发；丢弃会让调用方以为生效了。
      ...(Array.isArray(record.addExpertIds)
        ? { addExpertIds: asStringList(record.addExpertIds) }
        : {}),
      ...(Array.isArray(record.removeExpertIds)
        ? { removeExpertIds: asStringList(record.removeExpertIds) }
        : {}),
    })
  })

  router.handle(
    ANALYSIS_IPC.DRAFT_PLAN,
    async (_event, sessionId: unknown): Promise<AnalysisState> => {
      return service.draftPlan(assertString(sessionId, '会话 ID 无效'))
    },
  )

  router.handle(
    ANALYSIS_IPC.QUESTIONS,
    async (_event, sessionId: unknown): Promise<AnalysisState> => {
      return service.askQuestions(assertString(sessionId, '会话 ID 无效'))
    },
  )

  router.handle(ANALYSIS_IPC.EDIT_TASK, (_event, input: unknown): AnalysisState => {
    const record = (input ?? {}) as Partial<AnalysisTaskEditInput>
    return service.editTask({
      sessionId: assertString(record.sessionId, '会话 ID 无效'),
      taskId: assertString(record.taskId, '任务 ID 无效'),
      patch: (record.patch ?? {}) as AnalysisTaskPatch,
    })
  })

  /** 批量编辑：整组 patch 合成一个新版本，审批只失效一次。 */
  router.handle(ANALYSIS_IPC.EDIT_TASKS, (_event, input: unknown): AnalysisState => {
    const record = (input ?? {}) as Partial<AnalysisTaskBatchEditInput>
    const edits = Array.isArray(record.edits) ? record.edits : []
    return service.editTasks({
      sessionId: assertString(record.sessionId, '会话 ID 无效'),
      edits: edits.map((item) => {
        const edit = (item ?? {}) as { taskId?: unknown; patch?: unknown }
        return {
          taskId: assertString(edit.taskId, '任务 ID 无效'),
          patch: (edit.patch ?? {}) as AnalysisTaskPatch,
        }
      }),
    })
  })

  router.handle(ANALYSIS_IPC.BUDGET, (): AnalysisBudget => budget.get())

  router.handle(ANALYSIS_IPC.SET_BUDGET, (_event, patch: unknown): AnalysisBudget => {
    return budget.set((patch ?? {}) as Partial<AnalysisBudget>)
  })

  router.handle(
    ANALYSIS_IPC.SET_EXPERTS,
    (_event, sessionId: unknown, expertIds: unknown): AnalysisState => {
      return service.setExperts(
        assertString(sessionId, '会话 ID 无效'),
        asStringList(Array.isArray(expertIds) ? expertIds : []),
      )
    },
  )

  router.handle(
    ANALYSIS_IPC.CONTINUE_PLAN,
    async (_event, sessionId: unknown, note: unknown): Promise<AnalysisState> => {
      return service.continuePlan(
        assertString(sessionId, '会话 ID 无效'),
        typeof note === 'string' ? note : '',
      )
    },
  )

  router.handle(
    ANALYSIS_IPC.APPROVE,
    (_event, sessionId: unknown, version: unknown, skippedTaskIds: unknown): AnalysisState => {
      const id = assertString(sessionId, '会话 ID 无效')
      if (typeof version !== 'number' || !Number.isInteger(version)) {
        throw new Error('计划版本无效')
      }
      return service.approve(
        id,
        version,
        Array.isArray(skippedTaskIds) ? asStringList(skippedTaskIds) : [],
      )
    },
  )

  router.handle(ANALYSIS_IPC.REVOKE_APPROVAL, (_event, sessionId: unknown): AnalysisState => {
    return service.revokeApproval(assertString(sessionId, '会话 ID 无效'))
  })

  router.handle(
    ANALYSIS_IPC.REQUEST_CHANGES,
    async (_event, sessionId: unknown, note: unknown): Promise<AnalysisState> => {
      return service.requestChanges(
        assertString(sessionId, '会话 ID 无效'),
        typeof note === 'string' ? note : '',
      )
    },
  )

  router.handle(ANALYSIS_IPC.START_EXECUTION, (_event, sessionId: unknown): AnalysisState => {
    return service.startExecution(assertString(sessionId, '会话 ID 无效'))
  })

  router.handle(
    ANALYSIS_IPC.RETRY_TASKS,
    (_event, sessionId: unknown, taskIds: unknown): AnalysisState => {
      const id = assertString(sessionId, '会话 ID 无效')
      return service.retryTasks(id, Array.isArray(taskIds) ? asStringList(taskIds) : undefined)
    },
  )

  router.handle(
    ANALYSIS_IPC.RETRY_PROPOSAL,
    (_event, sessionId: unknown, expertId: unknown): Promise<AnalysisState> => {
      return service.retryProposal(
        assertString(sessionId, '会话 ID 无效'),
        assertString(expertId, '专家 ID 无效'),
      )
    },
  )

  router.handle(ANALYSIS_IPC.CANCEL, (_event, sessionId: unknown): AnalysisState => {
    return service.cancel(assertString(sessionId, '会话 ID 无效'))
  })

  router.handle(ANALYSIS_IPC.PAUSE, (_event, sessionId: unknown): AnalysisState => {
    return service.pause(assertString(sessionId, '会话 ID 无效'))
  })

  router.handle(ANALYSIS_IPC.RESUME, (_event, sessionId: unknown): AnalysisState => {
    return service.resume(assertString(sessionId, '会话 ID 无效'))
  })

  router.handle(ANALYSIS_IPC.ACCEPT_VERIFICATION, (_event, sessionId: unknown): AnalysisState => {
    return service.acceptVerification(assertString(sessionId, '会话 ID 无效'))
  })

  // 导出与手动保存走同一套系统对话框：本地生成，不上传。
  router.handle(
    ANALYSIS_IPC.EXPORT,
    async (_event, sessionId: unknown): Promise<SessionExportResult> => {
      const id = assertString(sessionId, '会话 ID 无效')
      const state = service.getState(id)
      const content = renderPlanMarkdown(state)
      const name = (state.requirement.replace(/\s+/g, ' ').trim() || '需求分析')
        .replace(/[\\/:*?"<>|]/g, '-')
        .slice(0, 60)
      const { canceled, filePath } = await dialogs.showSaveDialog({
        title: '导出实施计划',
        defaultPath: join(documentsDir, `${name}.md`),
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      })
      if (canceled || !filePath) return { saved: false }
      writeFileSync(filePath, content, 'utf8')
      return { saved: true, path: filePath }
    },
  )
}
