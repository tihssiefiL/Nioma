import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveBuiltinSkillsDir } from './builtin-skills-path'
import { parseSkillMarkdown, SkillStore } from './skill-store'

/**
 * C1 / C2 内置技能（software-management、dependency-vulnerability-review）。
 *
 * builtin-skills.test.ts 已逐个校验内置目录格式；这里补它覆盖不到的两类风险：
 * - 两个新技能能否被真实的内置发现路径（resolveBuiltinSkillsDir → SkillStore builtin）扫到；
 * - SKILL.md 点到的 references 文件是否真实存在、能经宿主 loadResource 读取，
 *   否则模型读到空内容，反而会凭记忆回答。
 */
const APP_ROOT = join(import.meta.dirname, '../../..')
const BUILTIN_DIR = resolveBuiltinSkillsDir(APP_ROOT, false)
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/
const MAX_DESCRIPTION = 2048
const MAX_FILE_BYTES = 1024 * 1024
const JARGON = ['e2e', 'spec', 'assert', 'flaky', 'selector', 'locator', 'CI/CD', 'pipeline', 'LGTM']

interface SkillExpectation {
  /** 用户会说出口的触发示例，必须出现在 description 里（模型只凭这一行决定是否加载）。 */
  triggers: string[]
  /** 正文点到的参考文件：必须存在、可读，且正文写明引用方式。 */
  references: Array<{ path: string; keyword: string }>
  /** 正文必须出现的工具名 / 关键约束。 */
  bodyMustContain: string[]
}

const SKILLS: Record<string, SkillExpectation> = {
  'software-management': {
    triggers: ['帮我安装 Git', '看看 Redis 安装了吗', '把 Redis 启起来', 'Homebrew 是什么'],
    references: [
      { path: 'references/macos.md', keyword: 'Homebrew' },
      { path: 'references/windows.md', keyword: 'WinGet' },
      { path: 'references/linux.md', keyword: '未执行' },
    ],
    bodyMustContain: [
      'env_query',
      'system_operation',
      "'capabilities'",
      "'installed'",
      "'install'",
      "'service-start'",
      '不尝试 brew',
      'sudo',
      '用户拒绝',
      '不要重复安装',
      '未执行',
    ],
  },
  'dependency-vulnerability-review': {
    triggers: ['这条 CVE 影响我哪几个仓库', '按这份公告检查我们的依赖'],
    references: [
      { path: 'references/javascript.md', keyword: 'package-lock.json' },
      { path: 'references/report-template.md', keyword: '待确认' },
    ],
    bodyMustContain: [
      'request_directory_access',
      'dependency_scan',
      "action: 'packages'",
      "action: 'report'",
      'present',
      'reports/',
      '未覆盖',
      '不能算作安全',
    ],
  },
}

function skillFile(name: string): string {
  return join(BUILTIN_DIR, name, 'SKILL.md')
}

describe('C1/C2 built-in skills discovery and content', () => {
  it('resolves the builtin skills dir from the app root and ships both skill folders', () => {
    expect(BUILTIN_DIR).toBe(join(APP_ROOT, 'resources', 'skills'))
    for (const name of Object.keys(SKILLS)) {
      expect(existsSync(skillFile(name)), `${name}/SKILL.md 不存在`).toBe(true)
    }
  })

  it('parses with valid frontmatter and user-facing descriptions', () => {
    for (const [name, spec] of Object.entries(SKILLS)) {
      const file = skillFile(name)
      const content = readFileSync(file, 'utf8')
      expect(statSync(file).size).toBeLessThanOrEqual(MAX_FILE_BYTES)

      const parsed = parseSkillMarkdown(content, file)
      expect(parsed, `${name} 的 frontmatter 解析失败`).not.toBeNull()
      if (!parsed) continue

      expect(parsed.meta.name).toBe(name)
      expect(parsed.meta.name).toMatch(NAME_RE)
      expect(parsed.meta.description.trim().length).toBeGreaterThan(0)
      expect(parsed.meta.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION)
      expect(parsed.meta.description).not.toContain('\n')

      // 触发词 / 反例都在 description 里：模型只凭这一行决定是否加载。
      for (const trigger of spec.triggers) {
        expect(parsed.meta.description, `${name} 的 description 缺少触发示例「${trigger}」`).toContain(trigger)
      }
      // 沿用 builtin-skills.test.ts 的术语约束：描述要用用户的话说。
      for (const word of JARGON) {
        const hit = new RegExp(`\\b${word}\\b`, 'i').test(parsed.meta.description)
        expect(hit, `${name} 的 description 含开发者术语「${word}」`).toBe(false)
      }

      expect(parsed.body.trim().length).toBeGreaterThan(400)
      for (const needle of spec.bodyMustContain) {
        expect(parsed.body, `${name} 正文缺少「${needle}」`).toContain(needle)
      }
    }
  })

  it('is discovered by the builtin SkillStore scan with readable references', () => {
    const temp = mkdtempSync(join(tmpdir(), 'nioma-builtin-c1c2-'))
    try {
      const store = new SkillStore({
        skillsDir: join(temp, 'user-skills'),
        usagePath: join(temp, 'usage.jsonl'),
        indexPath: join(temp, 'index.json'),
        builtinDir: BUILTIN_DIR,
      })
      const builtin = store.list().filter((item) => item.source === 'builtin')

      for (const [name, spec] of Object.entries(SKILLS)) {
        const meta = builtin.find((item) => item.name === name)
        expect(meta, `${name} 没被内置技能扫描发现`).toBeTruthy()
        if (!meta) continue
        expect(meta.location).toBe(skillFile(name))
        expect(meta.description.trim().length).toBeGreaterThan(0)

        for (const ref of spec.references) {
          expect(meta.resources ?? [], `${name} 的资源清单缺少 ${ref.path}`).toContain(ref.path)
          const text = store.loadResource(name, ref.path)
          expect(text.length, `${name}/${ref.path} 内容过短`).toBeGreaterThan(500)
          expect(text).toContain(ref.keyword)
        }
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  })

  it('points at every shipped reference file from its SKILL.md body', () => {
    for (const [name, spec] of Object.entries(SKILLS)) {
      const body = readFileSync(skillFile(name), 'utf8')
      for (const ref of spec.references) {
        const file = join(BUILTIN_DIR, name, ref.path)
        expect(existsSync(file), `${name}/${ref.path} 不存在`).toBe(true)
        expect(statSync(file).size).toBeLessThanOrEqual(MAX_FILE_BYTES)
        // 正文要告诉模型怎么读资源（skill(name, resource)），否则资源写了也没人读。
        expect(body, `${name} 正文没有提到 ${ref.path}`).toContain(ref.path)
      }
    }
  })
})
