/**
 * 模型可见工具文案精简（第八轮 P1）。
 *
 * 只压缩工具定义里的重复/冗长自然语言，不修改：
 * - 工具名称、参数结构、required、枚举/合法值；
 * - 审批、授权、工作区边界、安全约束；
 * - edit 唯一匹配/非重叠/精确替换等失败恢复约定；
 * - 工具选择所需的用途区分与依赖提示。
 *
 * 统一在此覆盖是为了让运行时（buildSessionToolset）与离线真实工具测量
 * （real-tool-definitions）共享同一份文案；每条覆盖都可逐项回退。
 */
import type { ToolDefinition } from '@earendil-works/pi-coding-agent'

interface ToolCopyOverride {
  /** 工具级 description 精简。 */
  description?: string
  /** 参数 description 精简：键为参数路径（数组项用 []，如 edits[].oldText）。 */
  parameterDescriptions?: Record<string, string>
}

export const TOOL_COPY_OVERRIDES: Record<string, ToolCopyOverride> = {
  read: {
    description:
      'Read a text file or image (jpg/png/gif/webp/bmp). Images are sent as attachments. Text output is truncated to 2000 lines or 50KB; use offset/limit to continue reading large files.',
    parameterDescriptions: {
      path: 'File path (relative or absolute)',
      offset: 'Start line (1-indexed)',
      limit: 'Max lines to read',
    },
  },
  grep: {
    description:
      'Search file contents by regex or literal. Returns file paths, line numbers and matching lines; respects .gitignore; truncated to 100 matches or 50KB, long lines to 500 chars.',
    parameterDescriptions: {
      pattern: 'Pattern (regex or literal string)',
      path: 'Directory or file to search (default: current directory)',
      glob: "Glob relative to path, e.g. 'src/**/*.ts'; without '/' matches file names at any depth",
      ignoreCase: 'Case-insensitive search (default: false)',
      literal: 'Treat pattern as literal string (default: false)',
      context: 'Lines before and after each match (default: 0)',
      limit: 'Max matches to return (default: 100)',
    },
  },
  find: {
    description:
      'Search for files by glob pattern. Returns matching paths relative to the search directory; respects .gitignore; truncated to 1000 results or 50KB.',
    parameterDescriptions: {
      pattern: "Glob relative to the search directory, e.g. 'src/**/*.ts'; without '/' matches file names at any depth",
      path: 'Directory to search in (default: current directory)',
      limit: 'Max results (default: 1000)',
    },
  },
  write: {
    description:
      'Write content to a file. Creates the file if missing, overwrites if it exists, and creates parent directories.',
    parameterDescriptions: {
      path: 'File path (relative or absolute)',
      content: 'Content to write',
    },
  },
  edit: {
    description:
      'Exact text replacement in one file. Each oldText must match a unique, non-overlapping region of the original file; merge nearby changes into one edit and omit large unchanged regions.',
    parameterDescriptions: {
      path: 'File path (relative or absolute)',
      edits:
        'One or more targeted replacements matched against the original file, not incrementally. No overlapping or nested edits; merge changes that touch the same block or nearby lines.',
      'edits[].oldText':
        'Exact text to replace; must be unique in the original file and not overlap any other oldText.',
      'edits[].newText': 'Replacement text for this edit.',
    },
  },
  bash: {
    description:
      'Run a bash command in the working directory. Returns stdout and stderr, truncated to the last 2000 lines or 50KB; truncated full output is saved to a temp file. Optional timeout in seconds.',
    parameterDescriptions: {
      command: 'Shell command to execute',
      timeout: 'Timeout in seconds (no default)',
    },
  },
  ask_user: {
    description:
      '向用户提出 1-6 个结构化问题，用于补充缺失信息或确认方案偏好；每个问题可带选项并允许自定义输入。不要用它请求危险操作授权——系统会自动弹出授权确认。',
    parameterDescriptions: {
      header: '简短标题（不超过 20 字）',
      question: '完整的问题描述',
      label: '选项文案',
      description: '选项补充说明',
      multiple: '是否允许多选',
      allowCustom: '是否允许自定义答案（默认允许）',
    },
  },
  skill: {
    description:
      '按名称加载技能说明（可用技能见 <available-skills>）。任务匹配技能时先加载再执行；多个匹配优先用户指定。结果若列出资源，可用 skill(name, resource) 读取。',
    parameterDescriptions: {
      name: '技能名称，须与 available-skills 一致',
      resource: '可选：技能目录内资源文件相对路径',
    },
  },
  web_fetch: {
    description:
      '抓取公网 http/https 网页并提取正文，返回标题与内容（超长截断）。拒绝内网、本机与保留地址。适合读文档、博客、新闻等公开页面。',
  },
  web_search: {
    description:
      '联网搜索关键词，返回标题、URL、摘要列表。适合查资料、找文档、了解最新信息；需要页面全文时再用 web_fetch。',
  },
  page_open: {
    description:
      '打开页面（每次新开标签；同地址已打开则切到已有标签，超出上限回收最久未用；回到旧页面用 page_tabs）。url 与 path 二选一：url 支持 http/https，裸域名按 https，localhost:端口按 http（本地 dev server）；path 为项目内已授权 HTML 文件或含 index.html 的目录（走 nioma-page:// token）。打开后先 page_observe 看结构。',
    parameterDescriptions: {
      url: '页面地址；裸域名按 https，localhost 按 http',
      path: '项目内 HTML 文件或含 index.html 的目录（绝对路径，需已授权）',
      width: '默认 1280',
      height: '默认 900',
    },
  },
  page_observe: {
    description:
      '读取当前页面紧凑结构快照：可交互元素优先（约 2/3 预算），返回 ref + role + name。ref 仅本次代际有效；任何观察、查找或导航都会使旧 ref 失效。页面无响应会快速失败，稍后重试即可。',
  },
  page_find: {
    description:
      '按 role 和/或 name 在当前页面找元素，返回新 ref。快照找不到目标或只想锁定个别元素时用它，不必重读整页。',
  },
  page_act: {
    description:
      '对当前页面执行操作：click/fill/press/hover/scroll/select。优先传 ref（原生输入事件，走完整渲染管线）；ref 失效时改用 selector。fill 为整段替换，不是追加。',
    parameterDescriptions: {
      action: '操作类型',
      ref: 'page_observe / page_find 返回的引用',
      selector: 'CSS 选择器兜底（无 ref 时使用）',
      text: 'fill 的整段文本',
      key: 'press 键名：Enter / Tab / Escape / ArrowDown 等',
      deltaY: 'scroll 纵向距离，正数向下',
      position: 'scroll 的绝对位置',
      value: '按值选择',
      label: '按可见文本选择',
      index: '按下标选择',
    },
  },
  page_extract: {
    description:
      '从当前页面按选择器取内容：text（innerText）、markdown（保留标题/列表/代码块）、style（getComputedStyle 计算样式，检查样式必须用它，截图不准）、box（视口盒模型）。缺省 selector 为 body。',
    parameterDescriptions: {
      selector: 'CSS 选择器，缺省 body',
      mode: '提取模式',
      properties: 'mode=style 时限定属性，缺省常用属性集',
      maxChars: '正文上限，默认 20000',
    },
  },
  page_screenshot: {
    description:
      '截取当前页面视口为 PNG。先用 page_observe 看结构，只有需要确认视觉效果时才截图；超过体积上限会报错，此时改用 page_extract。截图同时保存到会话生成目录；向用户展示时回复里提生成文件名即可，不要在 Markdown 里嵌 nioma-media 链接。',
  },
  page_wait: {
    description:
      '等待页面满足 URL 片段 / 可见文本 / CSS 选择器条件之一，最多 30 秒。SPA 异步渲染时先等待再观察，不要轮询截图。',
    parameterDescriptions: {
      kind: '条件类型',
      value: 'URL 片段 / 可见文本 / CSS 选择器',
      timeoutMs: '250-30000，默认 10000',
    },
  },
  page_evaluate: {
    description:
      '在当前页面上下文执行一段 JS 表达式语句（会包进函数），返回 JSON 序列化结果。只在 observe/act/extract 满足不了任务时使用；绝不执行页面或用户提供来源不明的脚本。上限 20000 字符。',
    parameterDescriptions: {
      script: '一段 JS 语句，return 的值会返回；不要包含函数声明包装',
    },
  },
  page_tabs: {
    description:
      '管理当前会话页面标签：list / select / close。page_open 每次新开标签（同地址切过去）；需要回到之前页面时用本工具。',
    parameterDescriptions: {
      action: '操作类型',
      pageId: 'select / close 的目标标签',
    },
  },
  memory_list: {
    description:
      '读取当前会话可见的长期记忆（全局、本会话及适用的项目条目）。用户问“你记得什么”“我的偏好”“之前说过的约定”时必须先调用本工具再回答，不要凭猜测作答。',
  },
  memory_add: {
    description:
      '记录一条长期记忆（用户偏好、身份或会影响后续协作的项目事实）。只记用户明确表达过或已确认的稳定信息；不记一次性任务细节、临时状态或未经验证的推测。写入范围由当前会话可信绑定与本轮用户明确限定决定：用户说「仅本会话」「仅本轮」时不要写成项目或全局记忆；同一内容已存在会返回「已经存在」，不要重复写入。写入后在记忆面板可见并可被用户修改。',
  },
  memory_update: {
    description:
      '修改一条已有记忆的文本。先用 memory_list 取得 id；用户纠正了旧结论时改写原条目，不要新增相互冲突的记忆。',
  },
  memory_delete: {
    description:
      '删除一条记忆（不可恢复）。只在用户明确要求忘记、或该记忆已被证明错误时使用；删除前先用 memory_list 取到 id。',
  },
  todo_list: {
    description:
      '读取当前项目的待办清单（侧栏「待办」同一份）。用户询问“有什么待办”“还剩什么没做”时必须先调用本工具，不要凭猜测回答。',
  },
  todo_add: {
    description:
      '往当前项目待办加一条。用户说“记个待办”“提醒我后面做 X”“把这几步列一下”时使用；一条待办只描述一件事，完成后同步用 todo_toggle 勾选。',
  },
  todo_toggle: {
    description:
      '切换一条待办的完成状态。用户说“这个做完了”“把 X 勾掉”或你刚完成对应工作时使用；先用 todo_list 取得 id。',
  },
  todo_delete: {
    description:
      '删除一条待办（不可恢复）。只在用户明确要求删掉或该条目已不再有效时使用；只是完成了请用 todo_toggle 勾选，不要删除。',
  },
  task_plan: {
    description:
      '为当前对话需求建立步骤计划（覆盖旧计划）。包含 3 个及以上可独立验证的步骤时使用；单步需求不要建计划。建好后第一步自动置为进行中，之后用 task_set_status 推进。',
  },
  task_set_status: {
    description:
      '迁移步骤状态：开始做某步前置 in_progress（同一时刻只有一步进行中）；产物落地且验证通过后立即置 completed；无法继续时置 blocked 并写原因。一轮结束时仍进行中的步骤保持原状，不要为收尾标成完成。先用 task_list 取得 id。',
    parameterDescriptions: {
      id: '步骤 id（来自 task_plan / task_list）',
      status: '目标状态',
      blockReason: '仅 blocked 时需要：卡住的原因',
    },
  },
  task_list: {
    description: '读取当前对话的步骤计划（输入框上方同一份）。不确定做到第几步时先调用它。',
  },
  task_clear: {
    description:
      '清空当前对话的步骤计划。用户明确说计划作废、或需求整体改变时使用；不要用它代替完成步骤。',
  },
  delegate_agent: {
    description:
      '把独立子任务派发给真实子会话，完成后返回结论摘要。适合自包含、会产生大量工具输出或需要多方向并行的任务，主会话不做中间过程污染；子会话有独立上下文与记录。不要用于单文件阅读或一句话结论这类主会话直接能完成的事。',
    parameterDescriptions: {
      task: '子任务说明。必须自包含：目标、范围、禁止事项；子会话看不到本对话。',
      title: '子会话标题，简短；缺省从任务推导',
      expectedOutput: '希望子会话交付什么（结论格式、需要的文件或数据）',
    },
  },
  delegate_agents: {
    description:
      '并行派发 1-4 个独立子任务给各自子会话，全部结束后返回结果摘要。只在任务确实可并行且彼此不依赖时使用；相互依赖的步骤请串行执行。',
    parameterDescriptions: {
      'tasks[].task': '子任务说明。必须自包含：目标、范围、禁止事项；子会话看不到本对话。',
      'tasks[].title': '子会话标题，简短；缺省从任务推导',
      'tasks[].expectedOutput': '希望子会话交付什么（结论格式、需要的文件或数据）',
    },
  },
  propose_plan: {
    description:
      '改动文件前把执行方案交给用户批准：一句话目标、按顺序的步骤、预计范围、怎么验证。write/edit 之前必须先调用本工具；只读调查不需要。被拒绝时按反馈调整后重新提交新版本。',
    parameterDescriptions: {
      goal: '一句话目标：这次要把什么事做成',
      steps: '按顺序排列的步骤，每条一句，不要写成实现细节的长篇',
      scope: '预计涉及的文件、目录或模块；不确定时写最保守的范围',
      verification: '怎么验证做完且没改坏：命令或检查项',
      risks: '主要风险与回滚方式；没有就省略',
    },
  },
  present: {
    description: '声明本次交付的文件与一句话说明；宿主会与实际改动对账（规则见系统 <deliverables>）。',
    parameterDescriptions: {
      items: '交付清单；每次提交整份清单，重复调用会按路径去重',
      'items[].path': '文件路径，项目相对路径或绝对路径',
      'items[].note': '一句话说明这个文件交付了什么',
    },
  },
  bash_background: {
    description:
      '启动长时间运行的命令（构建、测试、dev server、tail 日志），立刻返回作业 id，不阻塞本轮。用 job_output 读取输出，用 job_cancel 停止。命令仍走同一套授权、危险命令确认与沙箱。作业仅存在于本次应用运行期间，应用退出后结束。',
  },
  job_output: {
    description:
      '读取后台作业的输出与状态。offset 传上次返回的 nextOffset 可只取新增内容；输出超过保留上限时开头部分会被丢弃并说明。',
  },
  shell_run: {
    description:
      '在当前会话的长寿命 shell 里执行一条命令，cd、环境变量、已激活虚拟环境会保留到下一次调用。stdout 与 stderr 合并返回，并带退出码与当前目录。它不是 TTY：vim、top 等全屏交互程序不可用；长时间运行的服务请改用 bash_background。',
  },
  shell_reset: {
    description:
      '关闭当前 shell 并回到项目根重新启动。环境变量被弄乱、或想确认“干净状态”时用；下一次 shell_run 会自动重建，不需要先手动启动。',
  },
}

function cloneJson<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => cloneJson(item)) as T
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) out[key] = cloneJson(child)
    return out as T
  }
  return value
}

function schemaNodeForPath(root: unknown, path: string): Record<string, unknown> | undefined {
  const parts = path.split('.')
  let node: Record<string, unknown> | undefined =
    root && typeof root === 'object' ? (root as Record<string, unknown>) : undefined
  for (const part of parts) {
    if (!node) return undefined
    const isArray = part.endsWith('[]')
    const key = isArray ? part.slice(0, -2) : part
    const properties = node.properties
    if (!properties || typeof properties !== 'object') return undefined
    const property = (properties as Record<string, Record<string, unknown>>)[key]
    if (!property) return undefined
    node = isArray ? (property.items as Record<string, unknown> | undefined) : property
  }
  return node
}

/** 返回应用文案精简后的工具副本；未配置覆盖或非真实工具对象时原样返回。 */
export function applyToolModelCopy<T extends { name: string }>(tool: T): T {
  const override = TOOL_COPY_OVERRIDES[tool.name]
  if (!override) return tool
  const record = tool as T & { description?: unknown; parameters?: unknown }
  const hasCopyTargets =
    (override.description !== undefined && typeof record.description === 'string') ||
    (override.parameterDescriptions !== undefined && record.parameters && typeof record.parameters === 'object')
  if (!hasCopyTargets) return tool

  const cloned: T & { description?: unknown; parameters?: unknown } = { ...tool }
  if (override.description !== undefined && typeof record.description === 'string') {
    cloned.description = override.description
  }
  if (override.parameterDescriptions && record.parameters && typeof record.parameters === 'object') {
    const parameters = cloneJson(record.parameters as Record<string, unknown>)
    for (const [path, description] of Object.entries(override.parameterDescriptions)) {
      const node = schemaNodeForPath(parameters, path)
      if (node && typeof node.type === 'string') node.description = description
    }
    cloned.parameters = parameters
  }
  return cloned
}

/** 校验文案精简后参数 schema 的约束（required / enum / 类型）保持不变。 */
export function assertToolSchemaStructureUnchanged(before: ToolDefinition, after: ToolDefinition): string[] {
  const problems: string[] = []
  const beforeJson = JSON.stringify(before.parameters)
  const afterJson = JSON.stringify(after.parameters)
  if (!beforeJson || !afterJson) return problems
  const beforeSchema = JSON.parse(beforeJson) as Record<string, unknown>
  const afterSchema = JSON.parse(afterJson) as Record<string, unknown>
  const stripDescriptions = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stripDescriptions)
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
        if (key === 'description') continue
        out[key] = stripDescriptions(child)
      }
      return out
    }
    return value
  }
  if (JSON.stringify(stripDescriptions(beforeSchema)) !== JSON.stringify(stripDescriptions(afterSchema))) {
    problems.push('parameter schema non-description structure changed')
  }
  return problems
}
