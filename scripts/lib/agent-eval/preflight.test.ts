import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, test } from 'vitest'
import {
  classifyCredentialStatus,
  classifyModelError,
  preflightRealHome,
} from './preflight'

const homes: string[] = []

function makeHome(files: Record<string, unknown>): string {
  const home = mkdtempSync(join(tmpdir(), 'nioma-eval-preflight-'))
  homes.push(home)
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(home, name), typeof content === 'string' ? content : JSON.stringify(content))
  }
  return home
}

const CHANNEL = [{ id: 'c1', provider: 'openai-compatible', models: ['m1'] }]

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

describe('preflightRealHome — 真实模型评测前置检查', () => {
  test('没有渠道 → NO_CHANNEL', () => {
    expect(preflightRealHome(makeHome({}))).toMatchObject({ ok: false, code: 'NO_CHANNEL' })
    expect(preflightRealHome(makeHome({ 'channels.json': [] }))).toMatchObject({
      ok: false,
      code: 'NO_CHANNEL',
    })
  })

  test('渠道存在但没有模型 → NO_MODEL', () => {
    const home = makeHome({ 'channels.json': [{ id: 'c1', provider: 'x', models: [] }] })
    expect(preflightRealHome(home)).toMatchObject({ ok: false, code: 'NO_MODEL' })
  })

  test('有渠道有模型但没有凭据文件 → NO_CREDENTIALS', () => {
    const home = makeHome({ 'channels.json': CHANNEL })
    expect(preflightRealHome(home)).toMatchObject({ ok: false, code: 'NO_CREDENTIALS' })
  })

  test('受保护布局缺少 credentials 包装密钥 → CREDENTIAL_KEY_MISSING', () => {
    const home = makeHome({
      'channels.json': CHANNEL,
      'secret-keys.json': { version: 1, keys: {} },
      'secrets.v2.json': { entries: {} },
    })
    expect(preflightRealHome(home)).toMatchObject({ ok: false, code: 'CREDENTIAL_KEY_MISSING' })
  })

  test('有密钥注册表但缺少密文文件 → CREDENTIAL_KEY_MISSING', () => {
    const home = makeHome({
      'channels.json': CHANNEL,
      'secret-keys.json': { version: 1, keys: { credentials: { purpose: 'credentials' } } },
    })
    expect(preflightRealHome(home)).toMatchObject({ ok: false, code: 'CREDENTIAL_KEY_MISSING' })
  })

  test('受保护布局完整（结构检查通过，不读取明文） → ok', () => {
    const home = makeHome({
      'channels.json': CHANNEL,
      'secret-keys.json': { version: 1, keys: { credentials: { purpose: 'credentials' } } },
      'secrets.state.json': { version: 1, active: 'v2' },
      'secrets.v2.json': { entries: {} },
    })
    expect(preflightRealHome(home)).toEqual({ ok: true, code: null, message: 'ok' })
  })

  test('旧版布局（secrets.json + master.key）也视为有凭据', () => {
    const home = makeHome({
      'channels.json': CHANNEL,
      'secrets.json': {},
      'master.key': 'synthetic',
    })
    expect(preflightRealHome(home).ok).toBe(true)
  })
})

describe('classifyCredentialStatus — 凭据保护状态诊断', () => {
  test('ready 且无可解失败条目 → 可用（null）', () => {
    expect(classifyCredentialStatus({ state: 'ready', unreadableEntries: 0 })).toBeNull()
  })

  test('部分条目无法解密 → CREDENTIAL_DECRYPT_FAILED', () => {
    expect(classifyCredentialStatus({ state: 'ready', unreadableEntries: 2 })).toBe(
      'CREDENTIAL_DECRYPT_FAILED',
    )
  })

  test('fresh → NO_CREDENTIALS；key-missing → CREDENTIAL_KEY_MISSING；corrupt → CREDENTIAL_UNAVAILABLE', () => {
    expect(classifyCredentialStatus({ state: 'fresh' })).toBe('NO_CREDENTIALS')
    expect(classifyCredentialStatus({ state: 'key-missing' })).toBe('CREDENTIAL_KEY_MISSING')
    expect(classifyCredentialStatus({ state: 'corrupt' })).toBe('CREDENTIAL_UNAVAILABLE')
  })

  test('unavailable：按脱敏说明区分无法解开包装密钥 / 钥匙串不可用', () => {
    expect(
      classifyCredentialStatus({
        state: 'unavailable',
        available: true,
        message: 'CREDENTIAL_STORE_UNAVAILABLE: 系统凭据保护不可用（系统保护无法解开包装密钥（钥匙串可能已锁定））',
      }),
    ).toBe('CREDENTIAL_DECRYPT_FAILED')
    expect(
      classifyCredentialStatus({
        state: 'unavailable',
        available: true,
        message: '系统保护无法包装新密钥（钥匙串可能已锁定）',
      }),
    ).toBe('CREDENTIAL_STORE_LOCKED')
    expect(
      classifyCredentialStatus({ state: 'unavailable', available: false, message: '系统凭据保护不可用' }),
    ).toBe('CREDENTIAL_UNAVAILABLE')
    expect(classifyCredentialStatus(null)).toBe('CREDENTIAL_UNAVAILABLE')
  })
})

describe('classifyModelError — 网络 / 模型 / 凭据错误诊断', () => {
  test('网络错误', () => {
    expect(classifyModelError({ message: 'TypeError: fetch failed' })).toBe('NETWORK_ERROR')
    expect(classifyModelError({ message: 'getaddrinfo ENOTFOUND opencode.ai' })).toBe('NETWORK_ERROR')
  })

  test('模型不可用', () => {
    expect(classifyModelError({ status: 404, message: 'Not Found' })).toBe('MODEL_UNAVAILABLE')
    expect(classifyModelError({ message: 'model_not_found: deepseek-x' })).toBe('MODEL_UNAVAILABLE')
  })

  test('鉴权失败归类为凭据不可用；普通错误不硬猜', () => {
    expect(classifyModelError({ status: 401, message: 'unauthorized' })).toBe('CREDENTIAL_UNAVAILABLE')
    expect(classifyModelError({ status: 500, message: 'internal error' })).toBeNull()
    expect(classifyModelError({ message: '' })).toBeNull()
  })
})
