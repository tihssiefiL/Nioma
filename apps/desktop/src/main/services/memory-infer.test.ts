import { describe, expect, it } from 'vitest'
import {
  containsSensitiveSecret,
  inferMemories,
  negatedTerms,
  parseMemoryStatements,
  splitMemoryStatements,
} from './memory-infer'

describe('inferMemories', () => {
  it('captures explicit 记住 statements without the prefix', () => {
    expect(inferMemories('记住：这个项目用 pnpm 管理依赖', [])).toEqual([
      '这个项目用 pnpm 管理依赖',
    ])
    expect(inferMemories('记住 发布前必须跑全量门禁', [])).toEqual(['发布前必须跑全量门禁'])
  })

  it('captures future/always rules as the full sentence', () => {
    expect(inferMemories('以后都用 bun 跑测试', [])).toEqual(['以后都用 bun 跑测试'])
    expect(inferMemories('始终使用中文回复', [])).toEqual(['始终使用中文回复'])
  })

  it('captures tool preferences and 我的X是Y facts', () => {
    expect(inferMemories('我用 macOS 开发', [])).toEqual(['我用 macOS 开发'])
    expect(inferMemories('我的内部版本号偏好是 3.2.1', [])).toEqual([
      '我的内部版本号偏好是 3.2.1',
    ])
  })

  it('captures English remember / use / prefer / my-X-is statements', () => {
    expect(inferMemories('remember: always run typecheck before commit', [])).toEqual([
      'always run typecheck before commit',
    ])
    expect(inferMemories('I use OrbStack for docker', [])).toEqual(['I use OrbStack for docker'])
    expect(inferMemories('my editor is neovim', [])).toEqual(['my editor is neovim'])
  })

  it('never infers from questions', () => {
    expect(inferMemories('你是谁？我的内部版本号偏好是多少？', [])).toEqual([])
    expect(inferMemories('我用什么跑测试？', [])).toEqual([])
    expect(inferMemories('以后都用 bun 吗', [])).toEqual([])
  })

  it('rejects task chatter like 我的意思是/我的需求是', () => {
    expect(inferMemories('我的意思是这个方案不行', [])).toEqual([])
    expect(inferMemories('我的需求是加一个按钮', [])).toEqual([])
  })

  it('ignores ordinary task text', () => {
    expect(inferMemories('帮我写一个排序函数', [])).toEqual([])
    expect(inferMemories('读取 README.md 然后总结', [])).toEqual([])
    expect(inferMemories('', [])).toEqual([])
  })

  it('deduplicates against existing memory (normalized) and within a message', () => {
    const existing = ['这个项目用 pnpm 管理依赖。']
    expect(inferMemories('记住：这个项目用 pnpm 管理依赖', existing)).toEqual([])
    expect(inferMemories('记住：A 规则\n记住：A 规则', [])).toEqual(['A 规则'])
  })

  it('caps at two candidates per message', () => {
    const input = '记住：甲规则要遵守\n记住：乙规则要遵守\n记住：丙规则要遵守'
    expect(inferMemories(input, [])).toEqual(['甲规则要遵守', '乙规则要遵守'])
  })

  it('skips overlong and too-short candidates', () => {
    expect(inferMemories(`记住：${'长'.repeat(121)}`, [])).toEqual([])
    expect(inferMemories('我用它', [])).toEqual([])
  })

  it('scans multi-line messages line by line', () => {
    const input = '帮我改个 bug。\n记住：这个项目用 pnpm 管理依赖\n顺便看下日志。'
    expect(inferMemories(input, [])).toEqual(['这个项目用 pnpm 管理依赖'])
  })
})
describe('inferMemories — 敏感信息与纠正', () => {
  it('合成凭据不会成为候选', () => {
    const inputs = [
      '记住：我的 API Key 是 sk-live-abcdefghijklmnop1234',
      '记住：token 是 ghp_abcdefghijklmnopqrstuvwx1234',
      '记住：Authorization: Bearer synthetic-token-value-123456',
      '记住：数据库连接 postgres://app:synthetic-pass@db.internal:5432/app',
      '记住：私钥 -----BEGIN RSA PRIVATE KEY-----',
      '记住：登录验证码 839201',
      '以后密码都用 synthetic-password-9',
    ]
    for (const input of inputs) expect(inferMemories(input, [])).toEqual([])
  })

  it('普通规则句子不会被误判为敏感信息', () => {
    expect(containsSensitiveSecret('这个项目用 pnpm 管理依赖')).toBe(false)
    expect(containsSensitiveSecret('提交前必须跑全量门禁')).toBe(false)
    expect(inferMemories('记住：提交前必须跑全量门禁', [])).toEqual(['提交前必须跑全量门禁'])
  })

  it('一次性错误日志不成为候选', () => {
    expect(inferMemories('记住：TypeError: x is not a function', [])).toEqual([])
    expect(inferMemories('记住：at Object.<anonymous> (/tmp/a.js:3:7)', [])).toEqual([])
  })

  it('纠正句产生新规则文本，普通「改成」句不会', () => {
    expect(inferMemories('不对，项目 A 改成 pnpm，不再用 Bun', [])).toEqual(['项目 A 使用 pnpm'])
    // 「以后…」句先被既有的兜底规则整句接住，同样是一条有效的新规则
    expect(inferMemories('以后项目 A 改用 pnpm', [])).toEqual(['以后项目 A 改用 pnpm'])
    expect(inferMemories('把它改成红色', [])).toEqual([])
  })

  it('negatedTerms 提取用户明确否定的旧取值', () => {
    expect(negatedTerms('不对，项目 A 改成 pnpm，不再用 Bun')).toEqual(['Bun'])
    expect(negatedTerms('记住：不要在这个项目里写死路径')).toEqual([])
    expect(negatedTerms('以后都用 pnpm')).toEqual([])
  })
})

describe('parseMemoryStatements — 逐句解析', () => {
  it('按行、分号、句号切分语句，每条语句独立保留候选与否定目标', () => {
    expect(splitMemoryStatements('记住：所有项目使用中文；记住：仅项目 A 使用 Bun。')).toEqual([
      '记住：所有项目使用中文',
      '记住：仅项目 A 使用 Bun',
    ])
    const stmts = parseMemoryStatements('记住：所有项目使用中文\n记住：仅项目 A 使用 Bun')
    expect(stmts.map((item) => item.candidate)).toEqual(['所有项目使用中文', '仅项目 A 使用 Bun'])
    expect(stmts.map((item) => item.negated)).toEqual([[], []])

    const correction = parseMemoryStatements('不对，项目 A 改成 pnpm，不再用 Bun')
    expect(correction).toHaveLength(1)
    expect(correction[0]).toMatchObject({
      candidate: '项目 A 使用 pnpm',
      negated: ['Bun'],
      correction: true,
      sensitive: false,
    })
  })

  it('含敏感凭据的语句被标记并丢弃候选与否定目标（不影响其他语句）', () => {
    const stmts = parseMemoryStatements(
      '记住：所有项目使用中文；记住：我的 key 是 sk-proj-abcdefghijklmnop1234',
    )
    expect(stmts).toHaveLength(2)
    expect(stmts[0]).toMatchObject({ candidate: '所有项目使用中文', sensitive: false })
    expect(stmts[1]).toMatchObject({ candidate: null, sensitive: true, negated: [] })
  })
})
