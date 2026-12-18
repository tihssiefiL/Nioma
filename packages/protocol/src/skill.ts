/**
 * 技能实体的来源。技能库是唯一实体层：内置随应用分发（只读），用户上传进
 * `~/.nioma/skills`；`project-legacy` 是旧 `项目根/.nioma/skills` 目录的过渡期
 * 只读来源，提供一键迁库后退役。全局 / 项目 / 对话三级都是引用与激活范围，
 * 不复制实体，库内 name 唯一。
 */
export type SkillSource = 'builtin' | 'user' | 'project-legacy' | 'plugin'

/** @deprecated 改用 `SkillSource`；保留一个版本周期供旧读取方过渡。 */
export type SkillOrigin = 'global' | 'project'

/** Catalog entry for a discoverable skill (frontmatter only). */
export interface SkillMeta {
  name: string
  description: string
  /** Absolute path to the SKILL.md file. */
  location: string
  source: SkillSource
  /** 库索引里的分类（用户可归类的展示分组）；缺省未分类。 */
  category?: string
  tags?: string[]
  /** 预留：市场版本号；本地导入为 null/缺省。 */
  skillVersion?: string | null
  /**
   * 技能目录内除 SKILL.md 外的伴随文件（相对路径，排序）。宿主扫描填充；
   * Agent 经 skill(name, resource) 由宿主在目录内读取，不开放任意文件访问。
   */
  resources?: string[]
  /**
   * 宿主按会话解析目录时打的标记：用户在对话里显式指定（强信号）。
   * 注入时指定组排前并提示模型优先采纳；不是白名单，其余技能仍可自动发现。
   */
  pinned?: boolean
  /** `source: 'plugin'` 时归属的插件 id；运行计划注入的技能带此标记。 */
  pluginId?: string
  /** @deprecated 改用 `source`。 */
  origin?: SkillOrigin
}

/** A skill with its full markdown body, loaded on demand. */
export interface Skill extends SkillMeta {
  body: string
}

/** Aggregated usage for one skill. */
export interface SkillUsageInfo {
  count: number
  /** Epoch ms of the most recent use. */
  lastUsed: number
}

/** Catalog entry enriched with usage stats for the settings UI. */
export interface SkillInfo extends SkillMeta {
  /** null when the skill has never been used. */
  usage: SkillUsageInfo | null
  /** Used before, but not within the last 30 days. Never-used skills are not stale. */
  stale: boolean
  /** 全局启用态：进入所有 Agent 会话目录。内置默认 false，与用户技能同权（2026-12-08 修订）。 */
  global: boolean
}

/**
 * 伴随资源清单项：相对路径 + 字节数。
 *
 * `binary` 缺省视为文本；为 true 时按二进制处理（xlsx、pyc 等），
 * 详情里不提供文本预览，避免用户点到必定失败的「查看」。
 */
export interface SkillResourceEntry {
  path: string
  size: number
  binary?: boolean
}

/**
 * 「用系统程序打开」的结果：不抛错，好让界面把
 * 「系统里没有能打开它的程序」当作可告知的事实而不是异常。
 */
export interface SkillOpenResourceResult {
  ok: boolean
  /** 失败时系统/Electron 给出的原因；成功为空字符串。 */
  message: string
}

/**
 * 技能详情（只读审计视图）：安装后随时复查完整原文，与导入预览同为
 * prompt 注入审查手段；原文含 frontmatter，最忠实。
 */
export interface SkillDetail {
  info: SkillInfo
  /** SKILL.md 全文原文（含 frontmatter）；源码/审计视图用。 */
  content: string
  /** 去掉 frontmatter 的正文（渲染视图用）；解析失败时回退为原文。 */
  body: string
  /** 伴随资源清单（相对路径 + 字节数）；无资源为空数组。 */
  resources: SkillResourceEntry[]
}

/**
 * 导入解析结果（预览载荷，不落盘）。技能正文是给 Agent 的指令，预览即注入
 * 审查：全文必须可见，用户确认后才安装。
 */
export interface SkillImportPreview {
  name: string
  description: string
  body: string
  /** 解析的源文件绝对路径；安装时宿主重新读取并重新校验。 */
  sourcePath: string
  /** 同名冲突：none 无冲突；user 与用户技能同名（可改名/覆盖）；builtin 与内置同名（必须改名）。 */
  conflict: 'none' | 'user' | 'builtin'
  /** zip 导入时的伴随资源清单（相对路径 + 解压后字节数）；单 md 导入缺省。 */
  resources?: SkillResourceEntry[]
}

/** 分类/标签编辑输入；category 传空串清除，tags 整体替换。 */
export interface SkillMetaInput {
  category?: string
  tags?: string[]
}

/** 确认安装时的输入；宿主按 path 重新读取校验，不信任渲染层回传的正文。 */
export interface SkillImportInstallInput {
  /** 与 preview.sourcePath 一致的源文件路径。 */
  path: string
  /** 安装后的全局启用态；缺省 true（保持旧全局目录行为）。 */
  global?: boolean
  /** 安装后追加引用的项目 id 列表（可选）。 */
  projectIds?: string[]
  /** 同名冲突策略：rename 需 newName；overwrite 覆盖同名用户技能（内置不可覆盖）。 */
  conflict?: 'rename' | 'overwrite'
  newName?: string
  category?: string
  tags?: string[]
}

export const SKILL_IPC = {
  LIST: 'skill:list',
  /** 读文件 + 校验 + 冲突检查，返回预览；不落盘。 */
  IMPORT_PARSE: 'skill:import-parse',
  /** 确认后安装：重新读取校验 → 落盘 → 建索引 → 可选全局启用与项目引用。 */
  IMPORT_INSTALL: 'skill:import-install',
  /** 全局启用开关（用户与内置均可开关；内置默认不启用）。 */
  SET_GLOBAL: 'skill:set-global',
  /** 只读详情：全文原文 + 元信息 + 资源清单。 */
  DETAIL: 'skill:detail',
  /** 只读资源内容：宿主在技能目录内 mediated 读取（containment + 仅文本 + 限大小）。 */
  READ_RESOURCE: 'skill:read-resource',
  /**
   * 用系统默认程序打开资源（二进制模板、脚本等）。
   * 路径同样由宿主在技能目录内解析，渲染层拿不到绝对路径。
   */
  OPEN_RESOURCE: 'skill:open-resource',
  /** 删除用户技能（二次确认在渲染层）；清理索引与项目/会话引用。 */
  REMOVE: 'skill:remove',
  /** 编辑用户技能的分类/标签（只改库索引，不改 SKILL.md 本体）。 */
  SET_META: 'skill:set-meta',
} as const