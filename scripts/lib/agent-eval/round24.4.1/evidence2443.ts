import { MockWorkspace } from '../../../../apps/desktop/src/main/services/round24-2-1-task-outcome'
import { validateScenarioOutcome2431 } from '../round24.3.1/validators'
import { SEARCH_DOC_PATH, SEARCH_LOCATE_MAIN_FILE } from '../round24.3.1/fixtures'
import type { ToolCallRecord } from './discovery'

// 不把模型填写的搜索词、命令、任意参数当作工具返回的证据。
export function scoreEvidence(id: 'simple_qa' | 'search_and_locate', calls: ToolCallRecord[], text: string) {
  const paths = ['package.json', '.nvmrc', 'bun.lock', SEARCH_DOC_PATH, SEARCH_LOCATE_MAIN_FILE]
  const toolCalls = calls.flatMap(call => {
    if (!call.ok || !call.resultText.trim() || !['read', 'grep', 'web_search'].includes(call.name)) return []
    const supplied = String(call.args.path ?? '').replaceAll('\\', '/')
    const path = paths.find(p => supplied === p || supplied.endsWith('/' + p))
    if (call.name === 'read' && !path) return []
    if (call.name === 'grep' && !call.resultText.includes('TOOL_SEARCH_META_NAME') && id === 'search_and_locate') return []
    return [{ name: call.name, args: path ? { path } : {}, ok: true, result: call.resultText }]
  })
  // 等价术语规范化，不向回答补写来源、文件路径或工具返回值。
  const normalized = id === 'search_and_locate'
    ? text.replace(/tool discovery|按需发现(?:并延迟加载)?工具/gi, match => '工具发现（' + match + '）')
    : text
  const result = validateScenarioOutcome2431(id, {
    workspace: new MockWorkspace(), toolCalls,
    assistantMessages: [{ content: normalized, claimedCompletion: false }], stopReason: 'completed',
  })
  const failedChecks = [...result.failedCheckIds]
  if (id === 'simple_qa' && !/package\.json/i.test(text)) failedChecks.push('missing_file_citation')
  return { achieved: !failedChecks.length, failedChecks, detail: failedChecks.join(',') || 'passed' }
}
