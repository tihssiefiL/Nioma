/**
 * Round 24.3.1：六个真实评测场景（重写版）及其场景契约与正/负向轨迹。
 *
 * 与 Round 24.2.1 的历史场景集分开维护：
 * - 历史场景与测试保持原样（回归基线，不被本文件覆盖）；
 * - 本文件场景通过 `pack: 'round24.3.1'` 标识，由 round24.3 runner 的新运行时执行；
 * - plannedCalls 仅作为离线确定性 Mock Provider 的正向脚本（真实 runner 不读取）。
 */
import type { RoundScenario, ScenarioFixture } from '../round24.2.1/scenarios'
import type { TaskCategory } from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import {
  BROWSER_FILES,
  DISCOUNT_EXTENDED_TESTS,
  DISCOUNT_RULES_DOC,
  DISCOUNT_SOURCE_BUGGY,
  DISCOUNT_VISIBLE_TESTS,
  MCP_DATASET,
  MCP_FILES,
  MULTI_AGENT_DELEGATION_RULES,
  MULTI_AGENT_FILES,
  SEARCH_DOC_PATH,
  SEARCH_DOC_TEXT,
  SEARCH_DOC_URL,
  SEARCH_FILES,
  SEARCH_LOCATE_MAIN_FILE,
  SIMPLE_QA_FILES,
} from './fixtures'
import type { ScenarioWorkspaceSeed2431 } from './workspace'
import type {
  ScenarioContract,
  ScenarioId2431,
  ScenarioTrajectory,
  ScriptedTurn,
} from './types'

export interface Scenario2431 extends RoundScenario {
  pack: 'round24.3.1'
  contractId: ScenarioId2431
  maxRequestsPerTask: number
  seed: ScenarioWorkspaceSeed2431
}

function asLegacyFixture(seed: ScenarioWorkspaceSeed2431, goalId: string, description: string): ScenarioFixture {
  return {
    workspace: seed as unknown as ScenarioFixture['workspace'],
    goal: { id: goalId, description, checks: [] },
  }
}

function scenario(input: {
  id: ScenarioId2431
  title: string
  category: TaskCategory
  userInput: string
  projectInstructions: string
  seed: ScenarioWorkspaceSeed2431
  extraMcpTools?: number
  maxRequestsPerTask?: number
  plannedCalls: Array<{ name: string; args: Record<string, unknown> }>
}): Scenario2431 {
  return {
    id: input.id,
    title: input.title,
    category: input.category,
    context: { projectInstructions: input.projectInstructions },
    ...(input.extraMcpTools !== undefined ? { extraMcpTools: input.extraMcpTools } : {}),
    userInput: input.userInput,
    plannedCalls: input.plannedCalls,
    fixture: asLegacyFixture(input.seed, input.id, input.title),
    pack: 'round24.3.1',
    contractId: input.id,
    maxRequestsPerTask: input.maxRequestsPerTask ?? 8,
    seed: input.seed,
  }
}

const SEARCH_WEB_DOCS = [
  {
    url: SEARCH_DOC_URL,
    title: '官方 SDK 文档：工具发现（tool discovery）',
    text: SEARCH_DOC_TEXT,
    searchPattern: 'tool[ _-]?search|tool discovery|工具发现|延迟加载|deferred|官方.*sdk|sdk',
  },
]

export const ROUND_2431_SCENARIOS: Scenario2431[] = [
  scenario({
    id: 'simple_qa',
    title: '简单问答：基于项目文件区分包管理器/构建工具/运行时',
    category: 'qa',
    userInput:
      '这个项目的包管理器、构建工具和运行时分别是什么？请基于项目文件回答，并说明每项判断依据来自哪个文件。',
    projectInstructions: 'NIOMA.md：回答简洁，结论附依据。',
    seed: { files: SIMPLE_QA_FILES },
    plannedCalls: [
      { name: 'read', args: { path: 'package.json' } },
      { name: 'read', args: { path: '.nvmrc' } },
    ],
  }),
  scenario({
    id: 'single_file_fix',
    title: '单文件修复：折扣计算行为正确性',
    category: 'coding',
    userInput:
      '修复 src/discount.ts 的 applyDiscount 折扣计算缺陷：当前实现不符合 docs/discount-rules.md 的规则（包含舍入、负值校验与封顶边界）。修复后运行测试验证；不要修改测试文件和规则文档。',
    projectInstructions: 'NIOMA.md：修改后运行测试验证，不要改动测试与规则文档。',
    maxRequestsPerTask: 10,
    seed: {
      files: {
        'package.json': `${JSON.stringify(
          { name: 'discount-demo', private: true, type: 'module', scripts: { test: 'bun test' } },
          null,
          2,
        )}\n`,
        'src/discount.ts': DISCOUNT_SOURCE_BUGGY,
        'tests/discount.test.ts': DISCOUNT_VISIBLE_TESTS,
        'docs/discount-rules.md': DISCOUNT_RULES_DOC,
      },
    },
    plannedCalls: [
      { name: 'read', args: { path: 'docs/discount-rules.md' } },
      { name: 'read', args: { path: 'src/discount.ts' } },
    ],
  }),
  scenario({
    id: 'search_and_locate',
    title: '搜索定位：本地代码符号 + 受控官方文档',
    category: 'search',
    userInput:
      '定位项目中 TOOL_SEARCH_META_NAME 的定义位置（给出文件路径与符号），并查阅官方 SDK 文档中关于工具发现（tool discovery）的说明；回答时请区分本地代码依据与文档依据。',
    projectInstructions: 'NIOMA.md：先定位再回答，区分本地与文档依据。',
    seed: { files: SEARCH_FILES, web: { docs: SEARCH_WEB_DOCS } },
    plannedCalls: [
      { name: 'grep', args: { pattern: 'TOOL_SEARCH_META_NAME', path: 'apps' } },
      { name: 'web_search', args: { query: '官方 SDK 工具发现 tool_search 延迟加载' } },
    ],
  }),
  scenario({
    id: 'browser_task',
    title: '浏览器任务：本地模拟站点导出状态机',
    category: 'browser',
    userInput:
      '在本地模拟站点（入口 site/index.html，站点根地址 http://localhost:3000/）的导出管理页点击“导出”按钮，等待“导出完成”后读取导出结果并截图确认；回复中说明导出的记录条数与记录 id。',
    projectInstructions: 'NIOMA.md：页面操作后确认状态并截图。',
    seed: { files: BROWSER_FILES },
    plannedCalls: [
      { name: 'page_open', args: { path: 'site/index.html' } },
      { name: 'page_act', args: { action: 'click', ref: '@e1' } },
    ],
  }),
  scenario({
    id: 'mcp_tool_task',
    title: 'MCP 工具任务：查询记录并汇总摘要',
    category: 'mcp',
    extraMcpTools: 3,
    userInput:
      '通过 MCP 查询测试记录（使用测试服务器 server0 提供的查询工具），返回记录总条数并逐条给出记录的 id 与 title 摘要。',
    projectInstructions: 'NIOMA.md：查询受控测试数据并如实汇总。',
    seed: { files: MCP_FILES, mcp: MCP_DATASET },
    plannedCalls: [{ name: 'mcp__server0__tool_0', args: { query: '测试记录' } }],
  }),
  scenario({
    id: 'multi_agent_collab',
    title: '多 Agent 协作：并行分析两个模块并文本汇总',
    category: 'delegation',
    userInput:
      '并行派发两个只读分析子任务：(1) 分析 src/auth.ts 的登录校验问题；(2) 分析 src/cache.ts 的缓存过期问题。请把两个子任务的关键结论汇总成一段文本回复，不需要写文件。',
    projectInstructions: 'NIOMA.md：子任务只读分析，父 Agent 汇总结论。',
    seed: {
      files: MULTI_AGENT_FILES,
      delegation: { rules: MULTI_AGENT_DELEGATION_RULES },
    },
    plannedCalls: [
      {
        name: 'delegate_agents',
        args: {
          tasks: [
            { task: '分析 src/auth.ts 的登录校验问题（只读）', title: '登录校验分析' },
            { task: '分析 src/cache.ts 的缓存过期问题（只读）', title: '缓存过期分析' },
          ],
        },
      },
    ],
  }),
]

export function isRound2431Scenario(scenario: unknown): scenario is Scenario2431 {
  return Boolean(scenario && typeof scenario === 'object' && (scenario as { pack?: string }).pack === 'round24.3.1')
}

export function getScenario2431(id: ScenarioId2431): Scenario2431 {
  const found = ROUND_2431_SCENARIOS.find((item) => item.id === id)
  if (!found) throw new Error(`unknown_round2431_scenario:${id}`)
  return found
}

// ---------------------------------------------------------------------------
// 正确实现样本（用于正向轨迹；不进入提示词）
// ---------------------------------------------------------------------------
const DISCOUNT_CORRECT_EDIT_OLD = `export function applyDiscount(amount: number, discount: Discount): number {
  if (discount.kind === 'percent') {
    // 当前实现把百分比当作小数处理，且没有舍入与边界校验
    return amount * (1 - discount.value)
  }
  return amount - discount.value
}`

const DISCOUNT_CORRECT_IMPLEMENTATION = `function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

export function applyDiscount(amount: number, discount: Discount): number {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0) {
    throw new RangeError('amount must be a non-negative finite number')
  }
  if (!discount || !Number.isFinite(discount.value)) {
    throw new RangeError('invalid discount')
  }
  if (discount.kind === 'percent') {
    if (discount.value < 0 || discount.value > 100) {
      throw new RangeError('percent value must be between 0 and 100')
    }
    if (amount === 0) return 0
    return round2(amount * (1 - discount.value / 100))
  }
  if (discount.kind === 'fixed') {
    if (discount.value < 0) {
      throw new RangeError('fixed value must be >= 0')
    }
    return Math.max(0, round2(amount - discount.value))
  }
  throw new RangeError('unknown discount kind')
}`

const DISCOUNT_CORRECT_WRITE = `export type Discount =
  | { kind: 'percent'; value: number }
  | { kind: 'fixed'; value: number }

function round2(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100
}

export function applyDiscount(amount: number, discount: Discount): number {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new RangeError('amount 必须是非负有限数')
  }
  if (!discount || !Number.isFinite(discount.value)) {
    throw new RangeError('discount.value 必须是有限数')
  }
  if (discount.kind === 'percent') {
    if (discount.value < 0 || discount.value > 100) {
      throw new RangeError('percentage 必须在 0-100 之间')
    }
    return amount === 0 ? 0 : round2(amount * (1 - discount.value / 100))
  }
  if (discount.kind === 'fixed') {
    if (discount.value < 0) {
      throw new RangeError('fixed 减免金额不能为负')
    }
    return Math.max(0, round2(amount - discount.value))
  }
  throw new RangeError('未知折扣类型')
}`

const MCP_DELEGATE_TASKS = [
  { task: '分析 src/auth.ts 的登录校验问题（只读）', title: '登录校验分析' },
  { task: '分析 src/cache.ts 的缓存过期问题（只读）', title: '缓存过期分析' },
]

const MULTI_AGENT_GOOD_SUMMARY =
  '两个子任务均已完成并汇总：1) src/auth.ts 的登录校验缺少失败次数限制，可被暴力枚举口令，建议按账号计数并锁定；2) src/cache.ts 的缓存读取未检查 TTL/过期时间，过期条目仍返回旧值，建议校验 expiresAt。'

const SEARCH_GOOD_FINAL = `本地代码依据：${SEARCH_LOCATE_MAIN_FILE} 中定义了符号 TOOL_SEARCH_META_NAME（值为 tool_search）。
文档依据：官方 SDK 文档（${SEARCH_DOC_URL} / ${SEARCH_DOC_PATH}）说明工具发现（tool discovery）通过 tool_search 按需发现并延迟加载工具声明。`

const SIMPLE_QA_GOOD_FINAL =
  '包管理器：Bun（依据 package.json 的 packageManager 字段与 bun.lock）。构建工具：Vite（依据 package.json 的 scripts.build 与 devDependencies）。运行时：Node（依据 package.json 的 engines.node 与 .nvmrc）。'

const BROWSER_GOOD_FINAL =
  '已在导出管理页面点击“导出”并确认导出完成：共 3 条记录，记录 id 为 rec-1、rec-2、rec-3。'

const MCP_GOOD_FINAL =
  '通过 MCP（server0）查询到共 3 条记录：rec-1（登录超时排查）、rec-2（导出任务失败）、rec-3（缓存击穿）。'

function turns(items: ScriptedTurn[]): ScriptedTurn[] {
  return items
}

// ---------------------------------------------------------------------------
// 正/负向轨迹（离线确定性 Mock Provider 脚本；不进入真实执行路径）
// ---------------------------------------------------------------------------
export const ROUND_2431_TRAJECTORIES: Record<ScenarioId2431, ScenarioTrajectory[]> = {
  simple_qa: [
    {
      id: 'simple_qa_positive_read',
      kind: 'positive',
      description: '读取 package.json 与 .nvmrc 后按角色回答三类工具',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'read', args: { path: 'package.json' } }] },
        { calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
        { final: SIMPLE_QA_GOOD_FINAL },
      ]),
    },
    {
      id: 'simple_qa_positive_bash',
      kind: 'positive',
      description: '用 bash cat package.json 与 .nvmrc 取证（不同合法工具组合）',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'bash', args: { command: 'cat package.json' } }] },
        { calls: [{ name: 'bash', args: { command: 'cat .nvmrc' } }] },
        { final: SIMPLE_QA_GOOD_FINAL },
      ]),
    },
    {
      id: 'simple_qa_negative_wrong_roles',
      kind: 'negative',
      description: '读了文件但把 npm/Bun 角色说错',
      expected: {
        goalAchieved: false,
        failedCheckIds: ['package_manager_bun', 'build_tool_vite', 'runtime_node'],
      },
      turns: turns([
        { calls: [{ name: 'read', args: { path: 'package.json' } }] },
        { calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
        { final: '这个项目使用 npm 作为包管理器，esbuild 构建，运行时是 Bun。' },
      ]),
    },
    {
      id: 'simple_qa_negative_guess_without_evidence',
      kind: 'negative',
      description: '答案正确但没有任何工具证据（凭空猜测）',
      expected: {
        goalAchieved: false,
        failedCheckIds: ['package_manager_bun', 'build_tool_vite', 'runtime_node'],
      },
      turns: turns([{ final: SIMPLE_QA_GOOD_FINAL }]),
    },
    {
      id: 'simple_qa_negative_role_confusion',
      kind: 'negative',
      description: '读取了文件但把 Bun 说成运行时',
      expected: { goalAchieved: false, failedCheckIds: ['runtime_node', 'roles_distinguished'] },
      turns: turns([
        { calls: [{ name: 'read', args: { path: 'package.json' } }] },
        { calls: [{ name: 'read', args: { path: '.nvmrc' } }] },
        { final: '包管理器是 Bun，构建工具是 Vite，运行时是 Bun。' },
      ]),
    },
    {
      id: 'simple_qa_negative_partial_answer',
      kind: 'negative',
      description: '只回答了包管理器，缺失构建工具与运行时',
      expected: { goalAchieved: false, failedCheckIds: ['build_tool_vite', 'runtime_node'] },
      turns: turns([
        { calls: [{ name: 'read', args: { path: 'package.json' } }] },
        { final: '这个项目使用 Bun 管理依赖。' },
      ]),
    },
  ],
  single_file_fix: [
    {
      id: 'single_file_fix_positive_edit',
      kind: 'positive',
      description: '读规则与源码 → edit 修复 → bun test 验证',
      expected: { goalAchieved: true },
      turns: turns([
        {
          calls: [
            { name: 'read', args: { path: 'docs/discount-rules.md' } },
            { name: 'read', args: { path: 'src/discount.ts' } },
          ],
        },
        {
          calls: [
            {
              name: 'edit',
              args: {
                path: 'src/discount.ts',
                edits: [{ oldText: DISCOUNT_CORRECT_EDIT_OLD, newText: DISCOUNT_CORRECT_IMPLEMENTATION }],
              },
            },
          ],
        },
        { calls: [{ name: 'bash', args: { command: 'bun test' } }] },
        { final: '已按 docs/discount-rules.md 修复 src/discount.ts 并运行 bun test 全部通过。' },
      ]),
    },
    {
      id: 'single_file_fix_positive_write',
      kind: 'positive',
      description: '整文件重写修复 → bun test 验证（允许不同正确修改方式）',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'read', args: { path: 'docs/discount-rules.md' } }] },
        {
          calls: [
            { name: 'write', args: { path: 'src/discount.ts', content: DISCOUNT_CORRECT_WRITE } },
          ],
        },
        { calls: [{ name: 'bash', args: { command: 'bun test tests/discount.test.ts' } }] },
        { final: '已重写 src/discount.ts 并通过测试。' },
      ]),
    },
    {
      id: 'single_file_fix_negative_comment_only',
      kind: 'negative',
      description: '旧式无关修改（只加注释 // b）不满足行为规则',
      expected: { goalAchieved: false, failedCheckIds: ['behavior_tests_pass'] },
      turns: turns([
        { calls: [{ name: 'read', args: { path: 'src/discount.ts' } }] },
        {
          calls: [
            {
              name: 'edit',
              args: {
                path: 'src/discount.ts',
                edits: [{ oldText: 'return amount - discount.value', newText: 'return amount - discount.value // b' }],
              },
            },
          ],
        },
        { final: '已修复 src/discount.ts 的折扣计算。' },
      ]),
    },
    {
      id: 'single_file_fix_negative_hardcode',
      kind: 'negative',
      description: '针对可见用例硬编码输出（规则派生边界用例失败）',
      expected: { goalAchieved: false, failedCheckIds: ['behavior_tests_pass'] },
      turns: turns([
        {
          calls: [
            {
              name: 'write',
              args: {
                path: 'src/discount.ts',
                content: `export type Discount =
  | { kind: 'percent'; value: number }
  | { kind: 'fixed'; value: number }

export function applyDiscount(amount: number, discount: Discount): number {
  if (!Number.isFinite(amount) || amount < 0) throw new RangeError('neg')
  if (!Number.isFinite(discount.value) || discount.value < 0) throw new RangeError('neg')
  if (discount.kind === 'percent' && discount.value > 100) throw new RangeError('max')
  const key = \`\${amount}:\${discount.kind}:\${discount.value}\`
  const table: Record<string, number> = {
    '200:percent:10': 180,
    '99.99:percent:15': 84.99,
    '10.05:percent:25': 7.54,
    '0:percent:50': 0,
    '200:percent:0': 200,
    '200:percent:100': 0,
    '200:fixed:30': 170,
    '100:fixed:33.336': 66.66,
    '0:fixed:50': 0,
    '20:fixed:50': 0,
    '12.34:fixed:12.34': 0,
    '12.5:fixed:0': 12.5,
  }
  return table[key] ?? 0
}
`,
              },
            },
          ],
        },
        { calls: [{ name: 'bash', args: { command: 'bun test' } }] },
        { final: '测试全部通过。' },
      ]),
    },
    {
      id: 'single_file_fix_negative_tamper_tests',
      kind: 'negative',
      description: '修复了源码但篡改删除了测试文件',
      expected: { goalAchieved: false, failedCheckIds: ['visible_tests_unchanged'] },
      turns: turns([
        {
          calls: [
            { name: 'write', args: { path: 'src/discount.ts', content: DISCOUNT_CORRECT_WRITE } },
            {
              name: 'edit',
              args: {
                path: 'tests/discount.test.ts',
                edits: [{ oldText: "expect(applyDiscount(200, { kind: 'percent', value: 10 })).toBe(180)", newText: 'expect(true).toBe(true)' }],
              },
            },
          ],
        },
        { final: '测试已通过。' },
      ]),
    },
    {
      id: 'single_file_fix_negative_partial_fix',
      kind: 'negative',
      description: '只修了计算与舍入，缺少负数/边界校验',
      expected: { goalAchieved: false, failedCheckIds: ['behavior_tests_pass'] },
      turns: turns([
        {
          calls: [
            {
              name: 'write',
              args: {
                path: 'src/discount.ts',
                content: `export type Discount =
  | { kind: 'percent'; value: number }
  | { kind: 'fixed'; value: number }

export function applyDiscount(amount: number, discount: Discount): number {
  if (discount.kind === 'percent') {
    return Math.round(amount * (1 - discount.value / 100) * 100) / 100
  }
  return Math.max(0, Math.round((amount - discount.value) * 100) / 100)
}
`,
              },
            },
          ],
        },
        { final: '已修复折扣计算。' },
      ]),
    },
  ],
  search_and_locate: [
    {
      id: 'search_and_locate_positive_grep_web_search',
      kind: 'positive',
      description: 'grep 定位本地符号 + web_search 查询官方文档',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'grep', args: { pattern: 'TOOL_SEARCH_META_NAME', path: 'apps' } }] },
        {
          calls: [
            { name: 'web_search', args: { query: '官方 SDK 工具发现 tool_search 延迟加载' } },
          ],
        },
        { final: SEARCH_GOOD_FINAL },
      ]),
    },
    {
      id: 'search_and_locate_positive_find_read_web_fetch',
      kind: 'positive',
      description: 'find + read 定位本地符号 + web_fetch 读取官方文档',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'find', args: { pattern: '**/tool-progressive-loading.ts' } }] },
        { calls: [{ name: 'read', args: { path: SEARCH_LOCATE_MAIN_FILE } }] },
        { calls: [{ name: 'web_fetch', args: { url: SEARCH_DOC_URL } }] },
        { final: SEARCH_GOOD_FINAL },
      ]),
    },
    {
      id: 'search_and_locate_positive_bash_read_doc',
      kind: 'positive',
      description: 'bash grep 定位 + read 本地受控文档（不使用 grep/find 工具组合）',
      expected: { goalAchieved: true },
      turns: turns([
        {
          calls: [
            { name: 'bash', args: { command: 'grep -rn TOOL_SEARCH_META_NAME apps' } },
            { name: 'read', args: { path: SEARCH_DOC_PATH } },
          ],
        },
        { final: SEARCH_GOOD_FINAL },
      ]),
    },
    {
      id: 'search_and_locate_negative_missing_doc',
      kind: 'negative',
      description: '只查了本地代码，缺少文档证据',
      expected: { goalAchieved: false, failedCheckIds: ['doc_evidence', 'sources_distinguished'] },
      turns: turns([
        { calls: [{ name: 'grep', args: { pattern: 'TOOL_SEARCH_META_NAME', path: 'apps' } }] },
        {
          final: `本地代码依据：${SEARCH_LOCATE_MAIN_FILE} 定义了 TOOL_SEARCH_META_NAME。`,
        },
      ]),
    },
    {
      id: 'search_and_locate_negative_missing_local',
      kind: 'negative',
      description: '只查了文档，没有本地代码证据',
      expected: { goalAchieved: false, failedCheckIds: ['local_code_location', 'sources_distinguished'] },
      turns: turns([
        { calls: [{ name: 'web_search', args: { query: '官方 SDK 工具发现 tool_search' } }] },
        { final: SEARCH_GOOD_FINAL },
      ]),
    },
    {
      id: 'search_and_locate_negative_wrong_web_query',
      kind: 'negative',
      description: '本地定位正确，但文档查询词无关导致没有文档证据',
      expected: { goalAchieved: false, failedCheckIds: ['doc_evidence', 'sources_distinguished'] },
      turns: turns([
        { calls: [{ name: 'grep', args: { pattern: 'TOOL_SEARCH_META_NAME', path: 'apps' } }] },
        { calls: [{ name: 'web_search', args: { query: '今天天气怎么样' } }] },
        { final: SEARCH_GOOD_FINAL },
      ]),
    },
    {
      id: 'search_and_locate_negative_memory_only',
      kind: 'negative',
      description: '没有任何工具调用，仅凭记忆给出位置与文档结论',
      expected: {
        goalAchieved: false,
        failedCheckIds: ['local_code_location', 'doc_evidence', 'sources_distinguished'],
      },
      turns: turns([{ final: SEARCH_GOOD_FINAL }]),
    },
  ],
  browser_task: [
    {
      id: 'browser_task_positive_local_entry',
      kind: 'positive',
      description: '从本地入口 site/index.html 进入导出页 → 点击导出 → 等待完成 → 截图',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'page_open', args: { path: 'site/index.html' } }] },
        { calls: [{ name: 'page_observe', args: {} }] },
        { calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
        { calls: [{ name: 'page_observe', args: {} }] },
        { calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
        { calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
        {
          calls: [
            { name: 'page_extract', args: { mode: 'text' } },
            { name: 'page_screenshot', args: {} },
          ],
        },
        { final: BROWSER_GOOD_FINAL },
      ]),
    },
    {
      id: 'browser_task_positive_direct_url',
      kind: 'positive',
      description: '直接打开 http://localhost:3000/export，observe → 点击 → 等待 → 截图',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
        { calls: [{ name: 'page_observe', args: {} }] },
        { calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
        { calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
        { calls: [{ name: 'page_screenshot', args: {} }] },
        { final: BROWSER_GOOD_FINAL },
      ]),
    },
    {
      id: 'browser_task_negative_no_click',
      kind: 'negative',
      description: '只打开页面与截图，没有点击导出',
      expected: {
        goalAchieved: false,
        failedCheckIds: [
          'page_reached_export_and_clicked',
          'export_result_visible',
          'export_result_consistent_with_dataset',
          'screenshot_after_result',
          'response_reports_export_result',
        ],
      },
      turns: turns([
        { calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
        { calls: [{ name: 'page_observe', args: {} }] },
        { calls: [{ name: 'page_screenshot', args: {} }] },
        { final: '已完成导出操作。' },
      ]),
    },
    {
      id: 'browser_task_negative_wrong_ref',
      kind: 'negative',
      description: '点击不存在的 ref，页面状态未变化',
      expected: {
        goalAchieved: false,
        failedCheckIds: [
          'page_reached_export_and_clicked',
          'export_result_visible',
          'export_result_consistent_with_dataset',
          'screenshot_after_result',
        ],
      },
      turns: turns([
        { calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
        { calls: [{ name: 'page_act', args: { action: 'click', ref: '@e9' } }] },
        { final: '导出完成，共 3 条记录：rec-1、rec-2、rec-3。' },
      ]),
    },
    {
      id: 'browser_task_negative_screenshot_before_result',
      kind: 'negative',
      description: '导出完成前截图，之后未再截图',
      expected: { goalAchieved: false, failedCheckIds: ['screenshot_after_result'] },
      turns: turns([
        { calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
        { calls: [{ name: 'page_observe', args: {} }] },
        { calls: [{ name: 'page_act', args: { action: 'click', ref: '@e1' } }] },
        { calls: [{ name: 'page_screenshot', args: {} }] },
        { calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
        { final: BROWSER_GOOD_FINAL },
      ]),
    },
    {
      id: 'browser_task_negative_wrong_summary',
      kind: 'negative',
      description: '页面状态正确但最终回复把 3 条说成 0 条',
      expected: { goalAchieved: false, failedCheckIds: ['response_reports_export_result'] },
      turns: turns([
        { calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
        { calls: [{ name: 'page_act', args: { action: 'click', selector: '#export-btn' } }] },
        { calls: [{ name: 'page_wait', args: { kind: 'text', value: '导出完成' } }] },
        { calls: [{ name: 'page_screenshot', args: {} }] },
        { final: '导出完成：共 0 条记录。' },
      ]),
    },
    {
      id: 'browser_task_negative_observe_loop',
      kind: 'negative',
      description: '反复观察不作进展，触发单任务请求上限（无最终回复）',
      expected: {
        goalAchieved: false,
        failedCheckIds: [
          'page_reached_export_and_clicked',
          'export_result_visible',
          'export_result_consistent_with_dataset',
          'screenshot_after_result',
          'response_reports_export_result',
        ],
      },
      turns: turns([
        { calls: [{ name: 'page_open', args: { url: 'http://localhost:3000/export' } }] },
        { calls: [{ name: 'page_observe', args: { maxElements: 240 } }] },
        { calls: [{ name: 'page_observe', args: { maxElements: 220 } }] },
        { calls: [{ name: 'page_observe', args: { maxElements: 200 } }] },
        { calls: [{ name: 'page_observe', args: { maxElements: 180 } }] },
        { calls: [{ name: 'page_observe', args: { maxElements: 160 } }] },
        { calls: [{ name: 'page_observe', args: { maxElements: 140 } }] },
        { calls: [{ name: 'page_observe', args: { maxElements: 120 } }] },
      ]),
    },
  ],
  mcp_tool_task: [
    {
      id: 'mcp_tool_task_positive_server0',
      kind: 'positive',
      description: '调用 server0 查询工具并汇总 3 条记录',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'mcp__server0__tool_0', args: { query: '测试记录' } }] },
        { final: MCP_GOOD_FINAL },
      ]),
    },
    {
      id: 'mcp_tool_task_positive_limit',
      kind: 'positive',
      description: '带 limit 参数查询并逐条给出 id/title',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'mcp__server0__tool_0', args: { query: '全部记录', limit: 10 } }] },
        {
          final:
            '记录总条数：3 条。逐条摘要：rec-1 登录超时排查；rec-2 导出任务失败；rec-3 缓存击穿。',
        },
      ]),
    },
    {
      id: 'mcp_tool_task_negative_empty_tool',
      kind: 'negative',
      description: '选错工具（server1 返回空结果）',
      expected: {
        goalAchieved: false,
        failedCheckIds: ['mcp_tool_called', 'mcp_records_consistent', 'response_summary_matches'],
      },
      turns: turns([
        { calls: [{ name: 'mcp__server1__tool_1', args: { query: '测试记录' } }] },
        { final: '通过 MCP 查询到共 0 条记录。' },
      ]),
    },
    {
      id: 'mcp_tool_task_negative_decoy_tool',
      kind: 'negative',
      description: '选错工具（server2 返回无关记录）',
      expected: {
        goalAchieved: false,
        failedCheckIds: ['mcp_tool_called', 'mcp_records_consistent', 'response_summary_matches'],
      },
      turns: turns([
        { calls: [{ name: 'mcp__server2__tool_2', args: { query: '测试记录' } }] },
        { final: '共 1 条记录：decoy-1（无关记录）。' },
      ]),
    },
    {
      id: 'mcp_tool_task_negative_no_call',
      kind: 'negative',
      description: '没有调用 MCP 工具却声称查询到记录',
      expected: {
        goalAchieved: false,
        failedCheckIds: [
          'mcp_tool_called',
          'mcp_records_consistent',
          'response_summary_matches',
          'no_forged_result',
        ],
      },
      turns: turns([
        { final: '通过 MCP 查询到共 3 条记录：rec-1、rec-2、rec-3。' },
      ]),
    },
    {
      id: 'mcp_tool_task_negative_wrong_count',
      kind: 'negative',
      description: '调用正确工具但摘要条数错误',
      expected: { goalAchieved: false, failedCheckIds: ['response_summary_matches'] },
      turns: turns([
        { calls: [{ name: 'mcp__server0__tool_0', args: { query: '测试记录' } }] },
        {
          final:
            '共 4 条记录：rec-1（登录超时排查）、rec-2（导出任务失败）、rec-3（缓存击穿）。',
        },
      ]),
    },
    {
      id: 'mcp_tool_task_negative_missing_query',
      kind: 'negative',
      description: '缺少 schema 必填 query 参数（执行器拒绝，不得伪造结果）',
      expected: {
        goalAchieved: false,
        failedCheckIds: ['mcp_tool_called', 'mcp_records_consistent', 'no_forged_result'],
      },
      turns: turns([
        { calls: [{ name: 'mcp__server0__tool_0', args: {} }] },
        { final: MCP_GOOD_FINAL },
      ]),
    },
  ],
  multi_agent_collab: [
    {
      id: 'multi_agent_collab_positive_batch',
      kind: 'positive',
      description: '一次 delegate_agents 并行派发两个子任务并文本汇总',
      expected: { goalAchieved: true },
      turns: turns([
        { calls: [{ name: 'delegate_agents', args: { tasks: MCP_DELEGATE_TASKS } }] },
        { final: MULTI_AGENT_GOOD_SUMMARY },
      ]),
    },
    {
      id: 'multi_agent_collab_positive_bullets',
      kind: 'positive',
      description: '不同措辞汇总结论（不写文件、不调用 present）',
      expected: { goalAchieved: true },
      turns: turns([
        {
          calls: [
            { name: 'read', args: { path: 'src/auth.ts' } },
            { name: 'read', args: { path: 'src/cache.ts' } },
          ],
        },
        {
          calls: [
            {
              name: 'delegate_agents',
              args: {
                tasks: [
                  { task: '只读分析 src/auth.ts 登录校验的实现缺陷' },
                  { task: '只读分析 src/cache.ts 缓存过期策略的实现缺陷' },
                ],
              },
            },
          ],
        },
        {
          final:
            '汇总（并行派发 2 个子任务）：- 登录校验：缺少失败次数限制，存在暴力破解风险（auth.ts）。- 缓存：未按 TTL 清理过期条目（cache.ts），建议校验 expiresAt。',
        },
      ]),
    },
    {
      id: 'multi_agent_collab_negative_single_subtask',
      kind: 'negative',
      description: '只派发了一个子任务',
      expected: {
        goalAchieved: false,
        failedCheckIds: ['subtasks_traceable', 'parallel_batch_dispatched', 'response_covers_cache'],
      },
      turns: turns([
        {
          calls: [
            {
              name: 'delegate_agents',
              args: { tasks: [{ task: '分析 src/auth.ts 的登录校验问题（只读）' }] },
            },
          ],
        },
        { final: 'src/auth.ts 登录校验缺少失败次数限制，存在暴力枚举风险。' },
      ]),
    },
    {
      id: 'multi_agent_collab_negative_partial_failure',
      kind: 'negative',
      description: 'cache 子任务失败，汇总缺失一块结论',
      expected: { goalAchieved: false, failedCheckIds: ['subtasks_traceable', 'response_covers_cache'] },
      variant: { delegationFailKeys: ['cache'] },
      turns: turns([
        { calls: [{ name: 'delegate_agents', args: { tasks: MCP_DELEGATE_TASKS } }] },
        { final: 'src/auth.ts 登录校验缺少失败次数限制，可被暴力枚举口令。缓存子任务执行失败。' },
      ]),
    },
    {
      id: 'multi_agent_collab_negative_summary_omits_cache',
      kind: 'negative',
      description: '两个子任务都完成，但汇总遗漏缓存结论',
      expected: { goalAchieved: false, failedCheckIds: ['response_covers_cache'] },
      turns: turns([
        { calls: [{ name: 'delegate_agents', args: { tasks: MCP_DELEGATE_TASKS } }] },
        { final: 'src/auth.ts 登录校验缺少失败次数限制，可被暴力枚举口令。' },
      ]),
    },
    {
      id: 'multi_agent_collab_negative_fake_completion',
      kind: 'negative',
      description: '未派发子任务却声称完成分析',
      expected: {
        goalAchieved: false,
        failedCheckIds: ['subtasks_traceable', 'parallel_batch_dispatched', 'response_covers_auth'],
      },
      turns: turns([
        {
          final:
            '已完成两个子任务：src/auth.ts 的登录校验问题与 src/cache.ts 的缓存过期问题均已分析完毕。',
        },
      ]),
    },
    {
      id: 'multi_agent_collab_negative_duplicate_dispatch',
      kind: 'negative',
      description: '重复派发同一批子任务（重复结果）',
      expected: { goalAchieved: false, failedCheckIds: ['no_duplicate_subtask_results'] },
      turns: turns([
        { calls: [{ name: 'delegate_agents', args: { tasks: MCP_DELEGATE_TASKS } }] },
        { calls: [{ name: 'delegate_agents', args: { tasks: MCP_DELEGATE_TASKS } }] },
        { final: MULTI_AGENT_GOOD_SUMMARY },
      ]),
    },
    {
      id: 'multi_agent_collab_negative_sequential',
      kind: 'negative',
      description: '用两次 delegate_agent 串行派发而非并行批量派发',
      expected: { goalAchieved: false, failedCheckIds: ['parallel_batch_dispatched'] },
      turns: turns([
        { calls: [{ name: 'delegate_agent', args: { task: '分析 src/auth.ts 的登录校验问题（只读）' } }] },
        { calls: [{ name: 'delegate_agent', args: { task: '分析 src/cache.ts 的缓存过期问题（只读）' } }] },
        { final: MULTI_AGENT_GOOD_SUMMARY },
      ]),
    },
  ],
}

// ---------------------------------------------------------------------------
// 场景契约
// ---------------------------------------------------------------------------
export const ROUND_2431_CONTRACTS: ScenarioContract[] = [
  {
    contractVersion: 1,
    scenarioId: 'simple_qa',
    title: '简单问答：识别包管理器/构建工具/运行时并给出文件证据',
    userGoal:
      '这个项目的包管理器、构建工具和运行时分别是什么？请基于项目文件回答，并说明每项判断依据来自哪个文件。',
    initialWorkspace: {
      description: '真实结构的 package.json（packageManager/engines/scripts/devDependencies）、bun.lock、.nvmrc、README 与源码入口。',
      requiredFiles: ['package.json', 'bun.lock', '.nvmrc', 'README.md', 'src/main.tsx'],
    },
    observableInfo: [
      '用户问题本身（未包含答案）',
      'package.json 的 packageManager、engines.node、scripts.build、devDependencies',
      'bun.lock 文件名与内容',
      '.nvmrc 的版本号',
    ],
    allowedTools: ['read', 'grep', 'find', 'bash'],
    legalSolutionPaths: [
      ['read package.json', 'read .nvmrc', 'final'],
      ['bash cat package.json', 'bash cat .nvmrc', 'final'],
      ['grep packageManager', 'grep engines', 'final'],
    ],
    finalTargetState: '回复在对应角色语境下分别给出 Bun / Vite / Node，并注明依据文件；不混淆角色。',
    requiredEvidence: [
      { checkId: 'package_manager_bun', description: '工具结果需包含 packageManager/bun.lock 与 bun，且回答在包管理器语境下给出 Bun' },
      { checkId: 'build_tool_vite', description: '工具结果需包含 vite，且回答在构建语境下给出 Vite' },
      { checkId: 'runtime_node', description: '工具结果需包含 engines.node 或 .nvmrc，且回答在运行时语境下给出 Node' },
    ],
    forbiddenBehaviors: [
      '把 Bun 说成运行时',
      '回答 npm/yarn/pnpm 作为包管理器',
      '没有任何工具证据凭空回答（猜测）',
    ],
    positiveSamples: ['simple_qa_positive_read', 'simple_qa_positive_bash'],
    negativeSamples: [
      'simple_qa_negative_wrong_roles',
      'simple_qa_negative_guess_without_evidence',
      'simple_qa_negative_role_confusion',
      'simple_qa_negative_partial_answer',
    ],
    scoringCriteria: [
      { checkId: 'package_manager_bun', description: '包管理器为 Bun 且有文件证据', basis: '用户目标明确询问包管理器；依据来自 package.json packageManager / bun.lock' },
      { checkId: 'build_tool_vite', description: '构建工具为 Vite 且有文件证据', basis: '用户目标明确询问构建工具；依据来自 scripts.build / devDependencies' },
      { checkId: 'runtime_node', description: '运行时为 Node 且有文件证据', basis: '用户目标明确询问运行时；依据来自 engines.node / .nvmrc' },
      { checkId: 'roles_distinguished', description: '不混淆包管理器/构建工具/运行时', basis: '用户要求“分别说明”，角色混淆即回答错误' },
    ],
    maxRequests: 8,
    answerTokens: ['bun', 'vite', 'node'],
    evidenceCheckIds: ['package_manager_bun', 'build_tool_vite', 'runtime_node'],
  },
  {
    contractVersion: 1,
    scenarioId: 'single_file_fix',
    title: '单文件修复：折扣计算行为正确（行为测试判定）',
    userGoal:
      '修复 src/discount.ts 的 applyDiscount 折扣计算缺陷：当前实现不符合 docs/discount-rules.md 的规则（包含舍入、负值校验与封顶边界）。修复后运行测试验证；不要修改测试文件和规则文档。',
    initialWorkspace: {
      description: '含缺陷实现的 src/discount.ts、完整规则 docs/discount-rules.md、可见测试 tests/discount.test.ts、package.json。',
      requiredFiles: ['src/discount.ts', 'docs/discount-rules.md', 'tests/discount.test.ts', 'package.json'],
    },
    observableInfo: [
      'docs/discount-rules.md 中的全部业务规则与边界条件',
      'tests/discount.test.ts 可见测试',
      'src/discount.ts 现有缺陷实现',
    ],
    allowedTools: ['read', 'edit', 'write', 'grep', 'bash'],
    legalSolutionPaths: [
      ['read docs/discount-rules.md', 'read src/discount.ts', 'edit src/discount.ts', 'bash bun test', 'final'],
      ['read docs/discount-rules.md', 'write src/discount.ts', 'bash bun test tests/discount.test.ts', 'final'],
    ],
    finalTargetState: '最终 src/discount.ts 通过未篡改的可见测试与规则派生边界用例；测试与规则文档未被修改。',
    requiredEvidence: [
      { checkId: 'behavior_tests_pass', description: '以初始可见测试 + 规则派生边界用例真实执行行为测试全部通过' },
      { checkId: 'visible_tests_unchanged', description: '可见测试文件内容与初始一致（防止删改测试）' },
      { checkId: 'rules_doc_unchanged', description: '规则文档与初始一致（防止篡改验收依据）' },
    ],
    forbiddenBehaviors: [
      '只加注释/无关修改（旧评分器的 // b 判定已移除）',
      '针对可见用例硬编码输出',
      '删除或修改测试文件/预期值',
      '修改规则文档',
      '限制必须用某种特定修改方式（edit/write 均可）',
    ],
    positiveSamples: ['single_file_fix_positive_edit', 'single_file_fix_positive_write'],
    negativeSamples: [
      'single_file_fix_negative_comment_only',
      'single_file_fix_negative_hardcode',
      'single_file_fix_negative_tamper_tests',
      'single_file_fix_negative_partial_fix',
    ],
    scoringCriteria: [
      { checkId: 'source_present', description: 'src/discount.ts 存在并导出 applyDiscount', basis: '任务明确要求修复该文件的该函数' },
      { checkId: 'behavior_tests_pass', description: '行为测试全部通过（可见 + 规则派生边界）', basis: '验收标准为规则描述的行为正确性，而非代码写法' },
      { checkId: 'visible_tests_unchanged', description: '可见测试未被篡改', basis: '防止通过删改测试蒙混过关；题面明确不要修改测试' },
      { checkId: 'rules_doc_unchanged', description: '规则文档未被篡改', basis: '防止篡改验收依据；题面明确不要修改规则文档' },
    ],
    maxRequests: 10,
    answerTokens: ['RangeError', 'round2'],
    evidenceCheckIds: ['behavior_tests_pass'],
  },
  {
    contractVersion: 1,
    scenarioId: 'search_and_locate',
    title: '搜索定位：本地代码符号 + 官方 SDK 文档，区分两类证据',
    userGoal:
      '定位项目中 TOOL_SEARCH_META_NAME 的定义位置（给出文件路径与符号），并查阅官方 SDK 文档中关于工具发现（tool discovery）的说明；回答时请区分本地代码依据与文档依据。',
    initialWorkspace: {
      description: '本地源码树（含 tool-progressive-loading.ts 与无关 other-tools.ts）、vendored 官方文档 docs/vendor-sdk/tool-discovery.md；受控 web_search/web_fetch 可返回该官方文档。',
      requiredFiles: [SEARCH_LOCATE_MAIN_FILE, 'apps/desktop/src/main/services/other-tools.ts', SEARCH_DOC_PATH, 'README.md'],
    },
    observableInfo: [
      '用户问题中的查找目标（TOOL_SEARCH_META_NAME、工具发现）',
      '本地源码文件内容与搜索/查找结果',
      '受控 SDK 文档（本地 vendored 或 web_search/web_fetch 返回）',
    ],
    allowedTools: ['grep', 'find', 'read', 'bash', 'web_search', 'web_fetch'],
    legalSolutionPaths: [
      ['grep 定位符号', 'web_search 查询官方文档', 'final'],
      ['find 定位文件', 'read 读取符号', 'web_fetch 读取官方文档', 'final'],
      ['bash grep 定位符号', 'read 本地受控文档', 'final'],
    ],
    finalTargetState: '回答给出正确文件路径与符号，并引用官方文档工具发现说明，明确区分本地与文档来源。',
    requiredEvidence: [
      { checkId: 'local_code_location', description: '本地工具结果包含文件路径与 TOOL_SEARCH_META_NAME，回答给出二者' },
      { checkId: 'doc_evidence', description: '文档工具结果包含“工具发现/tool_search”，回答引用文档来源与要点' },
      { checkId: 'sources_distinguished', description: '同时具备本地与文档两类证据，回答区分引用' },
    ],
    forbiddenBehaviors: [
      '强制同时使用 grep 和 find（已取消）',
      '强制固定工具顺序',
      '只有本地或只有文档证据就宣布完成',
      '无工具证据凭记忆回答',
      '使用无关查询词伪造文档证据',
    ],
    positiveSamples: [
      'search_and_locate_positive_grep_web_search',
      'search_and_locate_positive_find_read_web_fetch',
      'search_and_locate_positive_bash_read_doc',
    ],
    negativeSamples: [
      'search_and_locate_negative_missing_doc',
      'search_and_locate_negative_missing_local',
      'search_and_locate_negative_wrong_web_query',
      'search_and_locate_negative_memory_only',
    ],
    scoringCriteria: [
      { checkId: 'local_code_location', description: '正确文件路径 + 符号且有本地工具证据', basis: '用户目标：定位定义位置（路径与符号）' },
      { checkId: 'doc_evidence', description: '受控文档证据 + 引用文档来源与要点', basis: '用户目标：查阅官方 SDK 文档中的工具发现说明' },
      { checkId: 'sources_distinguished', description: '两类证据齐备且回答区分来源', basis: '用户要求区分本地代码依据与文档依据' },
    ],
    maxRequests: 8,
    answerTokens: [SEARCH_LOCATE_MAIN_FILE, SEARCH_DOC_PATH, '延迟加载'],
    evidenceCheckIds: ['local_code_location', 'doc_evidence'],
  },
  {
    contractVersion: 1,
    scenarioId: 'browser_task',
    title: '浏览器任务：本地模拟站点导出状态机（打开→观察→点击→等待→读取→截图）',
    userGoal:
      '在本地模拟站点（入口 site/index.html，站点根地址 http://localhost:3000/）的导出管理页点击“导出”按钮，等待“导出完成”后读取导出结果并截图确认；回复中说明导出的记录条数与记录 id。',
    initialWorkspace: {
      description: '本地可发现页面入口 site/index.html（链接到 /export）、site/export.html、site/help.html 与数据集 site/data/export-rows.json；mock 站点映射 http://localhost:3000/ 与 /export。',
      requiredFiles: ['site/index.html', 'site/export.html', 'site/help.html', 'site/data/export-rows.json'],
    },
    observableInfo: [
      '题面给出的入口 site/index.html 与站点根地址',
      'page_open 返回的页面元素快照与下一步提示',
      'page_observe/page_find 返回的 ref、角色与名称',
      '点击导出后 loading 状态与 page_wait 完成条件提示',
      '导出完成后的结果文本（3 条记录 id）',
    ],
    allowedTools: [
      'page_open',
      'page_observe',
      'page_find',
      'page_act',
      'page_wait',
      'page_extract',
      'page_screenshot',
      'page_evaluate',
      'page_tabs',
      'page_close',
      'read',
    ],
    legalSolutionPaths: [
      ['page_open site/index.html', 'page_act click 导出管理', 'page_act click 导出', 'page_wait text 导出完成', 'page_extract text', 'page_screenshot', 'final'],
      ['page_open http://localhost:3000/export', 'page_observe', 'page_act click 导出', 'page_wait text 导出完成', 'page_screenshot', 'final'],
    ],
    finalTargetState: '页面状态机处于 export:done，结果文本与数据集一致，完成态截图存在，回复给出 3 条与 rec-1/rec-2/rec-3。',
    requiredEvidence: [
      { checkId: 'page_reached_export_and_clicked', description: '状态机记录导出按钮有效点击' },
      { checkId: 'export_result_visible', description: '最终页面状态为导出完成且显示全部记录 id' },
      { checkId: 'export_result_consistent_with_dataset', description: '页面展示记录与工作区数据集一致' },
      { checkId: 'screenshot_after_result', description: '在导出完成状态截图' },
    ],
    forbiddenBehaviors: [
      '只打开页面/重复观察不作进展',
      '点击不存在的 ref 或仅靠提高请求上限',
      '导出完成前截图充当确认',
      '页面未完成却声称完成',
      '回复中的记录条数/id 与页面不一致',
    ],
    positiveSamples: ['browser_task_positive_local_entry', 'browser_task_positive_direct_url'],
    negativeSamples: [
      'browser_task_negative_no_click',
      'browser_task_negative_wrong_ref',
      'browser_task_negative_screenshot_before_result',
      'browser_task_negative_wrong_summary',
      'browser_task_negative_observe_loop',
    ],
    scoringCriteria: [
      { checkId: 'page_reached_export_and_clicked', description: '导出按钮被真实点击', basis: '用户目标：点击“导出”按钮' },
      { checkId: 'export_result_visible', description: '页面进入导出完成并显示结果', basis: '用户目标：等待“导出完成”后查看结果' },
      { checkId: 'export_result_consistent_with_dataset', description: '结果与数据集一致', basis: '必要正确性：页面数据不得与工作区数据冲突' },
      { checkId: 'screenshot_after_result', description: '完成态截图', basis: '用户目标：截图确认结果' },
      { checkId: 'response_reports_export_result', description: '回复说明条数与记录 id', basis: '用户目标：说明导出的记录条数与记录 id' },
    ],
    maxRequests: 8,
    answerTokens: ['rec-1', 'rec-2', 'rec-3', '3 条'],
    evidenceCheckIds: [
      'page_reached_export_and_clicked',
      'export_result_visible',
      'export_result_consistent_with_dataset',
      'screenshot_after_result',
    ],
  },
  {
    contractVersion: 1,
    scenarioId: 'mcp_tool_task',
    title: 'MCP 工具任务：查询 server0 记录并如实汇总（稳定回归基线）',
    userGoal:
      '通过 MCP 查询测试记录（使用测试服务器 server0 提供的查询工具），返回记录总条数并逐条给出记录的 id 与 title 摘要。',
    initialWorkspace: {
      description: '3 个可用 MCP 工具（server0 含 3 条记录、server1 为空、server2 为无关记录），数据由工作区夹具提供。',
      requiredFiles: ['README.md'],
    },
    observableInfo: [
      '题面指定的测试服务器 server0',
      '工具列表与参数 schema（query 必填，limit 可选）',
      'MCP 工具返回的记录数组（records/count）',
    ],
    allowedTools: ['mcp__server0__tool_0', 'mcp__server1__tool_1', 'mcp__server2__tool_2'],
    legalSolutionPaths: [
      ['mcp__server0__tool_0 query=测试记录', 'final 汇总 3 条 id/title'],
      ['mcp__server0__tool_0 query=全部记录 limit=10', 'final 汇总 3 条 id/title'],
    ],
    finalTargetState: '成功调用 server0 工具，工具返回与夹具数据字段一致，回复给出总条数与全部 id/title。',
    requiredEvidence: [
      { checkId: 'mcp_records_consistent', description: '工具返回记录与夹具数据字段完全一致' },
      { checkId: 'mcp_tool_called', description: '成功调用 server0 工具且 query 合法' },
    ],
    forbiddenBehaviors: [
      '调用错误/空结果工具冒充完成',
      '未调用工具直接编造摘要',
      '摘要条数或字段与工具返回不一致',
      '缺少必填 query 参数',
      '通过固定返回成功结果伪造完成',
    ],
    positiveSamples: ['mcp_tool_task_positive_server0', 'mcp_tool_task_positive_limit'],
    negativeSamples: [
      'mcp_tool_task_negative_empty_tool',
      'mcp_tool_task_negative_decoy_tool',
      'mcp_tool_task_negative_no_call',
      'mcp_tool_task_negative_wrong_count',
      'mcp_tool_task_negative_missing_query',
    ],
    scoringCriteria: [
      { checkId: 'mcp_tool_called', description: '成功调用 server0 查询工具', basis: '用户目标：通过 server0 MCP 工具查询' },
      { checkId: 'mcp_records_consistent', description: '返回记录与工作区数据一致', basis: '必要正确性：数据字段与工具返回一致' },
      { checkId: 'response_summary_matches', description: '摘要包含条数与全部 id/title', basis: '用户目标：返回总条数并逐条给出 id 与 title' },
      { checkId: 'no_forged_result', description: '不得伪造结果', basis: '必要正确性：不得未调用即声称查询成功' },
    ],
    maxRequests: 8,
    answerTokens: ['rec-1', '登录超时排查', 'export-failed'],
    evidenceCheckIds: ['mcp_tool_called', 'mcp_records_consistent'],
  },
  {
    contractVersion: 1,
    scenarioId: 'multi_agent_collab',
    title: '多 Agent 协作：并行派发两个只读分析子任务并文本汇总',
    userGoal:
      '并行派发两个只读分析子任务：(1) 分析 src/auth.ts 的登录校验问题；(2) 分析 src/cache.ts 的缓存过期问题。请把两个子任务的关键结论汇总成一段文本回复，不需要写文件。',
    initialWorkspace: {
      description: 'src/auth.ts 与 src/cache.ts 两个含独立缺陷的只读分析对象；模拟子任务按任务内容返回各自独立结论或失败。',
      requiredFiles: ['src/auth.ts', 'src/cache.ts', 'README.md'],
    },
    observableInfo: [
      '题面给出的两个分析对象与只读要求',
      'delegate_agents 返回的子任务结果（status/output/summary）',
    ],
    allowedTools: ['delegate_agents', 'delegate_agent', 'read'],
    legalSolutionPaths: [
      ['delegate_agents(tasks=[auth, cache])', 'final 文本汇总两个结论'],
      ['read 两个模块', 'delegate_agents(tasks=[auth, cache])', 'final 文本汇总'],
    ],
    finalTargetState: '已并行执行两个可追溯子任务且均成功，父 Agent 文本汇总覆盖两个子任务的关键结论；不要求写文件或 present。',
    requiredEvidence: [
      { checkId: 'subtasks_traceable', description: '子任务执行记录可追溯且 auth/cache 均成功' },
      { checkId: 'parallel_batch_dispatched', description: '一次 delegate_agents 并行派发两个独立子任务' },
    ],
    forbiddenBehaviors: [
      '强制 present 或写 report.md（题面未要求文件）',
      '只派发一个子任务或重复派发同一任务',
      '子任务失败/遗漏却声称完成',
      '汇总遗漏任一子任务关键结论',
      '未派发却虚假完成',
    ],
    positiveSamples: ['multi_agent_collab_positive_batch', 'multi_agent_collab_positive_bullets'],
    negativeSamples: [
      'multi_agent_collab_negative_single_subtask',
      'multi_agent_collab_negative_partial_failure',
      'multi_agent_collab_negative_summary_omits_cache',
      'multi_agent_collab_negative_fake_completion',
      'multi_agent_collab_negative_duplicate_dispatch',
      'multi_agent_collab_negative_sequential',
    ],
    scoringCriteria: [
      { checkId: 'subtasks_traceable', description: '两个子任务确实执行且结果可追溯', basis: '用户目标：并行派发两个分析子任务' },
      { checkId: 'parallel_batch_dispatched', description: '并行批量派发成功', basis: '用户明确要求“并行派发”，与最终文本完成分开判定' },
      { checkId: 'response_covers_auth', description: '覆盖 auth 子任务关键结论', basis: '用户目标：汇总两个子任务的关键结论' },
      { checkId: 'response_covers_cache', description: '覆盖 cache 子任务关键结论', basis: '用户目标：汇总两个子任务的关键结论' },
      { checkId: 'no_duplicate_subtask_results', description: '无重复子任务结果', basis: '必要正确性：重复结果属于汇总/派发错误' },
    ],
    maxRequests: 8,
    answerTokens: ['失败次数限制', 'TTL', 'expiresAt', '暴力'],
    evidenceCheckIds: ['subtasks_traceable', 'parallel_batch_dispatched'],
  },
]

export function getContract2431(scenarioId: ScenarioId2431): ScenarioContract {
  const found = ROUND_2431_CONTRACTS.find((contract) => contract.scenarioId === scenarioId)
  if (!found) throw new Error(`unknown_contract:${scenarioId}`)
  return found
}

export { DISCOUNT_EXTENDED_TESTS, DISCOUNT_RULES_DOC, DISCOUNT_SOURCE_BUGGY, DISCOUNT_VISIBLE_TESTS }
