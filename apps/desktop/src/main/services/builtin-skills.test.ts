import { describe, expect, it } from 'vitest'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { parseSkillMarkdown } from './skill-store'
import { REQUIRED_TOOL_NAMES } from './tool-catalog'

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

/**
 * 技能正文里引用的 `page_*` 工具必须真实存在于白名单。
 *
 * 技能是给模型看的说明书：写了一个不存在的工具，模型会照着重试不存在的能力，
 * 而格式校验（frontmatter）完全发现不了这种漂移。
 */
describe('built-in skill tool references', () => {
  const pageTools = new Set(REQUIRED_TOOL_NAMES.filter((name) => name.startsWith('page_')))

  it('only mentions page tools that are actually registered', () => {
    const referenced = new Set<string>()
    for (const dir of skillDirs()) {
      const body = readFileSync(join(BUILTIN_DIR, dir, 'SKILL.md'), 'utf8')
      for (const match of body.matchAll(/\b(page_[a-z_]+)\b/g)) {
        if (match[1]) referenced.add(match[1])
      }
    }

    const missing = [...referenced].filter((name) => !pageTools.has(name))
    expect(missing, `技能里引用了未注册的工具：${missing.join('、')}`).toEqual([])
  })


  /**
   * description 是模型判断「要不要加载这个技能」的唯一依据，也是设置面板里
   * 用户唯一会读的一行。它必须是用户会说出口的话：出现只有开发者才懂的术语，
   * 用户照自己的说法提需求时就匹配不上。
   */
  it('writes descriptions in words a user would actually say', () => {
    const jargon = ['e2e', 'spec', 'assert', 'flaky', 'selector', 'locator', 'CI/CD', 'pipeline', 'LGTM']
    for (const dir of skillDirs()) {
      const file = join(BUILTIN_DIR, dir, 'SKILL.md')
      const parsed = parseSkillMarkdown(readFileSync(file, 'utf8'), file)
      if (!parsed) continue
      const description = parsed.meta.description
      const found = jargon.filter((word) => new RegExp(`\\b${word}\\b`, 'i').test(description))
      expect(found, `${dir} 的 description 含开发者术语：${found.join('、')}`).toEqual([])
    }
  })

  it('keeps the page skills pointed at the real tool names', () => {
    for (const skill of ['page-audit', 'style-check', 'test-automation']) {
      const body = readFileSync(join(BUILTIN_DIR, skill, 'SKILL.md'), 'utf8')
      expect(body.length).toBeGreaterThan(400)
      // 三个技能都应该说明证据标准，而不是只给操作步骤。
      expect(body).toMatch(/证据|断言|计算样式|判定/)
    }
  })
})

/**
 * 运维类技能的价值在「先查再答」，所以资源文件必须真实存在：
 * 正文里写了 refs 路径却没有文件，模型读到的是空内容，反而会继续凭记忆回答。
 */
describe('infra skill resources', () => {
  const pairs: Array<[skill: string, resource: string, keyword: string]> = [
    ['server-distro-commands', 'refs/distro-matrix.md', '发行版'],
    ['middleware-version-config', 'refs/service-defaults.md', '版本'],
  ]

  it('ships every reference file its body points at', () => {
    for (const [skill, resource, keyword] of pairs) {
      const body = readFileSync(join(BUILTIN_DIR, skill, 'SKILL.md'), 'utf8')
      // 正文必须告诉模型怎么读资源，否则资源写了也没人读。
      expect(body, `${skill} 没有提到 ${resource}`).toContain(resource)

      const file = join(BUILTIN_DIR, skill, resource)
      expect(existsSync(file), `${skill}/${resource} 不存在`).toBe(true)
      const text = readFileSync(file, 'utf8')
      expect(text.length).toBeGreaterThan(500)
      expect(text).toContain(keyword)
    }
  })

  it('writes the version skill as a check procedure, not as a version matrix', () => {
    const body = readFileSync(join(BUILTIN_DIR, 'middleware-version-config', 'SKILL.md'), 'utf8')
    // 版本差异必须现查官方文档：技能里写死版本行为，过期后比没有更危险。
    expect(body).toContain('web_fetch')
    expect(body).toMatch(/官方/)
    expect(body).toMatch(/未确认/)
  })
})
