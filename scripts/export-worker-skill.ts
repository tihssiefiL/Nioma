/**
 * 从协议层唯一的模板生成调度 Skill 文档。
 *
 * 设置页「复制 SKILL.md」与仓库文档共用 `buildWorkerSkillTemplate`，避免两处手写漂移。
 * 文档里用占位项目名/id：真实项目由设置页按已授权列表填入。
 *
 * 运行：bun run scripts/export-worker-skill.ts
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { buildWorkerAgentsSnippet, buildWorkerSkillTemplate } from '../packages/protocol/src/worker'

const DOC_PATH = resolve('../Nioma-doc/skills/codex-nioma-worker/SKILL.md')

const context = {
  address: 'http://127.0.0.1:17890/mcp',
  projects: [{ id: '<projectId>', name: '<项目名称>' }],
}

const skill = [
  buildWorkerSkillTemplate(context).trimEnd(),
  '',
  '---',
  '',
  '## 关于本文件',
  '',
  '本文件由 `bun run scripts/export-worker-skill.ts` 从协议层模板生成。',
  '设置页「外部接管 → 调度 Skill」复制的版本会把服务地址与已授权项目 id 填成真实值，',
  '两份内容除这两项外保持一致；需要改流程或约束时改模板，不要直接改这里。',
  '',
  '配套的 AGENTS.md 片段（没有技能目录的控制端可直接贴进项目规则）：',
  '',
  '```markdown',
  buildWorkerAgentsSnippet(context).trimEnd(),
  '```',
  '',
].join('\n')

mkdirSync(dirname(DOC_PATH), { recursive: true })
writeFileSync(DOC_PATH, skill, 'utf8')
console.log(`已生成 ${DOC_PATH}`)
