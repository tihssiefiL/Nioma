import { describe, expect, it } from 'vitest'
import { REQUIRED_TOOL_NAMES, assertToolCoverage, buildToolAllowlist } from './tool-catalog'

describe('buildToolAllowlist', () => {
  it('mirrors the registered tools in order, then appends MCP entries', () => {
    expect(buildToolAllowlist(['read', 'write'], ['mcp__files__search'])).toEqual([
      'read',
      'write',
      'mcp__files__search',
    ])
  })

  it('keeps MCP entries out when there are none', () => {
    expect(buildToolAllowlist(['shell_run'])).toEqual(['shell_run'])
  })

  it('refuses a tool registered twice', () => {
    expect(() => buildToolAllowlist(['read', 'read'])).toThrow('工具名重复注册：read')
  })

  it('refuses an MCP entry that shadows a custom tool', () => {
    expect(() => buildToolAllowlist(['bash'], ['bash'])).toThrow('MCP 工具与自定义工具撞名：bash')
  })

  it('refuses empty names instead of silently dropping them', () => {
    expect(() => buildToolAllowlist(['read', '  '])).toThrow('空名字')
    expect(() => buildToolAllowlist(['read'], [''])).toThrow('空名字')
  })

  it('is empty for chat mode, where no tools are registered', () => {
    expect(buildToolAllowlist([])).toEqual([])
  })
})

describe('allowlist covers every tool the model must see', () => {
  /**
   * 原本手写的白名单（改造前的那份）。保留成断言，是因为「派生」只有在
   * 每个工具都确实注册进 rawTools 时才等价：少注册一个，模型就静默失去它。
   * 2026-12-09 追加页面能力 9 件（page_open…page_close），
   * 随之同步更新：两侧不一致仍然意味着有人只改了一半。
   */
  const PREVIOUS_MANUAL_ALLOWLIST = [
    'read',
    'grep',
    'find',
    'write',
    'edit',
    'bash',
    'ask_user',
    'skill',
    'web_fetch',
    'web_search',
    'page_open',
    'page_observe',
    'page_find',
    'page_act',
    'page_extract',
    'page_screenshot',
    'page_wait',
    'page_evaluate',
    'page_tabs',
    'page_close',
    'memory_list',
    'memory_add',
    'memory_update',
    'memory_delete',
    'todo_list',
    'todo_add',
    'todo_toggle',
    'todo_delete',
    'task_plan',
    'task_set_status',
    'task_list',
    'task_clear',
    'delegate_agent',
    'delegate_agents',
    'propose_plan',
    'present',
    'bash_background',
    'job_output',
    'job_cancel',
    'shell_run',
    'shell_reset',
  ]

  it('is exactly what the hand-written list used to be, plus MCP entries', () => {
    // 必需清单与改造前的手写白名单必须一致：任何一侧漏了都说明有人只改了一半。
    expect([...REQUIRED_TOOL_NAMES]).toEqual(PREVIOUS_MANUAL_ALLOWLIST)
    // 用改造前的清单当输入，派生的结果必须与它完全一致（顺序也一致）。
    expect(buildToolAllowlist(PREVIOUS_MANUAL_ALLOWLIST)).toEqual(PREVIOUS_MANUAL_ALLOWLIST)
    expect(buildToolAllowlist(PREVIOUS_MANUAL_ALLOWLIST, ['mcp__x__y'])).toEqual([
      ...PREVIOUS_MANUAL_ALLOWLIST,
      'mcp__x__y',
    ])
  })
})

describe('assertToolCoverage', () => {
  it('passes when every required tool is registered', () => {
    expect(() => assertToolCoverage([...REQUIRED_TOOL_NAMES, 'future_tool'])).not.toThrow()
  })

  it('names the missing tools instead of failing silently', () => {
    const partial = REQUIRED_TOOL_NAMES.filter((name) => name !== 'shell_run')
    expect(() => assertToolCoverage(partial)).toThrow('shell_run')
  })
})
