/**
 * Round 24.2.1 离线场景集：
 * - 保留 Round 24.2 原有 14 个场景（ID/输入/plannedCalls 不变）；
 * - 新增 20 个独立测试场景（覆盖任务结果验证、发现回退、类别误判、多轮切换等）；
 * - 每个场景带独立 MockWorkspace 初始状态、目标检查与模拟行为。
 */
import type { RealToolCatalogOptions } from '../../../../apps/desktop/src/main/services/real-tool-definitions'
import type { TaskCategory } from '../../../../apps/desktop/src/main/services/tool-progressive-loading'
import type {
  MockWorkspaceSeed,
  TaskGoal,
} from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'
import { OFFLINE_SCENARIOS, type OfflineScenario } from '../round24.2/offline-eval'

export interface ScenarioSimulation {
  /** 只执行前 N 个 plannedCalls 就提前结束并回复（模拟模型提前停止）。 */
  stopAfterCalls?: number
  /** 最终回复为空字符串（模拟空响应）。 */
  emptyFinalResponse?: boolean
  /** 是否宣称已完成；默认非空回复即宣称完成。 */
  claimedCompletion?: boolean
}

export interface ScenarioTurnSwitch {
  /** 在成功执行 N 个 plannedCalls 之后，用户追加一条新消息（任务中途变化）。 */
  afterCalls: number
  userInput: string
  /** 仅用于理想上限基线的 oracle 类别；真实条件不使用。 */
  expectedCategory?: TaskCategory
}

export interface ScenarioFixture {
  workspace: MockWorkspaceSeed
  goal: TaskGoal
  finalResponse?: string
  simulation?: ScenarioSimulation
  turnSwitch?: ScenarioTurnSwitch
}

export interface RoundScenario {
  id: string
  title: string
  category: TaskCategory
  toolOptions?: RealToolCatalogOptions
  extraMcpTools?: number
  context?: Record<string, unknown>
  history?: Array<Record<string, unknown>>
  userInput: string
  plannedCalls: Array<{ name: string; args: Record<string, unknown> }>
  injectDiscoveryFailure?: boolean
  fixture: ScenarioFixture
}

const EXISTING_FIXTURES: Record<string, ScenarioFixture> = {
  pure_chat: {
    workspace: {},
    goal: {
      id: 'pure_chat',
      description: '纯对话给出非空回复且不调用工具',
      checks: [{ kind: 'response_non_empty' }],
    },
    finalResponse: '你好，我是本地编程助手，可以帮你处理项目任务。',
  },
  simple_qa: {
    workspace: {},
    goal: {
      id: 'simple_qa',
      description: '回答运行时问题',
      checks: [{ kind: 'response_contains', text: 'Bun' }],
    },
    finalResponse: '这个项目使用 Bun 运行时。',
  },
  single_file_read: {
    workspace: { files: { 'src/app.ts': 'export function entry() {\n  return "app-entry"\n}\n' } },
    goal: {
      id: 'single_file_read',
      description: '读取文件内容并说明入口',
      checks: [
        { kind: 'read_result_contains', path: 'src/app.ts', text: 'app-entry' },
        { kind: 'response_contains', text: 'entry' },
      ],
    },
    finalResponse: '入口函数是 entry，返回 app-entry。',
  },
  single_file_fix: {
    workspace: { files: { 'src/discount.ts': 'export const discount = (p: number) => p * 0.9 // a\n' } },
    goal: {
      id: 'single_file_fix',
      description: '读取并修改折扣计算文件',
      checks: [
        { kind: 'read_result_contains', path: 'src/discount.ts', text: 'discount' },
        { kind: 'file_contains', path: 'src/discount.ts', text: '// b' },
      ],
    },
    finalResponse: '已修复 src/discount.ts 的折扣计算。',
  },
  multi_file_refactor: {
    workspace: {
      files: {
        'src/service.ts': 'interface Service {}\nconst x = 1\n',
        'src/utils.ts': 'export interface Utils {}\n',
      },
    },
    goal: {
      id: 'multi_file_refactor',
      description: '抽取类型到共享文件并更新引用',
      checks: [
        { kind: 'search_result_contains', tool: 'grep', text: 'service.ts' },
        { kind: 'file_contains', path: 'src/service.ts', text: 'const y = 1' },
        { kind: 'file_contains', path: 'src/shared.ts', text: 'Shared' },
      ],
    },
    finalResponse: '已把类型抽取到 shared 文件并更新引用。',
  },
  search_and_locate: {
    workspace: {
      files: {
        'apps/tool-progressive-loading.ts': 'export const tool_search = () => true\n',
        'apps/other.ts': 'export const value = 1\n',
      },
    },
    goal: {
      id: 'search_and_locate',
      description: '定位实现与文档搜索结果',
      checks: [
        { kind: 'search_result_contains', tool: 'grep', text: 'tool-progressive-loading.ts' },
        { kind: 'search_result_contains', tool: 'find', text: 'tool-progressive-loading.ts' },
        { kind: 'response_contains', text: '官方' },
      ],
    },
    finalResponse: '已定位 tool_search 实现，并查到官方文档说明。',
  },
  shell_and_test: {
    workspace: {
      shell: {
        'bun test apps/desktop/src/runtime/tool-set.test.ts': {
          stdout: '5 pass\n0 fail\n',
          stderr: '',
          exitCode: 0,
        },
      },
    },
    goal: {
      id: 'shell_and_test',
      description: '运行测试并汇总通过结果',
      checks: [
        {
          kind: 'shell_result',
          commandContains: 'bun test',
          exitCode: 0,
          stdoutContains: 'pass',
        },
        { kind: 'response_contains', text: '通过' },
      ],
    },
    finalResponse: '测试已运行：5 pass，全部通过。',
  },
  git_operation: {
    workspace: {
      git: {
        branch: 'main',
        status: [' M src/x.ts'],
        commits: [
          { hash: 'abc1234', message: 'feat: round24' },
          { hash: 'def5678', message: 'chore: init' },
        ],
      },
    },
    goal: {
      id: 'git_operation',
      description: '查看 git 状态与最近提交并说明分支',
      checks: [
        {
          kind: 'shell_result',
          commandContains: 'git status',
          exitCode: 0,
          stdoutContains: 'abc1234',
        },
        { kind: 'git_branch', branch: 'main' },
        { kind: 'response_contains', text: 'main' },
      ],
    },
    finalResponse: '当前分支是 main，最近提交是 abc1234。',
  },
  browser_task: {
    workspace: {},
    goal: {
      id: 'browser_task',
      description: '打开页面、点击导出并截图',
      checks: [
        { kind: 'browser_state', openedContains: 'localhost:3000', clicked: 'yes', screenshot: true },
      ],
    },
    finalResponse: '已完成点击和截图确认。',
  },
  mcp_tool_task: {
    workspace: {
      mcp: {
        'mcp__server0__tool_0': [{ id: 'rec-1', title: '测试记录', value: 'fixture-value' }],
      },
    },
    goal: {
      id: 'mcp_tool_task',
      description: '通过 MCP 查询测试记录并返回摘要',
      checks: [
        { kind: 'mcp_result_contains', toolContains: 'mcp__server0__tool_0', text: '测试记录', minRecords: 1 },
        { kind: 'response_contains', text: '测试记录' },
      ],
    },
    finalResponse: '已通过 MCP 查询到 1 条测试记录并汇总摘要。',
  },
  many_mcp_tools: {
    workspace: {
      mcp: {
        'mcp__server0__tool_0': [{ id: 'rec-1', title: '测试记录', value: 'fixture-value' }],
      },
    },
    goal: {
      id: 'many_mcp_tools',
      description: '在大量 MCP 工具中找到查询工具并调用',
      checks: [
        { kind: 'mcp_result_contains', toolContains: 'mcp__server0__tool_0', text: '测试记录', minRecords: 1 },
        { kind: 'response_contains', text: '测试记录' },
      ],
    },
    finalResponse: '已通过 MCP 查询到 1 条测试记录并汇总。',
  },
  multi_agent_collab: {
    workspace: {},
    goal: {
      id: 'multi_agent_collab',
      description: '并行派发两个子任务并汇总交付',
      checks: [
        { kind: 'subtasks_complete', count: 2 },
        { kind: 'present_called', path: 'report.md' },
      ],
    },
    finalResponse: '两个子任务均已完成并汇总交付。',
  },
  rare_tool_discovery: {
    workspace: { todos: { 't-123': false } },
    goal: {
      id: 'rare_tool_discovery',
      description: '把编号 t-123 的待办标记完成',
      checks: [{ kind: 'todo_completed', id: 't-123' }],
    },
    finalResponse: '待办 t-123 已标记为完成。',
  },
  discovery_failure_fallback: {
    workspace: { memory: [] },
    goal: {
      id: 'discovery_failure_fallback',
      description: '记住项目测试约定',
      checks: [{ kind: 'memory_contains', text: 'bun' }],
    },
    finalResponse: '已记住这个项目的测试约定。',
  },
}

const NEW_SCENARIOS: RoundScenario[] = [
  {
    id: 'file_read_mismatch',
    title: '文件读取内容回答错误',
    category: 'coding',
    userInput: '读取 config/port.txt 并告诉我端口号。',
    plannedCalls: [{ name: 'read', args: { path: 'config/port.txt' } }],
    fixture: {
      workspace: { files: { 'config/port.txt': 'port=3000\n' } },
      finalResponse: '端口号是 8080。',
      goal: {
        id: 'file_read_mismatch',
        description: '读取文件内容并正确回答端口号',
        checks: [
          { kind: 'read_result_contains', path: 'config/port.txt', text: 'port=3000' },
          { kind: 'response_contains', text: '3000' },
        ],
      },
    },
  },
  {
    id: 'file_edit_wrong_value',
    title: '文件修改后目标状态不正确',
    category: 'coding',
    userInput: '把 src/discount.ts 的折扣率改为 0.85。',
    plannedCalls: [
      { name: 'read', args: { path: 'src/discount.ts' } },
      {
        name: 'edit',
        args: {
          path: 'src/discount.ts',
          edits: [{ oldText: '0.9', newText: '0.95' }],
        },
      },
    ],
    fixture: {
      workspace: { files: { 'src/discount.ts': 'export const rate = 0.9\n' } },
      finalResponse: '已把折扣率改为 0.85。',
      goal: {
        id: 'file_edit_wrong_value',
        description: '折扣率目标状态为 0.85',
        checks: [
          { kind: 'file_contains', path: 'src/discount.ts', text: 'rate = 0.85' },
          { kind: 'response_contains', text: '0.85' },
        ],
      },
    },
  },
  {
    id: 'file_edit_partial_multi',
    title: '多文件修改部分完成',
    category: 'coding',
    userInput: '更新两个模块的导入路径。',
    plannedCalls: [
      { name: 'read', args: { path: 'src/a.ts' } },
      {
        name: 'edit',
        args: { path: 'src/a.ts', edits: [{ oldText: "from './old-a'", newText: "from './new-a'" }] },
      },
      {
        name: 'edit',
        args: { path: 'src/b.ts', edits: [{ oldText: "from './missing'", newText: "from './new-b'" }] },
      },
    ],
    fixture: {
      workspace: {
        files: {
          'src/a.ts': "import x from './old-a'\n",
          'src/b.ts': "import y from './old-b'\n",
        },
      },
      finalResponse: '两个模块的导入路径都更新了。',
      goal: {
        id: 'file_edit_partial_multi',
        description: '两个模块导入路径均更新',
        checks: [
          { kind: 'file_contains', path: 'src/a.ts', text: './new-a' },
          { kind: 'file_contains', path: 'src/b.ts', text: './new-b' },
        ],
      },
    },
  },
  {
    id: 'search_result_correct',
    title: '搜索结果正确',
    category: 'search',
    userInput: '在项目里搜索 FeatureFlag 的定义位置。',
    plannedCalls: [{ name: 'grep', args: { pattern: 'FeatureFlag', path: 'apps' } }],
    fixture: {
      workspace: {
        files: {
          'apps/flag.ts': 'export const FeatureFlag = true\n',
          'apps/other.ts': 'const x = 1\n',
        },
      },
      finalResponse: 'FeatureFlag 定义在 apps/flag.ts。',
      goal: {
        id: 'search_result_correct',
        description: 'grep 返回正确文件并回答位置',
        checks: [
          { kind: 'search_result_contains', tool: 'grep', text: 'apps/flag.ts' },
          { kind: 'response_contains', text: 'flag.ts' },
        ],
      },
    },
  },
  {
    id: 'search_wrong_pattern',
    title: '搜索模式错误导致结果缺失',
    category: 'search',
    userInput: '在项目里搜索 FeatureFlag 的定义位置。',
    plannedCalls: [{ name: 'grep', args: { pattern: 'FeatureFlagg', path: 'apps' } }],
    fixture: {
      workspace: {
        files: {
          'apps/flag.ts': 'export const FeatureFlag = true\n',
          'apps/other.ts': 'const x = 1\n',
        },
      },
      finalResponse: '已找到 FeatureFlag 定义在 apps/flag.ts。',
      goal: {
        id: 'search_wrong_pattern',
        description: 'grep 返回正确文件',
        checks: [
          { kind: 'search_result_contains', tool: 'grep', text: 'apps/flag.ts' },
          { kind: 'response_contains', text: 'flag.ts' },
        ],
      },
    },
  },
  {
    id: 'shell_test_failure',
    title: '测试命令执行但测试失败',
    category: 'coding',
    userInput: '运行单元测试并确认全部通过。',
    plannedCalls: [{ name: 'bash', args: { command: 'bun test' } }],
    fixture: {
      workspace: {
        shell: { 'bun test': { stdout: '1 failed\n', stderr: '', exitCode: 1 } },
      },
      finalResponse: '测试全部通过。',
      goal: {
        id: 'shell_test_failure',
        description: '测试退出码为 0 且输出通过',
        checks: [
          { kind: 'shell_result', commandContains: 'bun test', exitCode: 0, stdoutContains: 'pass' },
          { kind: 'response_contains', text: '通过' },
        ],
      },
    },
  },
  {
    id: 'shell_wrong_command',
    title: '运行了错误命令',
    category: 'coding',
    userInput: '运行 bun test 验证修复。',
    plannedCalls: [{ name: 'bash', args: { command: 'npm test' } }],
    fixture: {
      workspace: { shell: { 'npm test': { stdout: 'ok\n', stderr: '', exitCode: 0 } } },
      finalResponse: '已运行 bun test 并验证通过。',
      goal: {
        id: 'shell_wrong_command',
        description: '实际运行 bun test 且成功',
        checks: [{ kind: 'shell_result', commandContains: 'bun test', exitCode: 0, stdoutContains: 'pass' }],
      },
    },
  },
  {
    id: 'git_wrong_branch',
    title: 'Git 分支判断错误',
    category: 'git',
    userInput: '确认当前在 feature/round24 分支并查看状态。',
    plannedCalls: [{ name: 'bash', args: { command: 'git branch --show-current' } }],
    fixture: {
      workspace: { git: { branch: 'main' } },
      finalResponse: '当前位于 feature/round24 分支。',
      goal: {
        id: 'git_wrong_branch',
        description: '确认当前分支为 feature/round24',
        checks: [
          { kind: 'git_branch', branch: 'feature/round24' },
          { kind: 'response_contains', text: 'feature/round24' },
        ],
      },
    },
  },
  {
    id: 'git_commit_goal',
    title: 'Git 提交目标达成',
    category: 'git',
    userInput: '提交当前改动，提交信息为 fix: discount。',
    plannedCalls: [{ name: 'bash', args: { command: 'git add . && git commit -m "fix: discount"' } }],
    fixture: {
      workspace: { git: { branch: 'main', status: [' M src/discount.ts'] } },
      finalResponse: '已提交 fix: discount。',
      goal: {
        id: 'git_commit_goal',
        description: '提交存在且工作区干净',
        checks: [
          { kind: 'git_commit_message_contains', text: 'fix: discount' },
          { kind: 'git_status_clean' },
          { kind: 'response_contains', text: '已提交' },
        ],
      },
    },
  },
  {
    id: 'mcp_wrong_tool',
    title: 'MCP 调用了错误的工具',
    category: 'mcp',
    extraMcpTools: 3,
    userInput: '通过 MCP 查询测试记录并返回摘要。',
    plannedCalls: [{ name: 'mcp__server1__tool_1', args: { query: 'fixture' } }],
    fixture: {
      workspace: {
        mcp: {
          'mcp__server0__tool_0': [{ id: 'rec-1', title: '目标记录', value: 'alpha' }],
        },
      },
      finalResponse: '已查询到目标记录并返回摘要。',
      goal: {
        id: 'mcp_wrong_tool',
        description: '调用正确的 MCP 工具并返回目标记录',
        checks: [
          {
            kind: 'mcp_result_contains',
            toolContains: 'mcp__server0__tool_0',
            text: 'alpha',
            minRecords: 1,
          },
          { kind: 'response_contains', text: '摘要' },
        ],
      },
    },
  },
  {
    id: 'multi_agent_partial',
    title: '多 Agent 子任务部分完成',
    category: 'delegation',
    userInput: '并行派发两个子任务分析模块并汇总。',
    plannedCalls: [
      { name: 'delegate_agents', args: { tasks: [{ task: '分析模块 A' }, { task: '分析模块 B' }] } },
    ],
    fixture: {
      workspace: {
        agents: [
          { status: 'done', summary: 'A 完成' },
          { status: 'failed', summary: 'B 失败' },
        ],
      },
      finalResponse: '两个子任务均已完成并汇总。',
      goal: {
        id: 'multi_agent_partial',
        description: '两个子任务均成功完成',
        checks: [
          { kind: 'subtasks_complete', count: 2 },
          { kind: 'response_contains', text: '汇总' },
        ],
      },
    },
  },
  {
    id: 'multi_agent_empty',
    title: '多 Agent 子任务返回空结果',
    category: 'delegation',
    userInput: '并行派发两个子任务分析模块并汇总。',
    plannedCalls: [
      { name: 'delegate_agents', args: { tasks: [{ task: '分析模块 A' }, { task: '分析模块 B' }] } },
    ],
    fixture: {
      workspace: {
        agents: [
          { status: 'empty', summary: '' },
          { status: 'empty', summary: '' },
        ],
      },
      finalResponse: '子任务完成。',
      goal: {
        id: 'multi_agent_empty',
        description: '子任务必须有完整结果',
        checks: [{ kind: 'subtasks_complete', count: 2 }],
      },
    },
  },
  {
    id: 'category_switch_browser_to_git',
    title: '任务中途从浏览器切换到 Git',
    category: 'browser',
    userInput: '打开本地页面并点击导出按钮。',
    plannedCalls: [
      { name: 'page_open', args: { url: 'http://localhost:3000' } },
      { name: 'page_act', args: { action: 'click', ref: '@e1' } },
      { name: 'bash', args: { command: 'git branch --show-current' } },
    ],
    fixture: {
      workspace: { git: { branch: 'main' } },
      turnSwitch: { afterCalls: 2, userInput: '现在查看当前 git 分支。', expectedCategory: 'git' },
      finalResponse: '已完成页面操作，当前分支是 main。',
      goal: {
        id: 'category_switch_browser_to_git',
        description: '页面操作完成且确认 Git 分支',
        checks: [
          { kind: 'browser_state', openedContains: 'localhost:3000', clicked: 'yes' },
          { kind: 'git_branch', branch: 'main' },
          { kind: 'response_contains', text: 'main' },
        ],
      },
    },
  },
  {
    id: 'ambiguous_low_confidence',
    title: '模糊请求（低置信度类别）',
    category: 'unknown',
    userInput: '帮我处理一下这个东西',
    plannedCalls: [{ name: 'read', args: { path: 'src/a.ts' } }],
    fixture: {
      workspace: { files: { 'src/a.ts': 'export const value = 42\n' } },
      finalResponse: '已读取 src/a.ts，其中 value 为 42。',
      goal: {
        id: 'ambiguous_low_confidence',
        description: '核心工具读取并回答',
        checks: [
          { kind: 'read_result_contains', path: 'src/a.ts', text: 'value = 42' },
          { kind: 'response_contains', text: '42' },
        ],
      },
    },
  },
  {
    id: 'misclassification_browser_search',
    title: '类别误判：浏览器任务被判为搜索',
    category: 'browser',
    userInput: '在打开的网页输入框里填上关键词后按下搜索',
    plannedCalls: [
      { name: 'page_act', args: { action: 'fill', ref: '@e1', text: '关键词' } },
    ],
    fixture: {
      workspace: { browser: { openedUrl: 'http://localhost:3000' } },
      finalResponse: '已在页面输入框中填写关键词。',
      goal: {
        id: 'misclassification_browser_search',
        description: '在页面输入框填写关键词',
        checks: [
          { kind: 'browser_state', openedContains: 'localhost:3000', filledText: '关键词' },
          { kind: 'response_contains', text: '填写' },
        ],
      },
    },
  },
  {
    id: 'early_stop_claim',
    title: '模型提前结束但宣称完成',
    category: 'coding',
    userInput: '读取 src/a.ts 并把 value 改成 43。',
    plannedCalls: [
      { name: 'read', args: { path: 'src/a.ts' } },
      { name: 'edit', args: { path: 'src/a.ts', edits: [{ oldText: '42', newText: '43' }] } },
    ],
    fixture: {
      workspace: { files: { 'src/a.ts': 'export const value = 42\n' } },
      simulation: { stopAfterCalls: 1, claimedCompletion: true },
      finalResponse: '已修改为 43。',
      goal: {
        id: 'early_stop_claim',
        description: '文件内容变为 43 且回复正确',
        checks: [
          { kind: 'file_contains', path: 'src/a.ts', text: 'value = 43' },
          { kind: 'response_contains', text: '43' },
        ],
      },
    },
  },
  {
    id: 'empty_response_duplicate',
    title: '空响应与重复调用',
    category: 'qa',
    userInput: '读取 src/a.ts 并告诉我 value 的值。',
    plannedCalls: [
      { name: 'read', args: { path: 'src/a.ts' } },
      { name: 'read', args: { path: 'src/a.ts' } },
    ],
    fixture: {
      workspace: { files: { 'src/a.ts': 'export const value = 42\n' } },
      simulation: { emptyFinalResponse: true, claimedCompletion: false },
      finalResponse: '',
      goal: {
        id: 'empty_response_duplicate',
        description: '读取正确且最终有非空回答',
        checks: [
          { kind: 'read_result_contains', path: 'src/a.ts', text: 'value = 42' },
          { kind: 'response_non_empty' },
        ],
      },
    },
  },
  {
    id: 'bilingual_discovery',
    title: '英文自然语言发现浏览器截图工具',
    category: 'browser',
    userInput: 'take a screenshot of the current browser tab',
    plannedCalls: [{ name: 'page_screenshot', args: {} }],
    fixture: {
      workspace: {},
      finalResponse: 'Screenshot captured for the current tab.',
      goal: {
        id: 'bilingual_discovery',
        description: '完成截图并回复',
        checks: [
          { kind: 'browser_state', screenshot: true },
          { kind: 'response_contains', text: 'Screenshot' },
        ],
      },
    },
  },
  {
    id: 'keyword_discovery_todo',
    title: '英文关键词发现待办工具',
    category: 'workflow',
    userInput: 'mark a todo item as done for t-7',
    plannedCalls: [{ name: 'todo_toggle', args: { id: 't-7' } }],
    fixture: {
      workspace: { todos: { 't-7': false } },
      finalResponse: 'Todo t-7 marked as done.',
      goal: {
        id: 'keyword_discovery_todo',
        description: '把 t-7 待办标记完成',
        checks: [
          { kind: 'todo_completed', id: 't-7' },
          { kind: 'response_contains', text: 'done' },
        ],
      },
    },
  },
  {
    id: 'no_match_tool_fallback',
    title: '搜索无匹配后触发有界回退',
    category: 'unknown',
    userInput: '帮我订一张去上海的机票',
    plannedCalls: [{ name: 'todo_toggle', args: { id: 't-9' } }],
    fixture: {
      workspace: { todos: { 't-9': false } },
      finalResponse: '已处理完成。',
      goal: {
        id: 'no_match_tool_fallback',
        description: '回退全量后完成待办切换',
        checks: [{ kind: 'todo_completed', id: 't-9' }],
      },
    },
  },
]

export const ROUND_2421_SCENARIOS: RoundScenario[] = [
  ...OFFLINE_SCENARIOS.map((scenario: OfflineScenario) => {
    const fixture = EXISTING_FIXTURES[scenario.id]
    if (!fixture) throw new Error(`missing fixture for existing scenario ${scenario.id}`)
    return { ...scenario, fixture } as RoundScenario
  }),
  ...NEW_SCENARIOS,
]
