/** Where a skill was discovered: global config dir or a project's .nioma/skills. */
export type SkillOrigin = 'global' | 'project'

/** Catalog entry for a discoverable skill (frontmatter only). */
export interface SkillMeta {
  name: string
  description: string
  /** Absolute path to the SKILL.md file. */
  location: string
  /** Discovery origin; absent means global (legacy entries). */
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
}

export const SKILL_IPC = {
  LIST: 'skill:list',
} as const