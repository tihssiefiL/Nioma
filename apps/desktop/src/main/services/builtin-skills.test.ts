import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseSkillMarkdown } from './skill-store'

/**
 * 内置技能随应用分发，格式错误不会在开发期报错，只会在用户机器上表现为
 * 「技能缺失」。这里逐个校验 resources/skills 下的实体，把问题挡在提交前。
 */
const BUILTIN_DIR = join(import.meta.dirname, '../../../resources/skills')
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const MAX_FILE_BYTES = 1024 * 1024
const MAX_DESCRIPTION = 2048

function skillDirs(): string[] {
  return readdirSync(BUILTIN_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

describe('built-in skills', () => {
  it('ships at least one skill and every skill parses', () => {
    const dirs = skillDirs()
    expect(dirs.length).toBeGreaterThan(0)

    for (const dir of dirs) {
      const file = join(BUILTIN_DIR, dir, 'SKILL.md')
      const content = readFileSync(file, 'utf8')
      expect(statSync(file).size).toBeLessThanOrEqual(MAX_FILE_BYTES)

      const parsed = parseSkillMarkdown(content, file)
      expect(parsed, `${dir} 的 frontmatter 解析失败`).not.toBeNull()
      if (!parsed) continue

      expect(parsed.meta.name).toBe(dir)
      expect(parsed.meta.name).toMatch(NAME_RE)
      expect(parsed.meta.description.trim().length).toBeGreaterThan(0)
      expect(parsed.meta.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION)
      expect(parsed.meta.description).not.toContain('\n')
      expect(parsed.body.trim().length).toBeGreaterThan(0)
    }
  })
})
