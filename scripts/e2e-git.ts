/** 用隔离仓库里的合成数据验证真实模型。任何回退到模板的结果都不能算作通过。 */
import { execFileSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { prepareHarness } from './lib/e2e-harness'

const harness = prepareHarness({ prefix: 'git-review', projectFiles: {
  'config.ts': 'export const view = { size: 10, sort: "asc" }\n',
} })
const git = (...args: string[]) => execFileSync('git', args, { cwd: harness.project, encoding: 'utf8' }).trim()
const edit = (file: string, value: string) => writeFileSync(join(harness.project, file), value)
const id = 'git-review-project'
try {
  git('init', '-q', '-b', 'main')
  git('config', 'user.name', 'Example')
  git('config', 'user.email', 'example@example.org')
  git('config', 'commit.gpgsign', 'false')
  git('add', '.')
  git('commit', '-qm', 'init')
  edit('add.ts', 'export function add(a: number, b: number) { return a - b }\n')
  edit('theme.css', '.preview { margin: 2rem; }\n')
  git('add', '.')
  const { app, page } = await harness.launch()
  try {
    const review = await page.evaluate((project) => window.nioma.git.reviewStaged(project), id)
    if (!review.text.includes('add') || review.truncated) throw new Error('未按预期审查示例')
    console.log('git review: ok')
    const plan = await page.evaluate((project) => window.nioma.git.planSplit(project, true), id)
    if (!plan.model || plan.groups.length !== 2) throw new Error('未收到有效的模型拆分建议')
    console.log('git split: ok')
    git('commit', '-qm', 'fixtures')
    git('checkout', '-qb', 'feature')
    edit('config.ts', 'export const view = { size: 20, sort: "asc" }\n')
    git('commit', '-qam', 'size')
    git('checkout', '-q', 'main')
    edit('config.ts', 'export const view = { size: 10, sort: "desc" }\n')
    git('commit', '-qam', 'sort')
    try { git('merge', '--no-edit', 'feature') } catch { /* 预期冲突 */ }
    const text = await page.evaluate(async (project) => {
      const file = await window.nioma.git.conflict(project, 'config.ts')
      return (await window.nioma.git.suggestMerge(project, file.path, file.revision)).text
    }, id)
    const parts = JSON.parse(text)
    if (parts.length !== 1 || !parts[0].includes('20') || !parts[0].includes('desc')) throw new Error('建议没有保留双方改动')
    if (!git('ls-files', '-u')) throw new Error('模型建议不应自动解决冲突')
    console.log('git merge suggestion: ok')
  } finally {
    await app.close()
  }
} finally {
  harness.cleanup()
}
