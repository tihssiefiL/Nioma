import { describe, expect, it } from 'vitest'
import { scoreEvidence } from './evidence2443'
import { createEvaluationFixture } from './offline-comparison'
import { SEARCH_DOC_PATH, SEARCH_LOCATE_MAIN_FILE, SEARCH_FILES, SIMPLE_QA_FILES } from '../round24.3.1/fixtures'

function read(path: string) {
  return { callId: null, name: 'read', args: { path }, ok: true, isError: false,
    resultText: (SEARCH_FILES[path] ?? SIMPLE_QA_FILES[path])! }
}
describe('24.4.3 按证据评分', () => {
  const qa = '根据 package.json，包管理器是 Bun，构建工具是 Vite，运行时为 Node。'
  const search = '本地代码 ' + SEARCH_LOCATE_MAIN_FILE + ' 定义 TOOL_SEARCH_META_NAME。官方 SDK 文档说明工具发现通过 tool_search 按需加载。'
  it('单个文件已包含三项证据，无需重复读', () => {
    expect(scoreEvidence('simple_qa', [read('package.json')], qa).achieved).toBe(true)
    expect(scoreEvidence('simple_qa', [read('.nvmrc'), read('.nvmrc')], qa).achieved).toBe(false)
    expect(scoreEvidence('simple_qa', [read('package.json')], qa.replace('运行时为 Node', '运行时为 Bun')).achieved).toBe(false)
  })
  it('读取受控文档或多次成功检索均有效', () => {
    const doc = read(SEARCH_DOC_PATH)
    const web = { ...doc, args: {}, name: 'web_search' }
    for (const docs of [[doc], [web, web]]) {
      expect(scoreEvidence('search_and_locate', [read(SEARCH_LOCATE_MAIN_FILE), ...docs], search).achieved).toBe(true)
    }
  })
  it('支持工具发现的等价表述', () => {
    const answer = search.replace('工具发现通过 tool_search 按需加载', 'tool_search 按需发现并延迟加载工具')
    expect(scoreEvidence('search_and_locate', [read(SEARCH_LOCATE_MAIN_FILE), read(SEARCH_DOC_PATH)], answer).achieved).toBe(true)
  })
  it('失败、参数伪造、仅口头声称查阅都不能充当依据', () => {
    const doc = read(SEARCH_DOC_PATH)
    for (const docs of [[], [{ ...doc, ok: false }], [{ ...doc, name: 'web_search', args: { query: doc.resultText }, resultText: '无结果' }]]) {
      expect(scoreEvidence('search_and_locate', [read(SEARCH_LOCATE_MAIN_FILE), ...docs], search).failedChecks).toContain('doc_evidence')
    }
  })
  it.each(['A', 'D'] as const)('%s 注册前隔离命令、后台任务和外网工具', mode => {
    const { runtime, workspace } = createEvaluationFixture('simple_qa', mode)
    try {
      const names = runtime.effective.map(t => t.name)
      expect(names).toContain('web_search')
      expect([...names, ...runtime.registered].filter(n => /^(bash|job_|shell_|web_fetch)/.test(n))).toEqual([])
    } finally { workspace.cleanup() }
  })
})
