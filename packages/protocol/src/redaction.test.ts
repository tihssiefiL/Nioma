import { describe, expect, it } from 'vitest'
import {
  OMITTED_MEDIA,
  REDACTED_CREDENTIAL,
  redactSensitiveText,
  serializeRedacted,
} from './redaction'

describe('共享脱敏规则', () => {
  it('强制隐藏认证凭据、Cookie、常见密钥格式、连接字符串与 PEM 私钥', () => {
    const secrets = [
      ['Authorization: Bearer abcdefghijklmnop', 'abcdefghijklmnop'],
      ['X-API-Key: header-value-123456', 'header-value-123456'],
      ['Cookie: session=cookie-value', 'cookie-value'],
      ['api_key=plain-key-value', 'plain-key-value'],
      ['sk-abcdefghijklmnopqrstuvwxyz012345', 'sk-abcdefghijklmnopqrstuvwxyz012345'],
      ['AIzaSyA1234567890abcdefghijklmnopqrstu', 'AIzaSyA1234567890abcdefghijklmnopqrstu'],
      ['ghp_abcdefghijklmnopqrstuvwxyz123456', 'ghp_abcdefghijklmnopqrstuvwxyz123456'],
      ['eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop', 'eyJhbGciOiJIUzI1NiJ9'],
      ['postgres://user:db-password@localhost/app', 'db-password'],
      ['-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY-----', 'MIIEvQIBADANBg'],
    ] as const
    for (const [input, secret] of secrets) {
      const output = redactSensitiveText(input, '', false)
      expect(output, input).not.toContain(secret)
      expect(output, input).toContain(REDACTED_CREDENTIAL)
    }
  })

  it('扩展规则可由开关关闭，但频道密钥、认证字段与媒体摘要始终生效', () => {
    const channelKey = 'channel-secret-key-123456'
    const input = `MY_COOKIE=env-cookie-value\nhttps://api.example.com?token=query-secret&x=1\n${channelKey}`
    const hidden = redactSensitiveText(input, channelKey, true)
    expect(hidden).not.toContain('env-cookie-value')
    expect(hidden).not.toContain('query-secret')
    expect(hidden).not.toContain(channelKey)
    const kept = redactSensitiveText(input, channelKey, false)
    // 频道密钥属于强制隐藏；扩展环境变量/查询参数规则关闭后不误删普通内容。
    expect(kept).not.toContain(channelKey)
    expect(kept).toContain('env-cookie-value')
    expect(kept).toContain('query-secret')
  })

  it('序列化对象时隐藏敏感字段并只保留媒体类型与大小摘要', () => {
    const output = serializeRedacted(
      {
        authorization: 'Bearer x',
        nested: { password: 'pw', cookie: 'sid=1', access_token: 'access-token-value' },
        message: {
          role: 'user',
          content: [
            { type: 'image_url', image_url: { url: `data:image/png;base64,${'QUJD'.repeat(300)}` } },
            { type: 'text', text: '普通内容' },
          ],
        },
        image: 'QUJD'.repeat(300),
      },
      '',
      true,
    )
    expect(output).not.toContain('Bearer x')
    expect(output).not.toContain('pw')
    expect(output).not.toContain('sid=1')
    expect(output).not.toContain('access-token-value')
    expect(output).not.toContain('QUJDQUJD')
    expect(output).toContain(OMITTED_MEDIA)
    expect(output).toContain('image/png')
    expect(output).toContain('字节')
    expect(output).toContain('普通内容')
    // 不应误伤 token 统计字段。
    const stats = serializeRedacted({ input: 100, output: 20, total_tokens: 120, max_tokens: 1024 }, '', true)
    expect(stats).toBe('{"input":100,"output":20,"total_tokens":120,"max_tokens":1024}')
  })
})
