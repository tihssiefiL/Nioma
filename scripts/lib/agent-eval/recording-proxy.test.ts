import { describe, expect, test } from 'vitest'
import { redactRequestBody } from './recording-proxy'

describe('recording proxy 请求体脱敏', () => {
  test('删除敏感字段但保留 system prompt / messages 等断言所需内容', () => {
    const redacted = redactRequestBody({
      model: 'x',
      api_key: 'sk-should-not-be-recorded',
      authorization: 'Bearer secret',
      messages: [{ role: 'system', content: '<memory>- [全局] 所有项目使用中文</memory>' }],
      nested: { token: 'secret', password: 'p', keep: 1 },
    }) as Record<string, unknown>
    expect(JSON.stringify(redacted)).not.toContain('should-not-be-recorded')
    expect(JSON.stringify(redacted)).not.toContain('Bearer secret')
    expect(JSON.stringify(redacted)).not.toContain('"secret"')
    expect(JSON.stringify(redacted)).toContain('所有项目使用中文')
    expect(redacted.nested).toEqual({ keep: 1 })
  })
})
