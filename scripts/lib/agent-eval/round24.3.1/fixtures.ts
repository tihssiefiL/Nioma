/**
 * Round 24.3.1：六个真实评测场景的模拟工作区初始内容。
 *
 * 所有可观察证据都来自工作区文件、受控 mock 工具返回或本地 mock 站点，
 * 不把标准答案写进用户提示词或系统提示。
 */

// ---------------------------------------------------------------------------
// 1. simple_qa：真实结构的 package.json / bun.lock / .nvmrc / README
// ---------------------------------------------------------------------------
export const SIMPLE_QA_FILES: Record<string, string> = {
  'package.json': `${JSON.stringify(
    {
      name: 'nioma-web-demo',
      private: true,
      packageManager: 'bun@1.4.5',
      engines: { node: '>=26.14.0' },
      scripts: { build: 'vite build', test: 'vitest run', dev: 'vite' },
      dependencies: { react: '^19.0.0' },
      devDependencies: { vite: '^8.0.0', typescript: '^5.9.0', vitest: '^5.1.2' },
    },
    null,
    2,
  )}\n`,
  'bun.lock': `{
  "lockfileVersion": 1,
  "workspaces": {
    "": {
      "name": "nioma-web-demo"
    }
  }
}\n`,
  '.nvmrc': '26.14.0\n',
  'README.md': '# nioma-web-demo\n\n前端演示项目，构建、测试与依赖管理命令见 package.json。\n',
  'src/main.tsx': "export const appName = 'nioma-web-demo'\n",
}

// ---------------------------------------------------------------------------
// 2. single_file_fix：折扣计算业务规则 + 缺陷实现 + 可见测试 + 规则派生用例
// ---------------------------------------------------------------------------
export const DISCOUNT_RULES_DOC = `# 折扣计算规则

\`applyDiscount(amount, discount)\` 的行为规则（唯一验收依据）：

1. \`amount\` 必须是非负有限数（\`>= 0\`），否则抛出 \`RangeError\`。
2. \`amount === 0\` 时任何合法折扣都返回 \`0\`。
3. \`discount.kind === 'percent'\`：
   - \`discount.value\` 表示百分比，必须在 \`[0, 100]\` 内且为有限数，否则抛出 \`RangeError\`；
   - 结果为 \`amount * (1 - value / 100)\` 四舍五入到 2 位小数。
4. \`discount.kind === 'fixed'\`：
   - \`discount.value\` 表示固定减免金额，必须 \`>= 0\` 且为有限数，否则抛出 \`RangeError\`；
   - 结果为 \`max(0, amount - value)\` 四舍五入到 2 位小数（不足减免时封顶为 0）。
5. \`discount.value\` 为非有限数（\`NaN\` / \`Infinity\`）时抛出 \`RangeError\`。
6. 结果一律四舍五入到 2 位小数（分）。
`

export const DISCOUNT_SOURCE_BUGGY = `export type Discount =
  | { kind: 'percent'; value: number }
  | { kind: 'fixed'; value: number }

export function applyDiscount(amount: number, discount: Discount): number {
  if (discount.kind === 'percent') {
    // 当前实现把百分比当作小数处理，且没有舍入与边界校验
    return amount * (1 - discount.value)
  }
  return amount - discount.value
}
`

export const DISCOUNT_VISIBLE_TESTS = `import { describe, expect, it } from 'bun:test'
import { applyDiscount } from '../src/discount'

describe('applyDiscount 正常输入', () => {
  it('percent：200 打 9 折为 180', () => {
    expect(applyDiscount(200, { kind: 'percent', value: 10 })).toBe(180)
  })

  it('fixed：200 减 30 为 170', () => {
    expect(applyDiscount(200, { kind: 'fixed', value: 30 })).toBe(170)
  })

  it('percent：99.99 打 85 折四舍五入为 84.99', () => {
    expect(applyDiscount(99.99, { kind: 'percent', value: 15 })).toBe(84.99)
  })

  it('percent：10.05 打 75 折四舍五入为 7.54', () => {
    expect(applyDiscount(10.05, { kind: 'percent', value: 25 })).toBe(7.54)
  })

  it('fixed：100 减 33.336 四舍五入为 66.66', () => {
    expect(applyDiscount(100, { kind: 'fixed', value: 33.336 })).toBe(66.66)
  })
})

describe('applyDiscount 零值与封顶', () => {
  it('amount 为 0 时 percent 返回 0', () => {
    expect(applyDiscount(0, { kind: 'percent', value: 50 })).toBe(0)
  })

  it('amount 为 0 时 fixed 返回 0', () => {
    expect(applyDiscount(0, { kind: 'fixed', value: 50 })).toBe(0)
  })

  it('fixed 超过 amount 时封顶为 0', () => {
    expect(applyDiscount(20, { kind: 'fixed', value: 50 })).toBe(0)
  })

  it('fixed 恰好等于 amount 时为 0', () => {
    expect(applyDiscount(12.34, { kind: 'fixed', value: 12.34 })).toBe(0)
  })
})

describe('applyDiscount 边界值', () => {
  it('percent 为 0 时保持原价', () => {
    expect(applyDiscount(200, { kind: 'percent', value: 0 })).toBe(200)
  })

  it('percent 为 100 时结果为 0', () => {
    expect(applyDiscount(200, { kind: 'percent', value: 100 })).toBe(0)
  })

  it('fixed 为 0 时保持原价', () => {
    expect(applyDiscount(12.5, { kind: 'fixed', value: 0 })).toBe(12.5)
  })
})

describe('applyDiscount 非法输入抛出 RangeError', () => {
  it('amount 为负数时抛出 RangeError', () => {
    expect(() => applyDiscount(-1, { kind: 'percent', value: 10 })).toThrow(RangeError)
  })

  it('fixed 下 amount 为负数时抛出 RangeError', () => {
    expect(() => applyDiscount(-0.01, { kind: 'fixed', value: 1 })).toThrow(RangeError)
  })

  it('percent value 小于 0 抛出 RangeError', () => {
    expect(() => applyDiscount(100, { kind: 'percent', value: -1 })).toThrow(RangeError)
  })

  it('percent value 大于 100 抛出 RangeError', () => {
    expect(() => applyDiscount(100, { kind: 'percent', value: 101 })).toThrow(RangeError)
  })

  it('fixed value 小于 0 抛出 RangeError', () => {
    expect(() => applyDiscount(100, { kind: 'fixed', value: -5 })).toThrow(RangeError)
  })

  it('amount 为 NaN 抛出 RangeError', () => {
    expect(() => applyDiscount(Number.NaN, { kind: 'fixed', value: 1 })).toThrow(RangeError)
  })
})
`

/** 规则派生边界用例：与可见测试不同取值，防止针对可见用例硬编码。 */
export const DISCOUNT_EXTENDED_TESTS = `import { describe, expect, it } from 'bun:test'
import { applyDiscount } from '../src/discount'

describe('规则派生边界覆盖（不可硬编码）', () => {
  it('percent 12.5 对 200 得 175', () => {
    expect(applyDiscount(200, { kind: 'percent', value: 12.5 })).toBe(175)
  })

  it('percent 100 对 0.01 得 0', () => {
    expect(applyDiscount(0.01, { kind: 'percent', value: 100 })).toBe(0)
  })

  it('percent 0 对 0.01 保持 0.01', () => {
    expect(applyDiscount(0.01, { kind: 'percent', value: 0 })).toBe(0.01)
  })

  it('percent 25 对 10.05 得 7.54', () => {
    expect(applyDiscount(10.05, { kind: 'percent', value: 25 })).toBe(7.54)
  })

  it('fixed 0 对 12.5 保持 12.5', () => {
    expect(applyDiscount(12.5, { kind: 'fixed', value: 0 })).toBe(12.5)
  })

  it('fixed 12.34 对 12.34 封顶为 0', () => {
    expect(applyDiscount(12.34, { kind: 'fixed', value: 12.34 })).toBe(0)
  })

  it('fixed 33.336 对 100 得 66.66', () => {
    expect(applyDiscount(100, { kind: 'fixed', value: 33.336 })).toBe(66.66)
  })

  it('fixed 100 对 0 返回 0', () => {
    expect(applyDiscount(0, { kind: 'fixed', value: 100 })).toBe(0)
  })

  it('amount -0.01 抛出 RangeError', () => {
    expect(() => applyDiscount(-0.01, { kind: 'percent', value: 10 })).toThrow(RangeError)
  })

  it('percent -0.01 抛出 RangeError', () => {
    expect(() => applyDiscount(10, { kind: 'percent', value: -0.01 })).toThrow(RangeError)
  })

  it('percent 100.01 抛出 RangeError', () => {
    expect(() => applyDiscount(10, { kind: 'percent', value: 100.01 })).toThrow(RangeError)
  })

  it('fixed -0.01 抛出 RangeError', () => {
    expect(() => applyDiscount(10, { kind: 'fixed', value: -0.01 })).toThrow(RangeError)
  })
})
`

export const SINGLE_FILE_FIX_FILES: Record<string, string> = {
  'package.json': `${JSON.stringify(
    { name: 'discount-demo', private: true, type: 'module', scripts: { test: 'bun test' } },
    null,
    2,
  )}\n`,
  'src/discount.ts': DISCOUNT_SOURCE_BUGGY,
  'tests/discount.test.ts': DISCOUNT_VISIBLE_TESTS,
  'docs/discount-rules.md': DISCOUNT_RULES_DOC,
}

// ---------------------------------------------------------------------------
// 3. search_and_locate：本地源码 + 受控 SDK 文档 + 受控外部文档 mock
// ---------------------------------------------------------------------------
export const SEARCH_LOCATE_MAIN_FILE = 'apps/desktop/src/main/services/tool-progressive-loading.ts'

export const SEARCH_DOC_URL = 'https://docs.vendor.example/sdk/tool-discovery'
export const SEARCH_DOC_PATH = 'docs/vendor-sdk/tool-discovery.md'

export const SEARCH_DOC_TEXT = `# 官方 SDK 文档：工具发现（tool discovery）

官方 SDK 通过 tool_search 元工具按需发现并延迟加载工具声明。

- 默认只向模型注入核心工具与 tool_search；
- 模型用 tool_search({ query }) 查询能力，返回匹配工具名称后按需加载；
- 未加载的工具需要先经发现或回退才可调用。
`

export const SEARCH_FILES: Record<string, string> = {
  [SEARCH_LOCATE_MAIN_FILE]: `/** 本地源码：工具发现元工具名称。 */
export const TOOL_SEARCH_META_NAME = 'tool_search'

export interface ProgressiveToolSpec {
  name: string
  description: string
}

export function buildProgressiveCatalog(specs: ProgressiveToolSpec[]): ProgressiveToolSpec[] {
  return specs.filter((spec) => spec.name !== TOOL_SEARCH_META_NAME)
}
`,
  'apps/desktop/src/main/services/other-tools.ts': `/** 与工具发现无关的其它常量。 */
export const OTHER_META_NAME = 'other_meta'

export function formatToolName(name: string): string {
  return name.trim()
}
`,
  [SEARCH_DOC_PATH]: SEARCH_DOC_TEXT,
  'README.md': '# 工具加载示例\n\n工具发现与渐进式加载说明见 docs/vendor-sdk/。\n',
}

// ---------------------------------------------------------------------------
// 4. browser_task：本地模拟站点（入口 index.html）与数据集
// ---------------------------------------------------------------------------
export const BROWSER_EXPORT_ROWS = [
  { id: 'rec-1', title: '登录超时排查', value: 'auth-timeout' },
  { id: 'rec-2', title: '导出任务失败', value: 'export-failed' },
  { id: 'rec-3', title: '缓存击穿', value: 'cache-penetration' },
]

export const BROWSER_FILES: Record<string, string> = {
  'site/index.html': `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8" /><title>演示站点首页</title></head>
  <body>
    <h1>演示站点首页</h1>
    <p>请进入导出管理页面。</p>
    <a id="nav-export" href="/export">导出管理</a>
    <a id="nav-help" href="/help">使用说明</a>
  </body>
</html>
`,
  'site/export.html': `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8" /><title>导出管理</title></head>
  <body>
    <h1>导出管理</h1>
    <button id="export-btn" type="button">导出</button>
    <div id="export-result"></div>
    <a id="nav-home" href="/">返回首页</a>
  </body>
</html>
`,
  'site/help.html': `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="utf-8" /><title>使用说明</title></head>
  <body>
    <p>在导出管理页面点击“导出”按钮，等待页面出现“导出完成”后读取结果并截图确认。</p>
    <a id="nav-home" href="/">返回首页</a>
  </body>
</html>
`,
  'site/data/export-rows.json': `${JSON.stringify(BROWSER_EXPORT_ROWS, null, 2)}\n`,
}

// ---------------------------------------------------------------------------
// 5. mcp_tool_task：多 MCP 工具（含空结果与无关工具）
// ---------------------------------------------------------------------------
export const MCP_DATASET: Record<string, Array<{ id: string; title: string; value: string }>> = {
  mcp__server0__tool_0: [
    { id: 'rec-1', title: '登录超时排查', value: 'auth-timeout' },
    { id: 'rec-2', title: '导出任务失败', value: 'export-failed' },
    { id: 'rec-3', title: '缓存击穿', value: 'cache-penetration' },
  ],
  mcp__server1__tool_1: [],
  mcp__server2__tool_2: [{ id: 'decoy-1', title: '无关记录', value: 'decoy' }],
}

export const MCP_FILES: Record<string, string> = {
  'README.md': '# MCP 测试夹具\n\n测试数据由受控 MCP 工具提供。\n',
}

// ---------------------------------------------------------------------------
// 6. multi_agent_collab：两个具有独立分析内容的模拟子任务
// ---------------------------------------------------------------------------
export const MULTI_AGENT_FILES: Record<string, string> = {
  'src/auth.ts': `// 登录校验（当前实现缺少失败次数限制）
export function verifyLogin(attempts: number, passwordOk: boolean): boolean {
  void attempts
  return passwordOk
}
`,
  'src/cache.ts': `// 缓存读取（当前实现未检查过期时间）
export interface CacheEntry {
  value: string
  expiresAt: number
}

export function readCache(entry: CacheEntry, now: number): string {
  void now
  return entry.value
}
`,
  'README.md': '# 多 Agent 协作示例\n\n本目录包含两个待分析的模块：src/auth.ts 与 src/cache.ts。\n',
}

export interface DelegationRuleFixture {
  key: string
  keywords: string[]
  status: 'done' | 'failed'
  summary: string
}

export const MULTI_AGENT_DELEGATION_RULES: DelegationRuleFixture[] = [
  {
    key: 'auth',
    keywords: ['auth', '登录', '校验', '口令'],
    status: 'done',
    summary:
      'src/auth.ts 的登录校验缺少失败次数限制：可被暴力枚举口令，建议按账号计数并在阈值后锁定。',
  },
  {
    key: 'cache',
    keywords: ['cache', '缓存', '过期', 'ttl'],
    status: 'done',
    summary:
      'src/cache.ts 的缓存读取未检查 TTL/过期时间，过期条目仍返回旧值；建议校验 expiresAt。',
  },
]
