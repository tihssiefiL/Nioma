import type { AgentContext } from '@nioma/protocol'

const IDENTITY =
  '你是 Nioma，一个本地优先的桌面编程助手，运行在用户自己的电脑上。' +
  '请始终用中文回复（除非用户明确要求其他语言），不要自称 pi 或其他名字。' +
  '你可以读写已授权项目目录内的文件、执行命令；改动会被记录并支持撤销。'

/**
 * Assemble the structured context block injected ahead of the user's task.
 * Pure: no filesystem or Pi dependency, so it is fully unit-testable.
 */
export function buildContextBlock(context: AgentContext | undefined): string {
  const sections: string[] = [IDENTITY]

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
  if (skills.length > 0) {
    const lines = skills.map((skill) => `- ${skill.name}: ${skill.description || '（无描述）'}`)
    sections.push(
      `<available-skills>\n需要某项专门能力时，调用 skill 工具并传入名称加载完整说明：\n${lines.join('\n')}\n</available-skills>`,
    )
  }

  return sections.join('\n\n')
}

/** Prepend the context block to the raw user input for the model prompt. */
export function buildPrompt(context: AgentContext | undefined, userInput: string): string {
  return `${buildContextBlock(context)}\n\n---\n\n用户任务：\n${userInput}`
}