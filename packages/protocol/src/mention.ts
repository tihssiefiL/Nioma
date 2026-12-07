/**
 * `@` 引用 token 的语法与来源。
 *
 * Agent 的 cwd 是绑定项目根，但会话生成文件落在 `~/.nioma/sessions/<id>/generated`，
 * 不在项目里。token 必须能自证来源，否则主进程只能按项目根解析，生成文件永远被判越界：
 *
 * - 裸 token（`@src/main.ts`）：项目相对路径，行为与历史版本完全一致。
 * - `gen:` 前缀（`@gen:reports/out.md`）：会话生成目录下的相对路径。
 *
 * 前缀只在渲染层与主进程这一层解释，避免两边各写一套规则后漂移。
 * `gen:` 因此是保留前缀：项目里形如 `gen:xxx` 的路径不会被当作项目路径解析。
 */

export type MentionSource = 'project' | 'generated'

/** 会话生成目录的 token 前缀，含分隔符。 */
export const GENERATED_MENTION_PREFIX = 'gen:'

export interface ParsedMention {
  source: MentionSource
  /** 项目相对路径，或 `generated` 根下的相对路径。 */
  path: string
}

/** 把来源与相对路径编码成可写进正文的 token。 */
export function mentionToken(source: MentionSource, path: string): string {
  return source === 'generated' ? `${GENERATED_MENTION_PREFIX}${path}` : path
}

/** 解析一个 token；空路径仍按来源返回，由调用方决定如何降级。 */
export function parseMention(token: string): ParsedMention {
  if (token.startsWith(GENERATED_MENTION_PREFIX)) {
    return { source: 'generated', path: token.slice(GENERATED_MENTION_PREFIX.length) }
  }
  return { source: 'project', path: token }
}
