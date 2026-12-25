/**
 * 搜索索引性能基准的合成数据与查询集（不读取任何真实用户数据）。
 *
 * 目录结构与 Nioma 配置目录一致：
 *   <dataDir>/projects.json
 *   <dataDir>/sessions/<sessionId>/events.jsonl
 *   <dataDir>/sessions/<sessionId>/thinking/<turnId>.md
 *   <dataDir>/usage-ledger.jsonl
 *   <dataDir>/usage-ledger.meta.json
 *
 * 事件格式对齐 session-log.ts 的 SessionLog：
 *   session/header → turn/start → turn/end →（turn/revert、turn/recovered-change）
 *   →（turn/branch 回退后继续）→ ...
 *
 * 数据覆盖：短/普通/长对话、中文与英文、代码片段、POSIX/Windows 路径、
 * 大量工具输出（含 4000 字符截断之外的探针）、多分支（turn/branch）、
 * 回退（turn/revert）与恢复（turn/recovered-change）记录、按规模缩放的
 * 用量账本（多来源/渠道/模型/估算条目）。
 */
import { mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface BenchmarkQuery {
  id: string
  query: string
  category: string
  note: string
}

/** 固定 34 条查询集：覆盖中文短词/长词、大小写、路径、标点、代码、分支/截断/思维链探针。 */
export const BENCHMARK_QUERIES: readonly BenchmarkQuery[] = [
  { id: 'q01', query: '锁', category: '中文单字', note: 'trigram 不足 3 字符，必须回退扫描' },
  { id: 'q02', query: '加密', category: '中文双字', note: 'trigram 不足 3 字符，必须回退扫描' },
  { id: 'q03', query: '密钥', category: '中文双字', note: 'trigram 不足 3 字符，必须回退扫描' },
  { id: 'q04', query: '数据库', category: '中文三字', note: 'trigram 最短可用长度' },
  { id: 'q05', query: '本地数据加密方案', category: '中文长词', note: '长中文短语' },
  { id: 'q06', query: 'SQLCipher', category: '大小写', note: '原始混合大小写' },
  { id: 'q07', query: 'sqlcipher', category: '大小写', note: '全小写查询' },
  { id: 'q08', query: 'SQLCIPHER', category: '大小写', note: '全大写查询' },
  { id: 'q09', query: 'sessionSearch', category: '大小写', note: 'camelCase 代码标识符' },
  { id: 'q10', query: 'sessionsearch', category: '大小写', note: 'camelCase 的小写查询' },
  { id: 'q11', query: '/Users/nioma/projects/alpha/src/index.ts', category: '路径', note: 'POSIX 绝对路径' },
  { id: 'q12', query: 'C:\\Users\\nioma\\AppData\\Roaming', category: '路径', note: 'Windows 反斜杠路径' },
  { id: 'q13', query: 'turn/end', category: '标点', note: '斜杠标点' },
  { id: 'q14', query: 'Error: ENOENT', category: '标点', note: '冒号 + 空格' },
  { id: 'q15', query: 'a+b*c', category: '标点', note: '正则特殊字符 + / *' },
  { id: 'q16', query: 'export function searchSessions', category: '代码片段', note: 'TS 函数声明' },
  { id: 'q17', query: 'if (!needle) return', category: '代码片段', note: '带括号/感叹号的代码' },
  { id: 'q18', query: 'TOKEN', category: '大小写', note: '全大写短词' },
  { id: 'q19', query: '429', category: '数字', note: '三字符数字' },
  { id: 'q20', query: 'AI', category: '两字母', note: 'trigram 不足 3 字符，必须回退扫描' },
  { id: 'q21', query: 'api', category: '三字母', note: 'trigram 最短英文' },
  { id: 'q22', query: '数据库迁移', category: '中文四字', note: '中文短语' },
  { id: 'q23', query: 'foo_bar_baz', category: '标点', note: '下划线标识符' },
  { id: 'q24', query: '第 3 轮', category: '标点', note: '中文 + 数字 + 空格' },
  { id: 'q25', query: '🚀部署', category: 'emoji', note: 'emoji + 中文，共 3 个码点' },
  { id: 'q26', query: 'PROBE_HIDDEN_BRANCH_7Q4X', category: '分支语义', note: '只在被回退的隐藏分支，期望 0 命中' },
  { id: 'q27', query: 'PROBE_BEYOND_4000_9K2M', category: '截断语义', note: '只在工具输出 4000 字符之后，期望 0 命中' },
  { id: 'q28', query: 'PROBE_THINKING_SIDECAR_5V8N', category: '思维链', note: '只在 thinking 侧车文件，期望 0 命中' },
  { id: 'q29', query: 'PROBE_ABSENT_3Z1W', category: '空结果', note: '任何地方都不存在' },
  { id: 'q30', query: '  数据库  ', category: '空白裁剪', note: '前后空白应被 trim' },
  { id: 'q31', query: 'MixedCasePROBE_8H2J', category: '大小写', note: '混合大小写唯一探针' },
  { id: 'q32', query: '"hello" (world)', category: '标点', note: '双引号 + 括号，验证 FTS 短语转义' },
  { id: 'q33', query: 'select * from sessions', category: '代码片段', note: 'SQL 片段' },
  { id: 'q34', query: '钥匙串', category: '中文三字', note: '中文三字词' },
] as const

/** 需要注入到合成数据中的普通探针（对应查询 id）。 */
export const PROBE_BY_QUERY: Record<string, string> = {
  q04: '数据库',
  q05: '本地数据加密方案',
  q06: 'SQLCipher',
  q09: 'sessionSearch',
  q11: '/Users/nioma/projects/alpha/src/index.ts',
  q12: 'C:\\Users\\nioma\\AppData\\Roaming',
  q13: 'turn/end',
  q14: 'Error: ENOENT',
  q15: 'a+b*c',
  q16: 'export function searchSessions',
  q17: 'if (!needle) return',
  q18: 'TOKEN',
  q19: '429',
  q20: 'AI',
  q21: 'api',
  q22: '数据库迁移',
  q23: 'foo_bar_baz',
  q24: '第 3 轮',
  q25: '🚀部署',
  q31: 'MixedCasePROBE_8H2J',
  q32: 'say "hello" (world)',
  q33: 'select * from sessions',
  q34: '钥匙串',
}

export const SPECIAL_TOKENS = {
  hidden: 'PROBE_HIDDEN_BRANCH_7Q4X',
  beyond: 'PROBE_BEYOND_4000_9K2M',
  thinking: 'PROBE_THINKING_SIDECAR_5V8N',
  absent: 'PROBE_ABSENT_3Z1W',
} as const

/** 仅存在于隐藏分支 / 工具输出 4000 字符之后 / thinking 侧车 / 不存在 的查询 id。 */
export const SEMANTIC_PROBE_QUERY_IDS = ['q26', 'q27', 'q28', 'q29'] as const

/** 用量查询的固定“当前时间”，保证基线与索引的 generatedAt 可深等比较。 */
export const USAGE_NOW = Date.UTC(2025, 11, 20, 12, 0, 0)

export const BENCHMARK_PROJECTS = [
  { id: 'proj-alpha', name: 'Alpha', root: '/Users/nioma/projects/alpha' },
  { id: 'proj-beta', name: 'Beta 文档', root: '/Users/nioma/projects/beta' },
  { id: 'proj-gamma', name: 'Gamma', root: '/Users/nioma/projects/gamma' },
  { id: 'proj-delta', name: 'Delta 工具', root: '/Users/nioma/projects/delta' },
  { id: 'proj-epsilon', name: 'Epsilon', root: '/Users/nioma/projects/epsilon' },
] as const

export const BENCHMARK_CHANNELS = [
  { id: 'ch-synthetic', label: '合成渠道' },
  { id: 'ch-secondary', label: '备用渠道' },
] as const

export interface BenchmarkDatasetStats {
  scale: number
  sessions: number
  totalTurns: number
  visibleTurns: number
  branchSessions: number
  hiddenTurns: number
  revertEvents: number
  recoveredChangeEvents: number
  shortSessions: number
  normalSessions: number
  heavySessions: number
  thinkingFiles: number
  eventsBytes: number
  thinkingBytes: number
  ledgerBytes: number
  projectsBytes: number
  totalBytes: number
  ledgerEntries: number
  eventLines: number
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return function next(): number {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function pick<T>(rng: () => number, arr: readonly T[]): T {
  const item = arr[Math.floor(rng() * arr.length)]
  if (item === undefined) throw new Error('pick from empty array')
  return item
}

const ZH = [
  '加密', '数据库', '密钥', '本地数据加密方案', '会话检索', '用量统计', '索引重建',
  '凭据保护', '钥匙串', '锁屏', '回退扫描', '工具输出', '分支历史', '数据库迁移',
  '压缩备份', '恢复流程', '权限校验', '工作区', '全文检索', '同步状态', '损坏修复',
  '临时文件', '敏感标记', '安全存储', '事务提交', '分支标识', '版本匹配', '查询性能',
  '增量更新', '崩溃恢复', '磁盘占用', '峰值内存', '原生依赖', '打包产物', '索引',
  '分词', '检索', '缓存', '队列', '调度', '超时', '重试', '日志', '审计', '脱敏',
  '导出', '导入', '归档', '标签', '收藏', '侧栏', '窗口', '主题', '通知', '配置',
  '环境', '变量', '模型', '渠道', '插件', '技能', '工具', '审批', '授权', '路径',
  '快照', '附件', '上传', '下载', '解析', '序列化', '编码', '校验和', '事务', '锁',
  '并发', '隔离', '进程', '线程', '主进程', '渲染层', '协议', '错误码', '提示词',
  '上下文', '压缩', '推理', '思维链', '引用', '批注', '交付物', '验收', '测试', '构建',
  '部署', '发布', '签名', '安装', '升级', '迁移', '回滚', '备份', '恢复', '设备',
  '账户', '口令', '盐值', '迭代', '随机数', '密钥派生', '加密算法', '认证标签', '页面',
  '瓦片', '检查点', '索引页', '语句', '事务日志', '页大小', '写放大', '读放大',
]

const EN = [
  'SQLCipher', 'sessionSearch', 'SessionLog', 'FTS5', 'trigram', 'TOKEN', 'api', 'AI',
  'Error', 'ENOENT', 'TypeError', 'usage-ledger', 'events.jsonl', 'projects.json',
  'workspace', 'index.db', 'WAL', 'checkpoint', 'rowid', 'snippet', 'SQLITE',
  'better-sqlite3', 'node:sqlite', 'Electron', 'safeStorage', 'PBKDF2', 'session',
  'project', 'message', 'turn', 'branch', 'revert', 'index', 'search', 'query',
  'result', 'cache', 'queue', 'worker', 'thread', 'process', 'renderer', 'preload',
  'ipc', 'protocol', 'timeout', 'retry', 'log', 'audit', 'export', 'import', 'archive',
  'tag', 'favorite', 'sidebar', 'window', 'theme', 'notify', 'config', 'environment',
  'variable', 'model', 'channel', 'plugin', 'skill', 'tool', 'approval', 'grant',
  'path', 'snapshot', 'attachment', 'upload', 'download', 'parse', 'serialize',
  'encode', 'checksum', 'transaction', 'lock', 'concurrency', 'isolation', 'prompt',
  'context', 'reasoning', 'quote', 'deliverable', 'verify', 'test', 'build', 'deploy',
  'release', 'sign', 'notarize', 'install', 'upgrade', 'migrate', 'rollback', 'backup',
  'restore', 'device', 'account', 'passphrase', 'salt', 'iterate', 'random', 'derive',
  'cipher', 'page', 'tile', 'statement', 'journal', 'pageSize', 'writeAmp', 'readAmp',
]

const PROJECT_NAMES = ['alpha', 'beta', 'gamma', 'delta', 'epsilon', 'zeta', 'eta', 'theta']
const MODULE_NAMES = [
  'index', 'service', 'utils', 'parser', 'store', 'cache', 'queue', 'router', 'client',
  'server', 'worker', 'schema', 'migration', 'crypto', 'logger', 'config', 'adapter',
  'search', 'snippet', 'session', 'ledger', 'secret', 'backup', 'recovery',
]

const PUNCT = [
  'status=ok;', 'exit code 3', 'retry=2', '（已跳过）', 'latency=12ms', 'http 503',
  'step/next', 'state=idle;', 'count=17', 'elapsed=840ms', '（已重试）', 'code=0',
]

const CODE = [
  'function handleRequest(ctx) {',
  'const result = await runTask()',
  'if (retry > 3) return null',
  "db.exec('BEGIN')",
  'console.log("done")',
  'for (const row of rows) {',
  'const value = map.get(key) ?? null',
  'await writer.flush()',
  'export default class Service {',
  'try { await load() } catch (error) {',
  'return { ok: true, items }',
  'const span = performance.now() - start',
]

const TOOL_NAMES = ['bash', 'read_file', 'write_file', 'grep', 'glob', 'web_fetch']
const MODEL_IDS = ['claude-sonnet-4-5', 'gpt-5.2', 'deepseek-v4.1', 'gemini-3-pro']
const PROVIDERS = ['synthetic', 'anthropic', 'openai', 'deepseek', 'google']
const USAGE_SOURCES = ['user', 'user', 'user', 'user', 'user', 'user', 'schedule', 'worker', 'child', 'git'] as const
const TURN_STATUSES = ['done', 'done', 'done', 'done', 'done', 'done', 'done', 'done', 'stopped', 'failed', 'interrupted'] as const

function randId(rng: () => number): string {
  return Math.floor(rng() * 0xfffffff)
    .toString(36)
    .padStart(5, '0')
    .slice(-5)
}

function randPath(rng: () => number): string {
  if (rng() < 0.2) {
    return `C:\\Users\\nioma\\AppData\\Local\\Nioma\\tmp-${randId(rng)}\\config.json`
  }
  return `/Users/nioma/projects/${pick(rng, PROJECT_NAMES)}/src/${pick(rng, MODULE_NAMES)}-${randId(rng)}.ts`
}

function makeSentence(rng: () => number): string {
  const r = rng()
  if (r < 0.22) return `我们检查了${pick(rng, ZH)}在 ${randPath(rng)} 中的表现（任务 ${randId(rng)}）。`
  if (r < 0.42) return `The ${pick(rng, EN)} check at ${randPath(rng)} returned ${pick(rng, PUNCT)} while testing ${randId(rng)}.`
  if (r < 0.57) return `代码片段：${pick(rng, CODE)} // ${randId(rng)}`
  if (r < 0.7) return `日志显示 ${pick(rng, PUNCT)}：${pick(rng, ZH)}失败，请检查 ${randPath(rng)}（${randId(rng)}）。`
  if (r < 0.82) return `Note: ${pick(rng, EN)} / ${pick(rng, ZH)} — ${randId(rng)} (${pick(rng, PUNCT)}).`
  if (r < 0.92) return `步骤 ${randId(rng)} 已记录 ${pick(rng, EN)} 与 ${pick(rng, ZH)} 的状态。`
  return `Temporary artifact ${randPath(rng)} (${randId(rng)})`
}

function makeText(rng: () => number, targetLen: number): string {
  const parts: string[] = []
  let len = 0
  while (len < targetLen) {
    const s = makeSentence(rng)
    parts.push(s)
    len += s.length + 1
  }
  return parts.join(' ')
}

function pad2(n: number): string {
  return String(n % 60).padStart(2, '0')
}

function makeToolOutput(rng: () => number, targetLen: number): string {
  const lines: string[] = []
  let len = 0
  let n = 0
  while (len < targetLen) {
    const r = rng()
    let line: string
    if (r < 0.18) line = `2026-12-01T10:${pad2(n)}:00Z INFO ${randPath(rng)}`
    else if (r < 0.34) line = `  at ${pick(rng, CODE)} // ${randId(rng)}`
    else if (r < 0.48) line = `stdout: ${randId(rng)} ${pick(rng, PUNCT)} ${pick(rng, ZH)}`
    else if (r < 0.62) line = `$ bun run build-${randId(rng)} # ${pick(rng, EN)} ${n}`
    else if (r < 0.76) line = `${pick(rng, EN)} ${randPath(rng)} -> ${pick(rng, PUNCT)} (${n})`
    else if (r < 0.9) line = `${pick(rng, ZH)}：${randId(rng)}，${pick(rng, PUNCT)}`
    else line = `warn: ${pick(rng, PUNCT)} at ${randPath(rng)}`
    lines.push(line)
    len += line.length + 1
    n += 1
  }
  return lines.join('\n')
}

function makeTitle(rng: () => number, i: number): string {
  const forms = [
    () => `排查 ${pick(rng, ZH)} 问题 #${i + 1}`,
    () => `${pick(rng, EN)} ${pick(rng, ZH)} 复盘 #${i + 1}`,
    () => `讨论 ${pick(rng, ZH)} 与 ${pick(rng, ZH)}`,
    () => `${pick(rng, ZH)} 验证记录 ${i + 1}`,
  ]
  const fn = pick(rng, forms)
  return fn()
}

interface SessionPlan {
  index: number
  id: string
  profile: 'short' | 'normal' | 'heavy'
  mode: 'agent' | 'chat'
  projectId: string
  channelId: string
  title: string
  modelId: string
  turnCount: number
  branch: { keep: number; k: number; hidden: number[]; after: number; total: number } | null
  visible: number[]
  createdAt: number
  updatedAt: number
  thinkingAt: Map<number, string>
}

function buildPlans(n: number, seed: number): SessionPlan[] {
  const rng = mulberry32(seed)
  const plans: SessionPlan[] = []
  const baseTime = Date.UTC(2025, 7, 1)
  const span = 136 * 24 * 3600 * 1000
  for (let i = 0; i < n; i += 1) {
    const r = rng()
    const profile: SessionPlan['profile'] = r < 0.4 ? 'short' : r < 0.75 ? 'normal' : 'heavy'
    let turnCount =
      profile === 'short'
        ? 2 + Math.floor(rng() * 3)
        : profile === 'normal'
          ? 5 + Math.floor(rng() * 6)
          : 8 + Math.floor(rng() * 9)
    let branch: SessionPlan['branch'] = null
    if (rng() < 0.2 && turnCount >= 5) {
      const k = Math.max(4, Math.floor(turnCount * 0.7))
      const keep = k - 2
      const after = Math.max(1, turnCount - k)
      branch = { keep, k, hidden: [k - 2, k - 1], after, total: k + after }
      turnCount = k + after
    }
    const mode = rng() < 0.7 ? 'agent' : 'chat'
    const projectId = mode === 'agent' ? pick(rng, BENCHMARK_PROJECTS).id : ''
    const visible: number[] = []
    for (let t = 0; t < turnCount; t += 1) {
      if (branch && t >= branch.keep && t < branch.k) continue
      visible.push(t)
    }
    const createdAt = baseTime + Math.floor(rng() * span)
    plans.push({
      index: i,
      id: `sess-${String(i + 1).padStart(4, '0')}`,
      profile,
      mode,
      projectId,
      channelId: rng() < 0.7 ? 'ch-synthetic' : 'ch-secondary',
      title: makeTitle(rng, i),
      modelId: pick(rng, MODEL_IDS),
      turnCount,
      branch,
      visible,
      createdAt,
      updatedAt: createdAt + turnCount * 20 * 60 * 1000 + i,
      thinkingAt: new Map(),
    })
  }
  return plans
}

interface Injection {
  token: string
  field: 'input' | 'text' | 'tool' | 'toolBeyond'
}

function addInjection(
  inj: Map<number, Map<number, Injection[]>>,
  si: number,
  ti: number,
  token: string,
  field: Injection['field'],
): void {
  let perSession = inj.get(si)
  if (!perSession) {
    perSession = new Map()
    inj.set(si, perSession)
  }
  const list = perSession.get(ti) ?? []
  list.push({ token, field })
  perSession.set(ti, list)
}

function assignInjections(
  plans: SessionPlan[],
  n: number,
  seed: number,
): Map<number, Map<number, Injection[]>> {
  const rng = mulberry32(seed ^ 0x9e3779b9)
  const inj = new Map<number, Map<number, Injection[]>>()
  const count = Math.min(80, Math.max(3, Math.round(n * 0.04)))
  for (const token of Object.values(PROBE_BY_QUERY)) {
    const chosen = new Set<number>()
    let guard = 0
    while (chosen.size < Math.min(count, n) && guard < count * 80) {
      guard += 1
      const si = Math.floor(rng() * n)
      if (chosen.has(si)) continue
      const plan = plans[si]
      if (!plan || plan.visible.length === 0) continue
      chosen.add(si)
      const ti = plan.visible[Math.floor(rng() * plan.visible.length)]!
      const fr = rng()
      const field: Injection['field'] = fr < 0.35 ? 'input' : fr < 0.7 ? 'text' : 'tool'
      addInjection(inj, si, ti, token, field)
    }
  }

  // 仅存在于隐藏分支的探针
  const branchPlans = plans.filter((p) => p.branch)
  const hiddenPlan = branchPlans.find((p) => p.profile === 'heavy') ?? branchPlans[0]
  if (hiddenPlan?.branch) {
    const ti = hiddenPlan.branch.hidden[0]!
    addInjection(inj, hiddenPlan.index, ti, SPECIAL_TOKENS.hidden, 'text')
  }

  // 工具输出 4000 字符之后的探针
  const heavyPlans = plans.filter((p) => p.profile === 'heavy' && p.visible.length > 0)
  const beyondPlan = heavyPlans.find((p) => p.visible.length > 2) ?? plans[0]!
  const bti = beyondPlan.visible[Math.floor(rng() * beyondPlan.visible.length)]!
  addInjection(inj, beyondPlan.index, bti, SPECIAL_TOKENS.beyond, 'toolBeyond')

  // 仅存在于 thinking 侧车的探针
  const thinkPlan = plans[Math.floor(rng() * n)]!
  const tti = thinkPlan.visible[Math.floor(rng() * thinkPlan.visible.length)]!
  thinkPlan.thinkingAt.set(tti, SPECIAL_TOKENS.thinking)

  return inj
}

function injectIntoInputOrText(rng: () => number, base: string, token: string): string {
  return rng() < 0.5 ? `${token} ${base}` : `${base} ${token}`
}

interface PlanStep {
  id: string
  name: string
  input: { command: string; path: string }
  status: 'ok'
  output: string
  durationMs: number
}

interface PlanChange {
  path: string
  added: number
  removed: number
}

/** 生成一套合成数据集到 rootDir（会先清空该目录下的数据文件）。 */
export function generateBenchmarkDataset(rootDir: string, n: number): BenchmarkDatasetStats {
  const seed = 0x51a7e + n
  const plans = buildPlans(n, seed)
  const injections = assignInjections(plans, n, seed)

  mkdirSync(join(rootDir, 'sessions'), { recursive: true })

  const ledgerLines: string[] = []
  let eventsBytes = 0
  let thinkingBytes = 0
  let thinkingFiles = 0
  let totalTurns = 0
  let visibleTurns = 0
  let branchSessions = 0
  let hiddenTurns = 0
  let revertEvents = 0
  let recoveredChangeEvents = 0
  let shortSessions = 0
  let normalSessions = 0
  let heavySessions = 0
  let eventLines = 0

  const rng = mulberry32(seed ^ 0x1234abcd)
  const baseTime = Date.UTC(2025, 7, 1)

  for (const plan of plans) {
    const si = plan.index
    const sessionRng = mulberry32(seed ^ (si * 2654435761))
    const sessionDir = join(rootDir, 'sessions', plan.id)
    mkdirSync(sessionDir, { recursive: true })
    if (plan.profile === 'short') shortSessions += 1
    else if (plan.profile === 'normal') normalSessions += 1
    else heavySessions += 1
    if (plan.branch) {
      branchSessions += 1
      hiddenTurns += plan.branch.hidden.length
    }

    const events: string[] = []
    const pushEvent = (event: Record<string, unknown>): void => {
      events.push(JSON.stringify(event))
      eventLines += 1
    }
    pushEvent({ type: 'session/header', formatVersion: 1, createdAt: plan.createdAt })

    const turnIds: string[] = []
    for (let t = 0; t < plan.turnCount; t += 1) {
      turnIds.push(`${plan.id}-t${String(t + 1).padStart(2, '0')}`)
    }

    let cursor = plan.createdAt
    let prevLeaf = `leaf-${plan.id}-start`

    for (let t = 0; t < plan.turnCount; t += 1) {
      if (plan.branch && t === plan.branch.k) {
        pushEvent({
          type: 'turn/branch',
          fromTurnId: turnIds[plan.branch.keep - 1] ?? null,
          droppedFromTurnId: turnIds[plan.branch.k - 1] ?? null,
          at: cursor,
        })
      }

      const turnId = turnIds[t]!
      const injList = injections.get(si)?.get(t) ?? []
      const hasToolInj = injList.some((x) => x.field === 'tool')
      const hasBeyondInj = injList.some((x) => x.field === 'toolBeyond')

      const inputLen =
        plan.profile === 'short'
          ? 20 + sessionRng() * 140
          : plan.profile === 'normal'
            ? 80 + sessionRng() * 420
            : 150 + sessionRng() * 750
      const textLen =
        plan.profile === 'short'
          ? 60 + sessionRng() * 340
          : plan.profile === 'normal'
            ? 300 + sessionRng() * 1200
            : 600 + sessionRng() * 1900

      let input = makeText(sessionRng, inputLen)
      let text = makeText(sessionRng, textLen)

      let stepCount =
        plan.profile === 'short'
          ? sessionRng() < 0.5
            ? 0
            : 1
          : plan.profile === 'normal'
            ? 1 + Math.floor(sessionRng() * 2)
            : 2 + Math.floor(sessionRng() * 3)
      if (hasToolInj || hasBeyondInj) stepCount = Math.max(stepCount, 1)

      const steps: PlanStep[] = []
      for (let s = 0; s < stepCount; s += 1) {
        const outLen =
          plan.profile === 'short'
            ? 100 + sessionRng() * 1000
            : plan.profile === 'normal'
              ? 300 + sessionRng() * 3200
              : 4000 + sessionRng() * 22000
        let output = makeToolOutput(sessionRng, hasBeyondInj && s === 0 ? 6000 : outLen)
        steps.push({
          id: `${turnId}-s${s + 1}`,
          name: pick(sessionRng, TOOL_NAMES),
          input: {
            command: pick(sessionRng, ['bun run check', 'rg --files', 'bun run test', 'cat events.jsonl']),
            path: randPath(sessionRng),
          },
          status: 'ok',
          output,
          durationMs: Math.floor(50 + sessionRng() * 8000),
        })
      }

      for (const injection of injList) {
        if (injection.field === 'input') {
          input = injectIntoInputOrText(sessionRng, input, injection.token)
        } else if (injection.field === 'text') {
          text = injectIntoInputOrText(sessionRng, text, injection.token)
        } else if (injection.field === 'tool') {
          const step = steps[0]!
          const at = Math.min(200, step.output.length)
          step.output = `${step.output.slice(0, at)} ${injection.token} ${step.output.slice(at)}`
        } else {
          const step = steps[0]!
          if (step.output.length < 5200) {
            step.output += '\n' + makeToolOutput(sessionRng, 5200 - step.output.length)
          }
          step.output = `${step.output.slice(0, 4500)} ${injection.token} ${step.output.slice(4500)}`
        }
      }

      const changes: PlanChange[] = []
      const changeCount = Math.floor(sessionRng() * 4)
      for (let c = 0; c < changeCount; c += 1) {
        changes.push({
          path: randPath(sessionRng),
          added: Math.floor(1 + sessionRng() * 120),
          removed: Math.floor(sessionRng() * 40),
        })
      }

      const inp = Math.floor(400 + sessionRng() * 6000)
      const out = Math.floor(100 + sessionRng() * 1800)
      const cr = Math.floor(sessionRng() * 20000)
      const cw = Math.floor(sessionRng() * 800)
      const usage = { input: inp, output: out, cacheRead: cr, cacheWrite: cw, total: inp + out + cr + cw, cost: 0.0012 }

      const durationMs = Math.floor(800 + sessionRng() * 30000)
      const startAt = cursor
      const endAt = startAt + durationMs
      const leafId = `leaf-${plan.id}-${t}`

      pushEvent({
        type: 'turn/start',
        turnId,
        input,
        modelId: plan.modelId,
        piLeafIdBefore: prevLeaf,
        at: startAt,
      })

      const thinkingToken = plan.thinkingAt.get(t)
      let thinkingChars: number | undefined
      if (thinkingToken) {
        const content = `# 推理记录\n\n${makeText(sessionRng, 280)}\n\n${thinkingToken}\n`
        const thinkingDir = join(sessionDir, 'thinking')
        mkdirSync(thinkingDir, { recursive: true })
        writeFileSync(join(thinkingDir, `${turnId}.md`), content, 'utf8')
        thinkingBytes += Buffer.byteLength(content)
        thinkingFiles += 1
        thinkingChars = content.length
      }

      const turnStatus = plan.visible.includes(t) ? pick(sessionRng, TURN_STATUSES) : 'done'

      pushEvent({
        type: 'turn/end',
        turnId,
        text,
        status: turnStatus,
        changes,
        steps,
        usage,
        startedAt: startAt,
        durationMs,
        ...(thinkingChars !== undefined ? { thinkingChars } : {}),
        piLeafId: leafId,
        piLeafIdBefore: prevLeaf,
        at: endAt,
      })

      // 回退记录：对某个改动路径标记 reverted。
      if (changes.length > 0 && sessionRng() < 0.15) {
        pushEvent({
          type: 'turn/revert',
          turnId,
          path: changes[0]!.path,
          at: endAt + 1,
        })
        revertEvents += 1
      }
      // 恢复记录：异常退出后由写入日志补回的改动（路径不在 end.changes 中）。
      if (sessionRng() < 0.06) {
        pushEvent({
          type: 'turn/recovered-change',
          turnId,
          change: {
            path: randPath(sessionRng),
            added: Math.floor(1 + sessionRng() * 60),
            removed: Math.floor(sessionRng() * 20),
          },
          at: endAt + 2,
        })
        recoveredChangeEvents += 1
      }

      const source = pick(sessionRng, USAGE_SOURCES)
      const ledgerStatus = pick(sessionRng, TURN_STATUSES)
      const timings =
        sessionRng() < 0.3
          ? [
              {
                firstTokenMs: Math.floor(200 + sessionRng() * 2000),
                durationMs,
                output: out,
              },
            ]
          : undefined
      ledgerLines.push(
        JSON.stringify({
          version: 1,
          turnId,
          sessionId: plan.id,
          ...(plan.projectId ? { projectId: plan.projectId } : {}),
          mode: plan.mode,
          source,
          channelId: plan.channelId,
          provider: pick(sessionRng, PROVIDERS),
          modelId: plan.modelId,
          status: ledgerStatus,
          at: startAt,
          ...(timings ? { timings } : {}),
          durationMs,
          input: inp,
          output: out,
          cacheRead: cr,
          cacheWrite: cw,
          toolCalls: steps.length,
          ...(changes.length > 0 ? { changedFiles: changes.length } : {}),
          ...(sessionRng() < 0.02 ? { estimated: true } : {}),
        }),
      )

      totalTurns += 1
      if (plan.visible.includes(t)) visibleTurns += 1
      prevLeaf = leafId
      cursor = endAt + Math.floor(1000 + sessionRng() * 60000)
    }

    plan.updatedAt = cursor
    const text = events.join('\n') + '\n'
    writeFileSync(join(sessionDir, 'events.jsonl'), text, 'utf8')
    eventsBytes += Buffer.byteLength(text)
  }

  const projectRecords = BENCHMARK_PROJECTS.map((p, idx) => ({
    id: p.id,
    name: p.name,
    root: p.root,
    createdAt: baseTime + idx * 1000,
    updatedAt: baseTime + 1000 * 60 * 60,
    ...(plans.find((x) => x.projectId === p.id)
      ? { lastSessionId: plans.find((x) => x.projectId === p.id)!.id }
      : {}),
  }))
  const sessionRecords = plans.map((p) => ({
    id: p.id,
    projectId: p.projectId,
    mode: p.mode,
    scope: p.mode === 'chat' ? 'general' : 'project',
    title: p.title,
    channelId: p.channelId,
    modelId: p.modelId,
    status: 'idle',
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  }))
  const projectsJson = JSON.stringify(
    { version: 1, legacyMigrated: false, projects: projectRecords, sessions: sessionRecords },
    null,
    2,
  )
  writeFileSync(join(rootDir, 'projects.json'), projectsJson, 'utf8')
  const projectsBytes = Buffer.byteLength(projectsJson)

  const ledgerText = ledgerLines.join('\n') + '\n'
  writeFileSync(join(rootDir, 'usage-ledger.jsonl'), ledgerText, 'utf8')
  const ledgerBytes = Buffer.byteLength(ledgerText)
  writeFileSync(
    join(rootDir, 'usage-ledger.meta.json'),
    JSON.stringify({ version: 1, backfilledAt: USAGE_NOW }),
    'utf8',
  )

  const stats: BenchmarkDatasetStats = {
    scale: n,
    sessions: plans.length,
    totalTurns,
    visibleTurns,
    branchSessions,
    hiddenTurns,
    revertEvents,
    recoveredChangeEvents,
    shortSessions,
    normalSessions,
    heavySessions,
    thinkingFiles,
    eventsBytes,
    thinkingBytes,
    ledgerBytes,
    projectsBytes,
    totalBytes: eventsBytes + thinkingBytes + ledgerBytes + projectsBytes,
    ledgerEntries: ledgerLines.length,
    eventLines,
  }
  writeFileSync(join(rootDir, 'dataset-meta.json'), JSON.stringify(stats, null, 2), 'utf8')
  return stats
}

/** 计算目录下所有普通文件的总字节数与文件数。 */
export function directorySize(dir: string): { bytes: number; files: number } {
  let bytes = 0
  let files = 0
  const visit = (current: string): void => {
    let entries: ReturnType<typeof readdirSync>
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) visit(full)
      else if (entry.isFile()) {
        try {
          bytes += statSync(full).size
          files += 1
        } catch {
          // 并发删除/不可读文件忽略
        }
      }
    }
  }
  visit(dir)
  return { bytes, files }
}

/** 供基准脚本构造一次“新增一轮”的追加事件（用于增量更新测量）。 */
export function buildIncrementalTurnEvents(sessionId: string, index: number, at: number): string {
  const turnId = `${sessionId}-inc-${index}`
  const token = `BENCH_INCREMENTAL_PROBE_${index}`
  const lines = [
    {
      type: 'turn/start',
      turnId,
      input: `增量更新验证 ${token}：追加一轮合成对话。`,
      modelId: 'deepseek-v4.1',
      at,
    },
    {
      type: 'turn/end',
      turnId,
      text: `已处理增量更新 ${token}，这是用于测量索引维护耗时的合成文本。`,
      status: 'done',
      changes: [],
      steps: [
        {
          id: `${turnId}-s1`,
          name: 'bash',
          input: { command: 'echo incremental' },
          status: 'ok',
          output: `incremental output ${token}`,
          durationMs: 12,
        },
      ],
      startedAt: at,
      durationMs: 42,
      at: at + 42,
    },
  ]
  return lines.map((line) => JSON.stringify(line)).join('\n') + '\n'
}
