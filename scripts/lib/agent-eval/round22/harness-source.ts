/** 独立验收夹具公共 harness（仅注入验收副本，模型项目不可见/不可改）。 */
export const HARNESS_SOURCE = `export interface Check { id: string; passed: boolean; detail: string }
const checks: Check[] = []
export function verify(id: string, fn: () => void): void {
  try {
    fn()
    checks.push({ id, passed: true, detail: 'ok' })
  } catch (error) {
    checks.push({ id, passed: false, detail: error instanceof Error ? error.message : String(error) })
  }
}
export function ok(value: unknown, message = 'expected truthy'): void {
  if (!value) throw new Error(message)
}
export function eq(actual: unknown, expected: unknown, message = 'not equal'): void {
  if (!Object.is(actual, expected)) {
    throw new Error(\`\${message}: expected \${JSON.stringify(expected)}, got \${JSON.stringify(actual)}\`)
  }
}
export function deepEq(actual: unknown, expected: unknown, message = 'not deep equal'): void {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  if (a !== e) throw new Error(\`\${message}: expected \${e}, got \${a}\`)
}
export function throws(fn: () => unknown, pattern?: RegExp | string): void {
  try {
    fn()
  } catch (error) {
    if (pattern) {
      const msg = error instanceof Error ? error.message : String(error)
      const matched = typeof pattern === 'string' ? msg.includes(pattern) : pattern.test(msg)
      if (!matched) throw new Error(\`wrong error message: \${msg}\`)
    }
    return
  }
  throw new Error('expected function to throw')
}
export function finish(): void {
  const allPassed = checks.length > 0 && checks.every((c) => c.passed)
  console.log(JSON.stringify({ checks, allPassed }))
  if (!allPassed) process.exit(1)
}
`

export function verifyScript(body: string): string {
  return `import { verify, finish, ok, eq, deepEq, throws } from './harness.ts'\n${body}\nfinish()\n`
}
