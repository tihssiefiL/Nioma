/** Catalog entry for a discoverable skill (frontmatter only). */
export interface SkillMeta {
  name: string
  description: string
  /** Absolute path to the SKILL.md file. */
  location: string
}

/** A skill with its full markdown body, loaded on demand. */
export interface Skill extends SkillMeta {
  body: string
}

export const SKILL_IPC = {
  LIST: 'skill:list',
} as const