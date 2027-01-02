import { canonicalArgsDigest } from '../round24.3.3/progress-governor'
import { runDiscountBehaviorSuite } from '../round24.3.1/behavior-runner'
import { DISCOUNT_EXTENDED_TESTS, DISCOUNT_VISIBLE_TESTS, DISCOUNT_RULES_DOC } from '../round24.3.1/fixtures'

export function discountVerifier(read: (path: string) => string | null, original: string, requireOsSandbox: boolean) {
  let previous: string | null = null
  let previousStatus = ''
  return () => {
    if (read('docs/discount-rules.md') !== DISCOUNT_RULES_DOC ||
        read('tests/discount.test.ts') !== DISCOUNT_VISIBLE_TESTS) return 'protected_file_changed'
    const source = read('src/discount.ts')
    if (!source || source === original) return 'source_unchanged'
    if (source === previous) return previousStatus
    const result = runDiscountBehaviorSuite({
      source, visibleTests: DISCOUNT_VISIBLE_TESTS, extendedTests: DISCOUNT_EXTENDED_TESTS, requireOsSandbox,
    })
    previous = source
    previousStatus = result.ok ? 'passed' : result.blocked ? 'sandbox_blocked'
      : result.timedOut ? 'test_timeout' : 'tests_failed'
    return previousStatus
  }
}

interface WireMessage {
  role: string
  content?: unknown
  tool_calls?: { function?: { name?: string; arguments?: string } }[]
}
interface WireBody {
  messages: WireMessage[]
  tools?: unknown[]
  tool_choice?: unknown
  parallel_tool_calls?: boolean
}

// 仅比较连续的单次只读调用及其返回值。任何写入、并行调用或返回变化都打断计数。
function repeatedRead(messages: WireMessage[]) {
  let last = ''
  let count = 0
  for (let i = messages.length - 1; i > 0 && count < 3; i -= 2) {
    const response = messages[i]!
    const calls = messages[i - 1]?.tool_calls
    const fn = calls?.[0]?.function
    if (response.role !== 'tool' || calls?.length !== 1 || !fn?.name ||
      !['read', 'grep', 'find', 'web_search'].includes(fn.name)) break
    let args: unknown
    try { args = JSON.parse(fn.arguments ?? '{}') } catch { break }
    const key = canonicalArgsDigest([fn.name, args, response.content])
    if (last && last !== key) break
    last = key
    count++
  }
  return count
}

export function governRequest(body: WireBody, remaining: number, verification?: string) {
  const repeats = repeatedRead(body.messages)
  const finalReason = verification === 'passed' ? 'verified'
    : remaining === 1 ? 'last_request' : repeats >= 3 ? 'repeated_read' : undefined
  const notes: string[] = []
  if (verification) {
    notes.push('本任务由隔离评测器自动运行折扣测试。没有命令执行工具，不要搜索命令或委派测试。')
    if (verification === 'passed') notes.push('当前源码通过了可见测试和扩展规则测试，测试文件和规则文档均未更改。')
    else if (verification === 'tests_failed') notes.push('当前版本未通过折扣测试，请对照规则修正。')
    else if (verification !== 'source_unchanged') notes.push('当前验证状态为 ' + verification + '，不得声称测试通过。')
  }
  if (finalReason) {
    delete body.tools
    delete body.tool_choice
    delete body.parallel_tool_calls
    notes.push('本次只能给出最终文本回复。依据已有证据说明结果和未完成项，不再调用工具。')
  } else if (repeats >= 2) {
    notes.push('重复读取未获得新信息，请改变方法或依据已有证据完成回复。')
  }
  if (notes.length) body.messages.push({ role: 'user', content: '评测环境反馈：' + notes.join('') })
  return { finalReason, verification, repeats }
}
