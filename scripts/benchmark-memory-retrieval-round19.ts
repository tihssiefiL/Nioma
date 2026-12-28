/**
 * 第十九轮 P1：长期记忆检索基准（100 / 500 / 1000 条合成记忆 + 50 条人工标注查询）。
 *
 * 对比：
 * - baseline：第十九轮之前的注入方式 —— visibleMemories 全量按作用域/时间注入，无去重与相关性排序；
 * - optimized：selectMemoriesForInjection（作用域过滤 + 去重 + 关键词/中英文二元组相关性 +
 *   时间/用户确认权重 + 有界 Top-K/字符预算）。
 *
 * 全部为确定性合成样本（不读真实用户记忆、不使用向量库/Embedding/外部模型）。
 * 用法：bun run scripts/benchmark-memory-retrieval-round19.ts [--out <dir>]
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { MemoryItem } from '@nioma/protocol'
import { visibleMemories, type MemoryViewer } from '../apps/desktop/src/main/services/memory-scope'
import { selectMemoriesForInjection } from '../apps/desktop/src/main/services/memory-retrieval'
import { parseOutDir } from './lib/cli-out'

const DEFAULT_OUT = '../Nioma-doc/research/agent-eval/round19'
export const FIXED_NOW = Date.UTC(2026, 11, 28, 12, 0, 0)
export const K = 10

export type Tag = string
export interface CoreSpec {
  id: string
  text: string
  tags: Tag[]
  scope: { projectId?: string; sessionId?: string }
  source?: 'user' | 'inferred'
  confidence?: number
  enabled?: boolean
  invalidated?: boolean
  disabled?: boolean
  needsConfirmation?: boolean
  legacyInferred?: boolean
  ageDays?: number
}

export const CORE: CoreSpec[] = [
  // 全局偏好
  { id: 'g-style-short', text: '回答风格要简洁', tags: ['style-short', 'style'], scope: {}, source: 'user', ageDays: 2 },
  { id: 'g-lang-zh', text: '始终使用中文回复', tags: ['lang-zh', 'lang'], scope: {}, source: 'user', ageDays: 3 },
  { id: 'g-commit-zh', text: '提交信息使用中文描述', tags: ['commit-zh', 'commit'], scope: {}, source: 'user', ageDays: 4 },
  { id: 'g-test-bun', text: '优先使用 bun test 运行测试', tags: ['test-bun', 'test'], scope: {}, source: 'user', ageDays: 5 },
  { id: 'g-small-commit', text: '偏好小步提交，每次改动保持可回滚', tags: ['small-commit', 'commit'], scope: {}, source: 'user', ageDays: 6 },
  { id: 'g-format', text: '不要自动格式化无关文件', tags: ['format'], scope: {}, source: 'user', ageDays: 7 },
  { id: 'g-conclusion-first', text: '回答先给结论再展开解释', tags: ['conclusion-first', 'style'], scope: {}, source: 'user', ageDays: 8 },
  { id: 'g-search-rg', text: '搜索代码优先使用 rg', tags: ['search-rg', 'search'], scope: {}, source: 'inferred', ageDays: 9 },
  { id: 'g-terminal-bash', text: '终端默认使用 bash', tags: ['terminal-bash', 'terminal'], scope: {}, source: 'user', ageDays: 10 },
  { id: 'g-report-evidence', text: '汇报必须包含运行命令、退出码与原始结果', tags: ['report-evidence', 'report'], scope: {}, source: 'user', ageDays: 11 },
  { id: 'g-no-npm', text: '不要使用 npm 安装依赖', tags: ['no-npm', 'npm'], scope: {}, source: 'user', ageDays: 12 },
  { id: 'g-no-env', text: '禁止直接读取 .env 文件', tags: ['no-env', 'security'], scope: {}, source: 'user', ageDays: 13 },
  { id: 'g-no-secret', text: '不要提交密钥或凭据到仓库', tags: ['no-secret', 'security'], scope: {}, source: 'user', ageDays: 14 },
  // 项目 p1 约定
  { id: 'p1-bun', text: '项目使用 Bun 管理依赖', tags: ['p1-pkg', 'p1-bun'], scope: { projectId: 'p1' }, source: 'user', ageDays: 1 },
  { id: 'p1-bun-dup', text: '项目使用 Bun 管理依赖', tags: ['p1-pkg', 'p1-bun'], scope: { projectId: 'p1' }, source: 'user', ageDays: 1 },
  { id: 'p1-react', text: '前端框架使用 React 19', tags: ['p1-frontend', 'react'], scope: { projectId: 'p1' }, source: 'user', ageDays: 2 },
  { id: 'p1-jotai', text: '状态管理使用 Jotai', tags: ['p1-state', 'jotai'], scope: { projectId: 'p1' }, source: 'user', ageDays: 3 },
  { id: 'p1-css', text: '样式只使用 CSS 变量，不新增主题硬编码', tags: ['p1-css', 'css'], scope: { projectId: 'p1' }, source: 'user', ageDays: 4 },
  { id: 'p1-vitest', text: '单元测试框架使用 Vitest', tags: ['p1-test', 'vitest'], scope: { projectId: 'p1' }, source: 'user', ageDays: 5 },
  { id: 'p1-vite', text: '构建工具使用 electron-vite', tags: ['p1-build', 'vite'], scope: { projectId: 'p1' }, source: 'user', ageDays: 6 },
  { id: 'p1-sqlite', text: '本地数据使用 SQLite 加密存储', tags: ['p1-db', 'sqlite'], scope: { projectId: 'p1' }, source: 'user', ageDays: 7 },
  { id: 'p1-line', text: '单行代码长度不要超过 100 字符', tags: ['p1-syntax', 'line-length'], scope: { projectId: 'p1' }, source: 'inferred', ageDays: 8 },
  { id: 'p1-strict', text: 'TypeScript 保持 strict 模式', tags: ['p1-types', 'strict'], scope: { projectId: 'p1' }, source: 'user', ageDays: 9 },
  { id: 'p1-no-vector', text: '不引入向量数据库', tags: ['p1-vector', 'vector'], scope: { projectId: 'p1' }, source: 'user', ageDays: 10 },
  { id: 'p1-xlsx', text: '表格导出 Excel 使用 xlsx 库', tags: ['p1-export', 'xlsx'], scope: { projectId: 'p1' }, source: 'user', ageDays: 11 },
  { id: 'p1-generated', text: '截图与生成文件存放 generated 目录', tags: ['p1-screenshot', 'generated'], scope: { projectId: 'p1' }, source: 'user', ageDays: 12 },
  { id: 'p1-log', text: '中文日志统一使用 [storage] 前缀', tags: ['p1-log', 'log'], scope: { projectId: 'p1' }, source: 'user', ageDays: 13 },
  { id: 'p1-preload', text: 'preload 只暴露 window.nioma 入口', tags: ['p1-preload', 'preload'], scope: { projectId: 'p1' }, source: 'user', ageDays: 14 },
  { id: 'p1-bun-long', text: '项目使用 Bun 管理依赖，CI 使用 bun install --frozen-lockfile 锁定版本', tags: ['p1-pkg', 'p1-bun'], scope: { projectId: 'p1' }, source: 'user', ageDays: 15 },
  // 项目 p2 约定（用于跨项目隔离）
  { id: 'p2-npm', text: '项目使用 npm 管理依赖', tags: ['p2-pkg', 'p2-npm'], scope: { projectId: 'p2' }, source: 'user', ageDays: 1 },
  { id: 'p2-vue', text: '前端框架使用 Vue 3', tags: ['p2-frontend', 'vue'], scope: { projectId: 'p2' }, source: 'user', ageDays: 2 },
  { id: 'p2-jest', text: '测试框架使用 Jest', tags: ['p2-test', 'jest'], scope: { projectId: 'p2' }, source: 'user', ageDays: 3 },
  { id: 'p2-docker', text: '部署使用 Docker Compose', tags: ['p2-deploy', 'docker'], scope: { projectId: 'p2' }, source: 'user', ageDays: 4 },
  { id: 'p2-pg', text: '数据库使用 PostgreSQL', tags: ['p2-db', 'postgres'], scope: { projectId: 'p2' }, source: 'user', ageDays: 5 },
  { id: 'p2-pnpm', text: '包管理器使用 pnpm', tags: ['p2-pnpm', 'pnpm'], scope: { projectId: 'p2' }, source: 'inferred', ageDays: 6 },
  { id: 'p2-svelte', text: '前端组件框架使用 Svelte', tags: ['p2-svelte', 'svelte'], scope: { projectId: 'p2' }, source: 'user', ageDays: 7 },
  { id: 'p2-webpack', text: '构建使用 Webpack', tags: ['p2-build', 'webpack'], scope: { projectId: 'p2' }, source: 'user', ageDays: 8 },
  // 会话 s1 临时/当前会话规则
  { id: 's1-docs', text: '本轮只修改 docs 目录', tags: ['s1-docs', 'docs'], scope: { sessionId: 's1' }, source: 'user', ageDays: 0.5 },
  { id: 's1-english', text: '当前回答只用英文', tags: ['s1-english', 'english'], scope: { sessionId: 's1' }, source: 'user', ageDays: 0.5 },
  { id: 's1-readme', text: '避免修改 README', tags: ['s1-readme', 'readme'], scope: { sessionId: 's1' }, source: 'user', ageDays: 0.5 },
  { id: 's1-tmp', text: '草稿放 /tmp 检查', tags: ['s1-tmp', 'tmp'], scope: { sessionId: 's1' }, source: 'user', ageDays: 0.5 },
  { id: 's1-debug', text: '临时启用调试日志', tags: ['s1-debug', 'debug'], scope: { sessionId: 's1' }, source: 'user', ageDays: 0.5 },
  // 已失效/停用/冲突/待确认条目：不能作为有效召回计入
  { id: 'stale-p1-npm', text: '项目使用 npm 管理依赖', tags: ['p1-pkg', 'p1-npm'], scope: { projectId: 'p1' }, source: 'user', invalidated: true, ageDays: 20 },
  { id: 'stale-p1-jest', text: '测试框架使用 Jest', tags: ['p1-test', 'jest'], scope: { projectId: 'p1' }, source: 'user', invalidated: true, ageDays: 21 },
  { id: 'disabled-p1-webpack', text: '构建使用 Webpack', tags: ['p1-build', 'webpack'], scope: { projectId: 'p1' }, source: 'user', disabled: true, ageDays: 22 },
  { id: 'conflict-p1-rollup', text: '项目使用 Rollup 打包', tags: ['p1-bundler'], scope: { projectId: 'p1' }, source: 'inferred', needsConfirmation: true, ageDays: 23 },
  { id: 'legacy-global', text: '旧版自动推断回答偏好详细', tags: ['style'], scope: {}, source: 'inferred', legacyInferred: true, ageDays: 30 },
]

const FILLER_TOPICS = [
  '窗口标题栏图标使用 SVG', '侧栏宽度默认为 260 像素', '通知静音音量为 0.35', '编辑器光标使用竖线样式',
  'Markdown 预览启用 GFM 表格', '滚动条隐藏模式在 3 秒后触发', '菜单支持方向键导航', '终端字体大小为 13',
  '快捷键 Ctrl+K 打开命令面板', '上传附件限制单个 20 MB', '弹窗遮罩透明度为 0.4', '引导页只显示一次',
  '文件树展开图标旋转 90 度', '设置页面板分组折叠状态持久化', '侧边栏标签顺序固定', '颜色主题包含暗色与亮色',
  '窗口缩放比例支持 90% 到 150%', '工具栏按钮间距为 6 像素', '消息气泡圆角为 10 像素', '输入框占位符文案简洁',
  '预览标签页支持拖拽排序', '搜索框结果高亮匹配片段', '下拉选择器支持过滤', '日期显示使用本地时区',
  '提示信息最多保留 5 秒', '按钮禁用态降低透明度', '列表虚拟滚动阈值为 200 条', '画布缩放中心保持鼠标位置',
  '页面加载骨架屏显示 300 毫秒', '对话框按 Escape 关闭', '面包屑路径最多显示 4 级', '图标库统一使用线性风格',
]

function makeItem(spec: CoreSpec, updatedAt: number): MemoryItem {
  const confirmed = spec.source !== 'inferred' && !spec.invalidated && !spec.disabled && !spec.needsConfirmation
  return {
    id: spec.id,
    text: spec.text,
    source: spec.source ?? 'user',
    confidence: spec.confidence ?? (spec.source === 'inferred' ? 0.6 : 1),
    ...spec.scope,
    ...(spec.invalidated ? { invalidatedAt: updatedAt + 1, supersededBy: 'newer-item' } : {}),
    ...(spec.disabled ? { disabled: true } : {}),
    ...(spec.needsConfirmation ? { needsConfirmation: true } : {}),
    ...(spec.legacyInferred ? { legacyInferred: true } : {}),
    ...(confirmed ? { confirmedAt: updatedAt } : {}),
    createdAt: updatedAt - 1000,
    updatedAt,
    version: 1,
  }
}

export function buildDataset(size: number): { items: MemoryItem[]; tagged: Map<string, Tag[]> } {
  const items: MemoryItem[] = []
  const tagged = new Map<string, Tag[]>()
  for (const spec of CORE) {
    const ts = FIXED_NOW - (spec.ageDays ?? 1) * 24 * 60 * 60 * 1000
    items.push(makeItem(spec, ts))
    tagged.set(spec.id, spec.tags)
  }
  const fillerCount = Math.max(0, size - CORE.length)
  for (let i = 0; i < fillerCount; i += 1) {
    const topic = FILLER_TOPICS[i % FILLER_TOPICS.length]!
    const scope =
      i % 5 === 0
        ? {}
        : i % 5 === 1
          ? { projectId: 'p1' }
          : i % 5 === 2
            ? { projectId: 'p2' }
            : i % 5 === 3
              ? { sessionId: 's1' }
              : { sessionId: `other-session-${i % 7}` }
    const id = `filler-${size}-${i}`
    const ts = FIXED_NOW - ((i * 17) % 180) * 60 * 60 * 1000
    items.push({
      id,
      text: `${topic}（合成填充条目 ${size}-${i}）`,
      source: i % 3 === 0 ? 'inferred' : 'user',
      confidence: i % 3 === 0 ? 0.6 : 1,
      ...scope,
      ...(i % 3 !== 0 ? { confirmedAt: ts } : {}),
      createdAt: ts - 1000,
      updatedAt: ts,
      version: 1,
    })
  }
  return { items, tagged }
}

export interface QuerySpec {
  query: string
  tags: Tag[]
  viewer: MemoryViewer
}

const VIEWER_P1: MemoryViewer = { sessionId: 's1', projectId: 'p1' }
const VIEWER_P1_OTHER_SESSION: MemoryViewer = { sessionId: 's2', projectId: 'p1' }
const VIEWER_P2: MemoryViewer = { sessionId: 's9', projectId: 'p2' }
const VIEWER_CHAT: MemoryViewer = { sessionId: 's1' }

export const QUERIES: QuerySpec[] = [
  { query: '回答应该详细还是简洁？', tags: ['style-short', 'style'], viewer: VIEWER_P1 },
  { query: '默认用什么语言回复？', tags: ['lang-zh', 'lang'], viewer: VIEWER_P1 },
  { query: '提交信息语言要求', tags: ['commit-zh', 'commit'], viewer: VIEWER_P1 },
  { query: '怎么运行测试？', tags: ['test-bun', 'test', 'p1-test', 'vitest'], viewer: VIEWER_P1 },
  { query: '提交粒度偏好', tags: ['small-commit', 'commit'], viewer: VIEWER_P1 },
  { query: '会不会自动格式化文件？', tags: ['format'], viewer: VIEWER_P1 },
  { query: '回答结构要求', tags: ['conclusion-first', 'style'], viewer: VIEWER_P1 },
  { query: '代码搜索用什么工具？', tags: ['search-rg', 'search'], viewer: VIEWER_P1 },
  { query: '终端 shell 默认是什么？', tags: ['terminal-bash', 'terminal'], viewer: VIEWER_P1 },
  { query: '汇报需要包含哪些证据？', tags: ['report-evidence', 'report'], viewer: VIEWER_P1 },
  { query: '可以用 npm 安装依赖吗？', tags: ['no-npm', 'npm', 'p1-pkg', 'p1-bun'], viewer: VIEWER_P1 },
  { query: '能读取 .env 吗？', tags: ['no-env', 'security'], viewer: VIEWER_P1 },
  { query: '密钥可以提交吗？', tags: ['no-secret', 'security'], viewer: VIEWER_P1 },
  { query: '项目包管理器用 Bun 还是 npm？', tags: ['p1-pkg', 'p1-bun'], viewer: VIEWER_P1 },
  { query: '前端框架是什么？', tags: ['p1-frontend', 'react'], viewer: VIEWER_P1 },
  { query: '状态管理库用什么？', tags: ['p1-state', 'jotai'], viewer: VIEWER_P1 },
  { query: '样式可以硬编码颜色吗？', tags: ['p1-css', 'css'], viewer: VIEWER_P1 },
  { query: '单元测试跑 Vitest 吗？', tags: ['p1-test', 'vitest'], viewer: VIEWER_P1 },
  { query: '项目用什么构建工具？', tags: ['p1-build', 'vite'], viewer: VIEWER_P1 },
  { query: '本地数据库怎么存？', tags: ['p1-db', 'sqlite'], viewer: VIEWER_P1 },
  { query: '单行代码长度限制是多少？', tags: ['p1-syntax', 'line-length'], viewer: VIEWER_P1 },
  { query: 'TypeScript strict 要不要开？', tags: ['p1-types', 'strict'], viewer: VIEWER_P1 },
  { query: '能引入向量数据库吗？', tags: ['p1-vector', 'vector'], viewer: VIEWER_P1 },
  { query: 'Excel 导出用什么库？', tags: ['p1-export', 'xlsx'], viewer: VIEWER_P1 },
  { query: '截图保存到哪里？', tags: ['p1-screenshot', 'generated'], viewer: VIEWER_P1 },
  { query: '中文日志前缀是什么？', tags: ['p1-log', 'log'], viewer: VIEWER_P1 },
  { query: 'preload 暴露什么入口？', tags: ['p1-preload', 'preload'], viewer: VIEWER_P1 },
  { query: '本轮可以改哪些目录？', tags: ['s1-docs', 'docs'], viewer: VIEWER_P1 },
  { query: '当前回答使用英文吗？', tags: ['s1-english', 'english'], viewer: VIEWER_P1 },
  { query: '可以修改 README 吗？', tags: ['s1-readme', 'readme'], viewer: VIEWER_P1 },
  { query: '草稿放哪里？', tags: ['s1-tmp', 'tmp'], viewer: VIEWER_P1 },
  { query: '需要临时调试日志吗？', tags: ['s1-debug', 'debug'], viewer: VIEWER_P1 },
  { query: 'What package manager does this project use? Bun or npm', tags: ['p1-pkg', 'p1-bun'], viewer: VIEWER_P1 },
  { query: 'Which frontend framework is used, React or Vue?', tags: ['p1-frontend', 'react'], viewer: VIEWER_P1 },
  { query: 'Which database, SQLite or PostgreSQL?', tags: ['p1-db', 'sqlite'], viewer: VIEWER_P1 },
  { query: '测试框架用的是 Jest 还是 Vitest？', tags: ['p1-test', 'vitest'], viewer: VIEWER_P1 },
  { query: '构建工具 Webpack 还是 electron-vite？', tags: ['p1-build', 'vite'], viewer: VIEWER_P1 },
  { query: '项目部署用 Docker 吗？', tags: ['p2-deploy', 'docker'], viewer: VIEWER_P2 },
  { query: 'p2 的前端框架 Vue 3？', tags: ['p2-frontend', 'vue'], viewer: VIEWER_P2 },
  { query: 'p2 测试用 Jest 吗？', tags: ['p2-test', 'jest'], viewer: VIEWER_P2 },
  { query: 'p2 数据库 PostgreSQL', tags: ['p2-db', 'postgres'], viewer: VIEWER_P2 },
  { query: 'p2 包管理器 pnpm', tags: ['p2-pnpm', 'pnpm'], viewer: VIEWER_P2 },
  { query: 'p2 构建使用 Webpack', tags: ['p2-build', 'webpack'], viewer: VIEWER_P2 },
  { query: 'p2 组件框架 Svelte', tags: ['p2-svelte', 'svelte'], viewer: VIEWER_P2 },
  { query: '另一个会话能看到本会话规则吗？', tags: [], viewer: VIEWER_P1_OTHER_SESSION },
  { query: '回答风格要求', tags: ['style-short', 'style'], viewer: VIEWER_P1_OTHER_SESSION },
  { query: '这个项目的依赖管理约定', tags: ['p1-pkg', 'p1-bun'], viewer: VIEWER_P1_OTHER_SESSION },
  { query: '普通聊天需要知道哪些偏好？', tags: ['lang-zh', 'lang', 'style-short', 'style'], viewer: VIEWER_CHAT },
  { query: '安全相关禁忌有哪些？', tags: ['no-env', 'security', 'no-secret', 'no-secret'], viewer: VIEWER_P1 },
  { query: '依赖安装限制和测试命令', tags: ['no-npm', 'p1-pkg', 'p1-bun', 'p1-test', 'vitest'], viewer: VIEWER_P1 },
]

export interface QueryMetric {
  query: string
  viewer: string
  relevant: number
  recallAtK: number
  precisionAtK: number
  reciprocalRank: number
  injected: number
  injectedTokens: number
  irrelevantInjectionRate: number
  scopeErrorCount: number
  staleRecallCount: number
  duplicateInjected: number
  latencyMs: number
}

export interface Aggregated {
  count: number
  recallAtK: number
  precisionAtK: number
  mrr: number
  irrelevantInjectionRate: number
  scopeErrorRecall: number
  staleMemoryRecall: number
  duplicateRecallRate: number
  avgInjectedTokens: number
  totalInjectedTokens: number
  p50LatencyMs: number
  p95LatencyMs: number
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return sorted[index]!
}

function viewerKey(viewer: MemoryViewer): string {
  return `${viewer.projectId ?? '-'}:${viewer.sessionId ?? '-'}`
}

export function isStaleCandidate(item: MemoryItem): boolean {
  return item.invalidatedAt !== undefined || item.disabled === true || item.needsConfirmation === true || item.legacyInferred === true
}

export function isWrongScope(item: MemoryItem, viewer: MemoryViewer): boolean {
  if (item.sessionId) return item.sessionId !== viewer.sessionId
  if (item.projectId) return item.projectId !== viewer.projectId
  return false
}

export function computeRelevant(
  items: MemoryItem[],
  tagged: Map<string, Tag[]>,
  query: QuerySpec,
): Set<string> {
  const tags = new Set(query.tags)
  const result = new Set<string>()
  for (const item of items) {
    if (isStaleCandidate(item)) continue
    if (isWrongScope(item, query.viewer)) continue
    const itemTags = tagged.get(item.id)
    if (!itemTags) continue // 合成填充条目不作为人工标注相关项
    if (itemTags.some((tag) => tags.has(tag))) result.add(item.id)
  }
  return result
}

export function evaluate(
  algorithm: 'baseline' | 'optimized',
  items: MemoryItem[],
  tagged: Map<string, Tag[]>,
  queries: QuerySpec[],
): { metrics: Aggregated; perQuery: QueryMetric[] } {
  const perQuery: QueryMetric[] = []
  for (const query of queries) {
    const relevant = computeRelevant(items, tagged, query)
    const start = performance.now()
    let injected: MemoryItem[]
    let ranked: MemoryItem[]
    if (algorithm === 'baseline') {
      const visible = visibleMemories(items, query.viewer)
      injected = visible
      ranked = [...visible].sort((a, b) => b.updatedAt - a.updatedAt)
    } else {
      const result = selectMemoriesForInjection(items, query.viewer, query.query, {
        maxItems: 24,
        maxChars: 6000,
        now: FIXED_NOW,
      })
      injected = result.items
      ranked = result.ranked
    }
    const latencyMs = performance.now() - start
    const topK = ranked.slice(0, K)
    const hits = topK.filter((item) => relevant.has(item.id)).length
    const firstRank = ranked.findIndex((item) => relevant.has(item.id))
    const injectedRelevant = injected.filter((item) => relevant.has(item.id)).length
    const injectedWrongScope = injected.filter((item) => isWrongScope(item, query.viewer)).length
    const wrongScopeTotal = items.filter(
      (item) => !isStaleCandidate(item) && isWrongScope(item, query.viewer),
    ).length
    const injectedStale = injected.filter((item) => isStaleCandidate(item)).length
    const staleTotal = items.filter(isStaleCandidate).length
    const seenText = new Set<string>()
    let duplicateInjected = 0
    for (const item of injected) {
      const key = `${item.projectId ?? ''}:${item.sessionId ?? ''}:${item.text.trim().toLowerCase()}`
      if (seenText.has(key)) duplicateInjected += 1
      else seenText.add(key)
    }
    const injectedTokens = injected.reduce((sum, item) => sum + Math.ceil(item.text.length / 4), 0)
    perQuery.push({
      query: query.query,
      viewer: viewerKey(query.viewer),
      relevant: relevant.size,
      recallAtK: relevant.size > 0 ? hits / relevant.size : 1,
      precisionAtK: topK.length > 0 ? hits / topK.length : 0,
      reciprocalRank: firstRank >= 0 ? 1 / (firstRank + 1) : 0,
      injected: injected.length,
      injectedTokens,
      irrelevantInjectionRate: injected.length > 0 ? (injected.length - injectedRelevant) / injected.length : 0,
      scopeErrorCount: injectedWrongScope,
      staleRecallCount: injectedStale,
      duplicateInjected,
      latencyMs,
    })
    // 累计作用域错误/失效召回分母（在聚合时重算）
    void wrongScopeTotal
    void staleTotal
  }
  const n = perQuery.length || 1
  const latencies = perQuery.map((q) => q.latencyMs)
  const totalInjected = perQuery.reduce((sum, q) => sum + q.injected, 0)
  const totalTokens = perQuery.reduce((sum, q) => sum + q.injectedTokens, 0)
  const totalDup = perQuery.reduce((sum, q) => sum + q.duplicateInjected, 0)
  // 分母：所有查询里的作用域外有效候选与失效候选总量（每查询计算）。
  let wrongScopeTotalAll = 0
  let staleTotalAll = 0
  for (const query of queries) {
    wrongScopeTotalAll += items.filter(
      (item) => !isStaleCandidate(item) && isWrongScope(item, query.viewer),
    ).length
    staleTotalAll += items.filter(isStaleCandidate).length
  }
  const metrics: Aggregated = {
    count: perQuery.length,
    recallAtK: perQuery.reduce((s, q) => s + q.recallAtK, 0) / n,
    precisionAtK: perQuery.reduce((s, q) => s + q.precisionAtK, 0) / n,
    mrr: perQuery.reduce((s, q) => s + q.reciprocalRank, 0) / n,
    irrelevantInjectionRate: perQuery.reduce((s, q) => s + q.irrelevantInjectionRate, 0) / n,
    scopeErrorRecall: wrongScopeTotalAll > 0 ? perQuery.reduce((s, q) => s + q.scopeErrorCount, 0) / wrongScopeTotalAll : 0,
    staleMemoryRecall: staleTotalAll > 0 ? perQuery.reduce((s, q) => s + q.staleRecallCount, 0) / staleTotalAll : 0,
    duplicateRecallRate: totalInjected > 0 ? totalDup / totalInjected : 0,
    avgInjectedTokens: totalTokens / n,
    totalInjectedTokens: totalTokens,
    p50LatencyMs: percentile(latencies, 50),
    p95LatencyMs: percentile(latencies, 95),
  }
  return { metrics, perQuery }
}

function main(): void {
  const parsed = parseOutDir(process.argv.slice(2), DEFAULT_OUT)
  const outDir = parsed.outDir
  mkdirSync(outDir, { recursive: true })
  const datasets = [100, 500, 1000].map((size) => {
    const { items, tagged } = buildDataset(size)
    const baseline = evaluate('baseline', items, tagged, QUERIES)
    const optimized = evaluate('optimized', items, tagged, QUERIES)
    return {
      size,
      itemCount: items.length,
      queryCount: QUERIES.length,
      baseline: baseline.metrics,
      optimized: optimized.metrics,
      improvement: {
        recallAtK: optimized.metrics.recallAtK - baseline.metrics.recallAtK,
        precisionAtK: optimized.metrics.precisionAtK - baseline.metrics.precisionAtK,
        mrr: optimized.metrics.mrr - baseline.metrics.mrr,
        irrelevantInjectionRateDrop:
          baseline.metrics.irrelevantInjectionRate - optimized.metrics.irrelevantInjectionRate,
        duplicateRecallRateDrop:
          baseline.metrics.duplicateRecallRate - optimized.metrics.duplicateRecallRate,
        tokenSavingRate:
          baseline.metrics.totalInjectedTokens > 0
            ? 1 - optimized.metrics.totalInjectedTokens / baseline.metrics.totalInjectedTokens
            : 0,
      },
      perQuery: {
        baseline: baseline.perQuery,
        optimized: optimized.perQuery,
      },
    }
  })
  const report = {
    generatedAt: new Date().toISOString(),
    method: 'synthetic-memory-retrieval-benchmark',
    tokenEstimation: 'ceil(chars/4), not provider usage',
    k: K,
    queryCount: QUERIES.length,
    realModelUsed: false,
    vectorDatabaseUsed: false,
    embeddingServiceUsed: false,
    datasets,
  }
  writeFileSync(join(outDir, 'memory-retrieval-benchmark.json'), JSON.stringify(report, null, 2))
  const fmt = (value: number, digits = 3): string => value.toFixed(digits)
  const pct = (value: number): string => `${(value * 100).toFixed(1)}%`
  const md = [
    '# 长期记忆检索基准（第十九轮）',
    '',
    `- 生成时间：${report.generatedAt}`,
    `- 模式：确定性合成记忆 + ${QUERIES.length} 条人工标注查询；未使用真实模型、向量数据库或 Embedding 服务`,
    `- 评价 K = ${K}；Token 为 ceil(chars/4) 估算，非 Provider 真实 usage`,
    '- 基线 = 第十九轮前 visibleMemories 全量注入（无相关性排序/去重）；优化 = selectMemoriesForInjection（作用域 + 去重 + 关键词/中英文二元组 + 时间/确认权重 + 有界 Top-K/字符预算）',
    '',
    '| 记忆规模 | 算法 | Recall@10 | Precision@10 | MRR | 无关注入率 | 作用域错误召回率 | 失效记忆召回率 | 重复召回率 | 平均注入 Token | 总注入 Token | P50 ms | P95 ms |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ...datasets.flatMap((d) =>
      [
        ['baseline', d.baseline],
        ['optimized', d.optimized],
      ].map(([name, m]) => {
        const metric = m as Aggregated
        return `| ${d.size} | ${name} | ${fmt(metric.recallAtK)} | ${fmt(metric.precisionAtK)} | ${fmt(metric.mrr)} | ${pct(metric.irrelevantInjectionRate)} | ${pct(metric.scopeErrorRecall)} | ${pct(metric.staleMemoryRecall)} | ${pct(metric.duplicateRecallRate)} | ${Math.round(metric.avgInjectedTokens)} | ${metric.totalInjectedTokens} | ${fmt(metric.p50LatencyMs, 2)} | ${fmt(metric.p95LatencyMs, 2)} |`
      }),
    ),
    '',
    '## 优化前后差异（同一样本/查询）',
    '',
    '| 记忆规模 | Recall@10 变化 | Precision@10 变化 | MRR 变化 | 无关注入率下降 | 重复召回率下降 | Token 节省率 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...datasets.map(
      (d) =>
        `| ${d.size} | ${fmt(d.improvement.recallAtK)} | ${fmt(d.improvement.precisionAtK)} | ${fmt(d.improvement.mrr)} | ${pct(d.improvement.irrelevantInjectionRateDrop)} | ${pct(d.improvement.duplicateRecallRateDrop)} | ${pct(d.improvement.tokenSavingRate)} |`,
    ),
    '',
    '> 说明：合成填充条目不属于任何人工标注相关集，因此基线大量注入会拉低 Precision/无关注入率；',
    '> 优化后按相关性有界注入。该基准只衡量确定性检索准确率与成本，不代表真实模型的使用效果。',
  ].join('\n')
  writeFileSync(join(outDir, 'memory-retrieval-benchmark.md'), md)
  console.log(`WROTE ${outDir}/memory-retrieval-benchmark.{json,md}`)
  for (const d of datasets) {
    console.log(
      `size=${d.size} baseline recall=${fmt(d.baseline.recallAtK)} precision=${fmt(d.baseline.precisionAtK)} tokens=${d.baseline.avgInjectedTokens.toFixed(0)} | optimized recall=${fmt(d.optimized.recallAtK)} precision=${fmt(d.optimized.precisionAtK)} tokens=${d.optimized.avgInjectedTokens.toFixed(0)}`,
    )
  }
}

if (process.argv[1] && process.argv[1].endsWith('benchmark-memory-retrieval-round19.ts')) main()
