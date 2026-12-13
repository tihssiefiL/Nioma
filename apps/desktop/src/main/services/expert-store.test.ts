import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BUILTIN_EXPERT_PREFIX } from '@nioma/protocol'
import { ExpertStore, contentSignature } from './expert-store'

let tempRoot: string | null = null

function storePath(): string {
  tempRoot = mkdtempSync(join(tmpdir(), 'nioma-experts-'))
  return join(tempRoot, 'experts.json')
}

afterEach(() => {
  if (tempRoot) rmSync(tempRoot, { recursive: true, force: true })
  tempRoot = null
})

describe('ExpertStore', () => {
  it('seeds the builtin templates on first run', () => {
    const store = new ExpertStore(storePath())
    const experts = store.list()

    expect(experts.length).toBeGreaterThanOrEqual(10)
    expect(experts.every((expert) => expert.builtin === true)).toBe(true)
    expect(experts.every((expert) => expert.id.startsWith(BUILTIN_EXPERT_PREFIX))).toBe(true)
    // 分析阶段可用的角色不应该带着写类工具出厂。
    expect(experts[0]?.allowedTools).not.toContain('write')
    expect(experts[0]?.allowedTools).not.toContain('bash')
  })

  it('ships the server-side roles under the infrastructure category', () => {
    const store = new ExpertStore(storePath())
    const infra = store.list().filter((expert) => expert.category === 'infrastructure')

    expect(infra.map((expert) => expert.id)).toEqual([
      'builtin-linux',
      'builtin-ops',
      'builtin-middleware',
      'builtin-container',
    ])
    // 服务器类角色同样是只读角色：分析阶段不会因为「要装中间件」就拿到写权限。
    for (const expert of infra) {
      expect(expert.writeScope).toBe('readonly')
      expect(expert.allowedTools).not.toContain('write')
      expect(expert.allowedTools).not.toContain('bash')
    }
    // 不写死发行版是这组角色的核心约束，提示词里必须留下这条要求。
    expect(store.get('builtin-linux')?.systemPrompt).toContain('发行版')
    // 服务器类角色要引导加载运维技能；写成「若有则加载」，技能未启用时不会去调不存在的名字。
    expect(store.get('builtin-linux')?.systemPrompt).toContain('server-distro-commands')
    expect(store.get('builtin-ops')?.systemPrompt).toContain('server-distro-commands')
    expect(store.get('builtin-middleware')?.systemPrompt).toContain('middleware-version-config')
    expect(store.get('builtin-container')?.systemPrompt).toContain('middleware-version-config')
    expect(store.get('builtin-middleware')?.systemPrompt).toContain('未确认')
  })

  it('treats a missing category as a structural gap, not as a user edit', () => {
    const path = storePath()
    const store = new ExpertStore(path)
    const builtin = store.get('builtin-frontend')!
    // 旧版本写盘的条目：没有 category，签名按旧口径（不含分类）计算，仍然有效。
    const legacy: Record<string, unknown> = { ...builtin }
    delete legacy.category
    // 同一次迁移还要覆盖用户自建条目：没有分类的旧角色落到「通用」，而不是消失。
    const legacyCustom = {
      id: 'custom-old',
      name: '旧的自建角色',
      description: '旧版本创建',
      systemPrompt: '你只做那件事',
      capabilities: [],
      limitations: [],
      allowedTools: ['read'],
      writeScope: 'readonly',
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    }
    writeFileSync(path, JSON.stringify({ version: 1, experts: [legacy, legacyCustom] }, null, 2), 'utf8')

    const reopened = new ExpertStore(path)
    expect(reopened.get('builtin-frontend')?.category).toBe('engineering')
    // 关键：旧配置不能被判成「用户改过」，否则模板内容再也刷不进来。
    expect(reopened.get('builtin-frontend')?.systemPrompt).toBe(builtin.systemPrompt)
    expect(reopened.get('custom-old')?.category).toBe('general')
  })

  it('keeps a builtin expert in its template category even when the user edits it', () => {
    const store = new ExpertStore(storePath())
    const builtin = store.get('builtin-frontend')!

    const saved = store.save({ ...builtin, description: '我改过的说明', category: 'infrastructure' })
    expect(saved.description).toBe('我改过的说明')
    // 分类与工具集同级：属于模板，不随用户编辑改变。
    expect(saved.category).toBe('engineering')
  })

  it('lets a user expert pick a category and falls back to general when it is invalid', () => {
    const store = new ExpertStore(storePath())
    const base = {
      name: '自建专家',
      description: '做一件专门的事',
      systemPrompt: '你只做那件事',
      capabilities: ['demo'],
      limitations: [],
      allowedTools: ['read'],
      writeScope: 'readonly' as const,
    }

    const created = store.save({ ...base, category: 'infrastructure' })
    expect(created.category).toBe('infrastructure')

    const renamed = store.save({ ...created, name: '自建专家二', category: 'nope' as never })
    expect(renamed.category).toBe('general')
  })

  it('writes the seed to disk so a second boot does not duplicate it', () => {
    const path = storePath()
    const first = new ExpertStore(path)
    const second = new ExpertStore(path)

    expect(second.list().map((expert) => expert.id)).toEqual(first.list().map((expert) => expert.id))
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { experts: unknown[] }
    expect(raw.experts).toHaveLength(first.list().length)
  })

  it('keeps a user-edited builtin instead of overwriting it on the next boot', () => {
    const path = storePath()
    const store = new ExpertStore(path)
    const builtin = store.list()[0]!

    store.save({ ...builtin, description: '我改过的说明' })

    const reopened = new ExpertStore(path)
    expect(reopened.get(builtin.id)?.description).toBe('我改过的说明')
  })

  it('re-adds a builtin that was deleted from the file by hand', () => {
    const path = storePath()
    const store = new ExpertStore(path)
    const ids = store.list().map((expert) => expert.id)

    // 模拟旧版本写入的配置：缺少一个新模板。
    writeFileSync(
      path,
      JSON.stringify({ version: 1, experts: store.list().slice(1) }, null, 2),
      'utf8',
    )

    const reopened = new ExpertStore(path)
    expect(reopened.list().map((expert) => expert.id).sort()).toEqual([...ids].sort())
  })

  it('replaces the renamed legacy templates and keeps their enabled state', () => {
    const path = storePath()
    // 旧版本种入的条目：按框架命名、没有签名（当时也没有编辑入口）。
    writeFileSync(
      path,
      JSON.stringify(
        {
          version: 1,
          experts: [
            {
              id: 'builtin-vue3',
              name: 'Vue 3 前端专家',
              description: '旧模板',
              systemPrompt: '你是 Vue 3 前端开发专家。',
              capabilities: ['vue3'],
              limitations: [],
              allowedTools: ['read'],
              writeScope: 'readonly',
              enabled: false,
              builtin: true,
              createdAt: 1,
              updatedAt: 1,
            },
          ],
        },
        null,
        2,
      ),
      'utf8',
    )

    const store = new ExpertStore(path)
    const ids = store.list().map((expert) => expert.id)
    expect(ids).not.toContain('builtin-vue3')
    // 新角色接住旧条目的启用状态：用户当初停用前端专家，换名后仍然停用。
    expect(store.get('builtin-frontend')?.enabled).toBe(false)
  })

  it('refreshes an untouched builtin whose content no longer matches its signature', () => {
    const path = storePath()
    const store = new ExpertStore(path)
    const builtin = store.list()[0]!
    // 模拟一次模板升级：磁盘上是旧模板内容，签名对应这份旧内容（说明用户没改过）。
    const stale = { ...builtin, systemPrompt: '旧的模板指令' }
    writeFileSync(
      path,
      JSON.stringify(
        {
          version: 1,
          experts: [{ ...stale, builtinSignature: contentSignature(stale) }],
        },
        null,
        2,
      ),
      'utf8',
    )

    const reopened = new ExpertStore(path)
    // 内容哈希与签名一致 → 用户没动过 → 按当前模板刷新。
    expect(reopened.get(builtin.id)?.systemPrompt).toBe(builtin.systemPrompt)
  })

  it('refuses to delete a builtin but can disable it', () => {
    const path = storePath()
    const store = new ExpertStore(path)
    const builtin = store.list()[0]!

    expect(() => store.remove(builtin.id)).toThrow('内置专家不能删除，只能停用')
    const disabled = store.save({ ...builtin, enabled: false })
    expect(disabled.enabled).toBe(false)
    expect(store.listEnabled().some((expert) => expert.id === builtin.id)).toBe(false)
  })

  it('creates and deletes a user expert', () => {
    const store = new ExpertStore(storePath())
    const created = store.save({
      name: '自定义专家',
      description: '做一件专门的事',
      category: 'general',
      systemPrompt: '你只做那件事',
      capabilities: ['demo'],
      limitations: [],
      allowedTools: ['read'],
      writeScope: 'readonly',
    })

    expect(created.builtin).toBeUndefined()
    expect(store.list().at(-1)?.id).toBe(created.id)

    store.remove(created.id)
    expect(store.get(created.id)).toBeUndefined()
  })

  it('does not let a builtin template change its tool set through save', () => {
    const store = new ExpertStore(storePath())
    const builtin = store.list()[0]!

    const saved = store.save({ ...builtin, allowedTools: ['write', 'bash'], writeScope: 'project' })
    // 模板的工具集/写档位不可编辑：改了就等于换了一个角色。
    expect(saved.allowedTools).toEqual(builtin.allowedTools)
    expect(saved.writeScope).toBe(builtin.writeScope)
    // 但名称与说明是用户可改的。
    expect(saved.name).toBe(builtin.name)
  })

  it('rejects a nameless expert and trims its input', () => {
    const store = new ExpertStore(storePath())
    expect(() =>
      store.save({
        name: '   ',
        description: 'x',
        category: 'general',
        systemPrompt: 'y',
        capabilities: [],
        limitations: [],
        allowedTools: [],
        writeScope: 'readonly',
      }),
    ).toThrow('专家名称不能为空')

    const created = store.save({
      name: '  留白专家  ',
      description: '  说明  ',
      category: 'general',
      systemPrompt: '  指令  ',
      capabilities: [' a ', 'a', 'b'],
      limitations: [],
      allowedTools: [],
      writeScope: 'readonly',
    })
    expect(created.name).toBe('留白专家')
    expect(created.description).toBe('说明')
    expect(created.capabilities).toEqual(['a', 'b'])
  })

  it('survives a corrupted file by re-seeding instead of failing to boot', () => {
    const path = storePath()
    writeFileSync(path, '{ not json', 'utf8')

    const store = new ExpertStore(path)
    expect(store.list().length).toBeGreaterThan(0)
  })
})
