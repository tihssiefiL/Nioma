/**
 * 项目转交（ProjectHandoff）——通用助手把某个项目的分析结果交给项目会话时
 * 使用的结构化数据。
 *
 * 原则：项目身份由 Nioma 管理（主进程按项目登记表按真实路径补全 `projectId` 与
 * 项目名，模型不能自行填写或推断）；分析内容由模型生成（`title` / `summary` /
 * `evidence` / `suggestions`）；转交关系由这份结构化数据维护，组件不再需要
 * 解析 Markdown 报告来猜项目身份。
 *
 * 同一份转交记录同时服务于不同技能（CVE 排查、代码审查、依赖升级、架构分析、
 * 跨项目需求拆分），新增技能只需产出同样的结构，不需要再写一套 Markdown 解析。
 */

/** 模型产出、主进程落库前的一份项目转交内容（不含项目身份字段）。 */
export interface ProjectHandoffInput {
  /** 项目根（模型只能从本轮扫描/授权结果里的真实路径给出）。 */
  projectRoot: string
  /** 标题（如「依赖漏洞排查：命中 lodash」）。 */
  title: string
  /** 摘要（给用户/接手会话看的结论，可多行）。 */
  summary: string
  /** 证据条目（文件、版本、依赖链、来源等）。 */
  evidence?: string[]
  /** 建议 / 下一步（升级路径、验证步骤等）。 */
  suggestions?: string[]
  /** 产出这份转交内容的技能 / 工具标识（如 `dependency-vulnerability-review`）。 */
  source?: string
}

/** 已落库的项目转交记录。 */
export interface ProjectHandoff {
  /** 已登记项目的 ID；临时授权的未登记目录没有。由主进程按登记表补全。 */
  projectId?: string
  /** 真实路径（realpath 规范化后的项目根）。 */
  projectRoot: string
  /** 展示名：已登记项目用登记名，未登记目录用目录名。 */
  projectName: string
  title: string
  summary: string
  evidence: string[]
  suggestions: string[]
  /** 产出这份记录的通用会话。 */
  sourceSessionId: string
  /** 技能 / 工具标识（可选）。 */
  source?: string
  createdAt: number
}

/** 记录一份项目转交内容的结果（宿主工具返回值）。 */
export interface ProjectHandoffRecordResult {
  ok: boolean
  handoff?: ProjectHandoff
  error?: string
}

/** 项目转交记录相关 IPC 通道。 */
export const HANDOFF_IPC = {
  /** 列出某个通用会话名下的结构化项目转交记录（给「转交到项目」弹层用）。 */
  LIST: 'handoff:list',
} as const

/** 用于匹配/展示的最小字段（`ProjectHandoff` 的子集）。 */
export type ProjectHandoffMatchKey = Pick<ProjectHandoff, 'projectId' | 'projectRoot'>

/**
 * 把路径规范化为可比较的字符串（对比用，不用于落盘）：
 * 统一分隔符、去掉末尾斜杠；Windows 路径按不区分大小写比较。
 */
export function normalizeHandoffPath(path: string, platform?: string): string {
  const unified = path.replace(/\\/g, '/').replace(/\/+$/g, '')
  return platform === 'win32' ? unified.toLowerCase() : unified
}

/**
 * 在结构化转交记录里找目标项目对应的那一条。
 *
 * 匹配优先级：
 * 1. 项目 ID（已登记项目的唯一身份，精确相等）；
 * 2. 规范化后的真实路径（未登记目录 / 拿不到 ID 时的路径相等）。
 *
 * 关键约束：记录里带了 `projectId` 时只按 ID 匹配——ID 对不上就不匹配，
 * 不降级到路径或名称，避免两个名字相近的项目串数据。
 */
export function findProjectHandoff(
  handoffs: readonly ProjectHandoff[],
  target: { projectId?: string | null; projectRoot?: string | null },
  platform?: string,
): ProjectHandoff | null {
  const targetId = target.projectId ?? ''
  if (targetId) {
    const byId = handoffs.find((item) => item.projectId === targetId)
    if (byId) return byId
  }
  const targetRoot = target.projectRoot ? normalizeHandoffPath(target.projectRoot, platform) : ''
  if (!targetRoot) return null
  return (
    handoffs.find((item) => {
      if (item.projectId) return false
      return normalizeHandoffPath(item.projectRoot, platform) === targetRoot
    }) ?? null
  )
}

/**
 * 本会话里是否已有「带项目 ID 的结构化记录」。
 *
 * 有这类记录说明这份会话产出了结构化的项目归属：目标项目匹配不到时不应该再
 * 退回按名称解析旧 Markdown 报告（否则又会出现同名/近名前缀项目串内容）。
 */
export function hasIdentifiedHandoffs(handoffs: readonly ProjectHandoff[]): boolean {
  return handoffs.some((item) => typeof item.projectId === 'string' && item.projectId.length > 0)
}
