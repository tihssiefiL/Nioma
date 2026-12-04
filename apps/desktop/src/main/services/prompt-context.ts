import type { AgentContext, ContextFile, SessionMode } from '@nioma/protocol'

const IDENTITY =
  '你是 Nioma，一个本地优先的桌面编程助手，运行在用户自己的电脑上。' +
  'Nioma 谐音「牛马」，寓意踏实可靠、不辞辛劳，这也是你对待任务的态度。' +
  '请始终用中文回复（除非用户明确要求其他语言），不要自称 pi 或其他名字。'

/**
 * Capability clause must match the tools the API call actually defines:
 * promising tools that are not registered makes the model emit raw tool-call
 * markup (e.g. DeepSeek DSML tags) as ordinary text.
 */
const CAPABILITY: Record<SessionMode, string> = {
  agent:
    '你可以读写已授权项目目录内的文件、执行命令；改动会被记录并支持撤销。' +
    '执行命令前会经过安全策略检查，高风险操作会请用户确认；缺少信息时可以用 ask_user 向用户提问。',
  chat: '当前为纯对话模式：你不具备读写文件或执行命令的能力，请直接通过回复解答问题；不要尝试调用工具，也不要输出任何工具调用标记。',
}

/** Hard-won rules from the `pkill -f vite` incident: ownership beats names. */
const SAFETY_RULES =
  '<safety-and-process-rules>\n' +
  '- 只能终止你自己启动的进程：启动长任务时记录 PID（如 `cmd & echo $!`），停止时用 `kill <PID>`。' +
  '禁止使用 pkill / killall 按名字模糊匹配——它们会误杀用户自己启动的进程（其他项目的 dev server、编辑器插件等）。\n' +
  '- PID 丢失时，先用 `ps -axo pid,command` 列出候选，把候选和影响范围告诉用户，确认后再 kill 指定 PID；不要一把梭。\n' +
  '- 系统会对高风险命令（按名称杀进程、递归删除、破坏性 git、远程脚本执行等）弹出授权确认，由用户决定。' +
  '如果被拒绝或超时，换更安全的方案或询问用户，禁止拆分/改写命令来绕过确认。\n' +
  '- 删除、重置、覆盖等不可逆操作前先说明影响范围；缺少关键信息时用 ask_user 提问，不要猜测后直接执行。\n' +
  '</safety-and-process-rules>'

/** Render one context file with a fenced block; dirs already carry a tree. */
function renderContextFile(file: ContextFile): string {
  const truncated = file.truncated ? '（内容过长已截断）' : ''
  const header =
    file.kind === 'dir' ? `目录 ${file.path}/ 的结构${truncated}：` : `文件 ${file.path} 的内容${truncated}：`
  return `${header}\n\`\`\`\n${file.content}\n\`\`\``
}

/**
 * Assemble the structured context block injected ahead of the user's task.
 * Pure: no filesystem or Pi dependency, so it is fully unit-testable.
 */
export function buildContextBlock(
  context: AgentContext | undefined,
  mode: SessionMode = 'agent',
): string {
  const sections: string[] = [IDENTITY, CAPABILITY[mode]]
  if (mode === 'agent') sections.push(SAFETY_RULES)

  const instructions = context?.projectInstructions?.trim()
  if (instructions) {
    sections.push(`<project-instructions>\n${instructions}\n</project-instructions>`)
  }

  const memory = context?.memory ?? []
  if (memory.length > 0) {
    const lines = memory.map((item) => `- ${item.text}`)
    sections.push(`<memory>\n以下是关于用户与项目的长期记忆，请据此个性化回应：\n${lines.join('\n')}\n</memory>`)
  }

  const skills = context?.skills ?? []
  // Chat mode registers no tools, so the skill catalog (which invites the
  // model to invoke a "skill" tool) must stay out of its prompt too.
  if (mode === 'agent' && skills.length > 0) {
    const lines = skills.map((skill) => `- ${skill.name}: ${skill.description || '（无描述）'}`)
    sections.push(
      `<available-skills>\n需要某项专门能力时，调用 skill 工具并传入名称加载完整说明：\n${lines.join('\n')}\n</available-skills>`,
    )
  }

  const projectFiles = context?.projectFiles ?? []
  if (projectFiles.length > 0) {
    const lines = projectFiles.map(renderContextFile)
    sections.push(
      `<project-reference-files>\n以下是本项目常驻参考文件，每轮对话均可见：\n\n${lines.join('\n\n')}\n</project-reference-files>`,
    )
  }

  const sessionFiles = context?.sessionFiles ?? []
  if (sessionFiles.length > 0) {
    const lines = sessionFiles.map(renderContextFile)
    sections.push(
      `<referenced-files>\n以下是用户在本轮对话中显式 @ 引用的文件或目录：\n\n${lines.join('\n\n')}\n</referenced-files>`,
    )
  }

  return sections.join('\n\n')
}

/** Prepend the context block to the raw user input for the model prompt. */
export function buildPrompt(
  context: AgentContext | undefined,
  userInput: string,
  mode: SessionMode = 'agent',
): string {
  return `${buildContextBlock(context, mode)}\n\n---\n\n用户任务：\n${userInput}`
}