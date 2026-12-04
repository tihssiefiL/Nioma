import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Skill, SkillInfo, SkillMeta } from '@nioma/protocol'
import { getConfigDir } from '../config-paths'

export interface SkillUsage {
  count: number
  lastUsed: number
}

/** A skill counts as stale after 30 days without use. */
export const SKILL_STALE_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Pure merge of catalog entries and usage stats. Never-used skills get
 * `usage: null` and are not stale; previously used skills become stale once
 * their last use is older than SKILL_STALE_MS.
 */
export function summarizeSkills(
  metas: SkillMeta[],
  stats: Map<string, SkillUsage>,
  now: number = Date.now(),
): SkillInfo[] {
  return metas.map((meta) => {
    const usage = stats.get(meta.name) ?? null
    return {
      ...meta,
      usage,
      stale: usage !== null && now - usage.lastUsed > SKILL_STALE_MS,
    }
  })
}

interface UsageEvent {
  name: string
  at: number
}

/** Parse YAML-ish frontmatter (key: value) plus the markdown body. */
export function parseSkillMarkdown(
  content: string,
  location: string,
): { meta: SkillMeta; body: string } | null {
  const normalized = content.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) return null

  const end = normalized.indexOf('\n---', 4)
  if (end === -1) return null

  const frontmatter = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n+/, '')

  const fields: Record<string, string> = {}
  for (const line of frontmatter.split('\n')) {
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line.trim())
    if (!match) continue
    const key = match[1]
    const value = match[2]
    if (key === undefined || value === undefined) continue
    fields[key.toLowerCase()] = value.trim().replace(/^['"]|['"]$/g, '')
  }

  const name = fields.name
  if (!name) return null

  return {
    meta: { name, description: fields.description ?? '', location },
    body,
  }
}

/**
 * Discovers skills under a directory of `{name}/SKILL.md` folders, loads their
 * bodies on demand, and tracks usage in an append-only jsonl log.
 */
export class SkillStore {
  constructor(
    private readonly skillsDir: string = join(getConfigDir(), 'skills'),
    private readonly usagePath: string = join(getConfigDir(), 'skill-usage.jsonl'),
  ) {}

  list(): SkillMeta[] {
    if (!existsSync(this.skillsDir)) return []

    const metas: SkillMeta[] = []
    for (const entry of readdirSync(this.skillsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const location = join(this.skillsDir, entry.name, 'SKILL.md')
      if (!existsSync(location)) continue

      try {
        const parsed = parseSkillMarkdown(readFileSync(location, 'utf8'), location)
        if (parsed) metas.push(parsed.meta)
      } catch {
        // Skip unreadable skills rather than failing discovery.
      }
    }

    return metas.sort((a, b) => a.name.localeCompare(b.name))
  }

  /** Catalog plus usage stats, for the settings UI. */
  listInfo(now: number = Date.now()): SkillInfo[] {
    return summarizeSkills(this.list(), this.usageStats(), now)
  }

  load(name: string): Skill | null {
    const meta = this.list().find((item) => item.name === name)
    if (!meta) return null

    try {
      const parsed = parseSkillMarkdown(readFileSync(meta.location, 'utf8'), meta.location)
      if (!parsed) return null
      return { ...parsed.meta, body: parsed.body }
    } catch {
      return null
    }
  }

  recordUsage(name: string): void {
    mkdirSync(dirname(this.usagePath), { recursive: true })
    const event: UsageEvent = { name, at: Date.now() }
    appendFileSync(this.usagePath, `${JSON.stringify(event)}\n`, 'utf8')
  }

  usageStats(): Map<string, SkillUsage> {
    const stats = new Map<string, SkillUsage>()
    if (!existsSync(this.usagePath)) return stats

    for (const line of readFileSync(this.usagePath, 'utf8').split('\n')) {
      if (!line.trim()) continue
      let event: UsageEvent
      try {
        event = JSON.parse(line) as UsageEvent
      } catch {
        continue
      }
      if (typeof event.name !== 'string' || typeof event.at !== 'number') continue

      const existing = stats.get(event.name)
      if (existing) {
        existing.count += 1
        existing.lastUsed = Math.max(existing.lastUsed, event.at)
      } else {
        stats.set(event.name, { count: 1, lastUsed: event.at })
      }
    }

    return stats
  }
}