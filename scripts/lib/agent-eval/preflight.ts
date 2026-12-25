/**
 * 真实模型评测的前置检查与错误诊断（评测内部使用，不改动已发布的业务错误码）。
 *
 * 只读取隔离 home / 凭据目录的结构信息（渠道、模型、凭据文件名、密钥注册表存在性），
 * 绝不读取或记录任何明文凭据；诊断结果只包含状态码与脱敏说明。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export const EVAL_DIAGNOSTIC_CODES = [
  'NO_CHANNEL',
  'NO_MODEL',
  'NO_CREDENTIALS',
  'CREDENTIAL_STORE_LOCKED',
  'CREDENTIAL_DECRYPT_FAILED',
  'CREDENTIAL_KEY_MISSING',
  'CREDENTIAL_UNAVAILABLE',
  'MODEL_UNAVAILABLE',
  'NETWORK_ERROR',
] as const
export type EvalDiagnosticCode = (typeof EVAL_DIAGNOSTIC_CODES)[number]

export interface EvalPreflightResult {
  ok: boolean
  code: EvalDiagnosticCode | null
  message: string
}

function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown
  } catch {
    return null
  }
}

/**
 * 真实模型评测的前置检查：渠道 → 模型 → 凭据文件结构。
 * 返回可以明确判定的诊断码；不读取凭据内容（密文也只检查存在性与结构字段）。
 */
export function preflightRealHome(home: string): EvalPreflightResult {
  const channelsPath = join(home, 'channels.json')
  if (!existsSync(channelsPath)) {
    return { ok: false, code: 'NO_CHANNEL', message: `${home} 缺少 channels.json（没有配置模型渠道）` }
  }
  const channels = readJson(channelsPath)
  if (!Array.isArray(channels) || channels.length === 0) {
    return { ok: false, code: 'NO_CHANNEL', message: 'channels.json 为空，没有可用的模型渠道' }
  }
  const hasModels = channels.some(
    (channel) =>
      Boolean(channel) &&
      typeof channel === 'object' &&
      Array.isArray((channel as { models?: unknown }).models) &&
      ((channel as { models: unknown[] }).models ?? []).length > 0,
  )
  if (!hasModels) {
    return { ok: false, code: 'NO_MODEL', message: '渠道存在但没有配置任何模型' }
  }

  const hasKeyRegistry = existsSync(join(home, 'secret-keys.json'))
  const hasProtectedData = existsSync(join(home, 'secrets.v2.json'))
  const hasLegacy = existsSync(join(home, 'secrets.json')) && existsSync(join(home, 'master.key'))
  if (!hasKeyRegistry && !hasLegacy) {
    return {
      ok: false,
      code: 'NO_CREDENTIALS',
      message: '没有任何凭据文件（受保护布局 secret-keys.json/secrets.v2.json 或旧版 secrets.json/master.key）',
    }
  }
  if (hasKeyRegistry) {
    const registry = readJson(join(home, 'secret-keys.json')) as
      | { keys?: Record<string, unknown> }
      | null
    if (!registry || typeof registry !== 'object' || !registry.keys || !registry.keys.credentials) {
      return {
        ok: false,
        code: 'CREDENTIAL_KEY_MISSING',
        message: 'secret-keys.json 中缺少 credentials 用途的包装密钥',
      }
    }
    if (!hasProtectedData) {
      const pointerExists = existsSync(join(home, 'secrets.state.json'))
      return {
        ok: false,
        code: 'CREDENTIAL_KEY_MISSING',
        message: pointerExists
          ? '存在凭据版本指针但缺少 secrets.v2.json 密文文件'
          : '存在密钥注册表但缺少 secrets.v2.json 密文文件',
      }
    }
  }
  return { ok: true, code: null, message: 'ok' }
}

/** 凭据保护状态（应用内 `credentials:status` 返回结构的脱敏子集）。 */
export interface CredentialStatusLike {
  state?: string
  backend?: string
  available?: boolean
  memoryOnly?: boolean
  persistedReadable?: boolean
  unreadableEntries?: number
  message?: string
}

/**
 * 把应用启动后的凭据保护状态映射为评测诊断码。
 * 返回 null 表示凭据存储可用（ready 且没有不可解条目）。
 */
export function classifyCredentialStatus(
  status: CredentialStatusLike | null | undefined,
): EvalDiagnosticCode | null {
  if (!status || typeof status !== 'object') return 'CREDENTIAL_UNAVAILABLE'
  const message = String(status.message ?? '')
  const unreadable = typeof status.unreadableEntries === 'number' ? status.unreadableEntries : 0
  if (status.state === 'ready') return unreadable > 0 ? 'CREDENTIAL_DECRYPT_FAILED' : null
  if (status.state === 'fresh') return 'NO_CREDENTIALS'
  if (status.state === 'key-missing') return 'CREDENTIAL_KEY_MISSING'
  if (status.state === 'corrupt') return 'CREDENTIAL_UNAVAILABLE'
  // state === 'unavailable'
  if (/无法解开包装密钥/.test(message)) return 'CREDENTIAL_DECRYPT_FAILED'
  if (/无法包装新密钥|解锁|锁定|locked/i.test(message)) return 'CREDENTIAL_STORE_LOCKED'
  if (status.available === false) return 'CREDENTIAL_UNAVAILABLE'
  return 'CREDENTIAL_UNAVAILABLE'
}

/** 把真实模型发送 / 调用失败文本映射为评测诊断码（无法判定返回 null）。 */
export function classifyModelError(input: {
  status?: number | null
  message?: string | null
}): EvalDiagnosticCode | null {
  const message = String(input.message ?? '').toLowerCase()
  if (
    /fetch failed|econnrefused|enotfound|etimedout|eai_again|econnreset|socket hang up|getaddrinfo|network error|network request|\b超时\b|网络/.test(
      message,
    )
  ) {
    return 'NETWORK_ERROR'
  }
  if (
    input.status === 404 ||
    /model[_ ]?not[_ ]?found|model\s+.*(not found|does not exist|not exist)|模型\s*.*(不存在|未找到|不可用)/.test(
      message,
    )
  ) {
    return 'MODEL_UNAVAILABLE'
  }
  if (input.status === 401 || input.status === 403) return 'CREDENTIAL_UNAVAILABLE'
  return null
}
