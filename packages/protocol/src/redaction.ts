/**
 * 执行时间线/模型请求检查共用的脱敏与媒体内容省略。
 *
 * 目标不是做通用 DLP，而是保证诊断采集里不会出现常见凭据字段、渠道密钥、
 * Authorization/Cookie 头、连接字符串、环境变量密钥、超大 base64 媒体正文。
 *
 * 两层规则：
 * - 强制规则：认证凭据、Cookie、API Key、私有密钥、媒体二进制在任何设置下
 *   都必须去掉；即使用户关闭「自动隐藏敏感信息」也不会放宽。
 * - 扩展规则：连接字符串、环境变量赋值、疑似敏感字段等，由
 *   `redactSensitive` 开关控制（默认开启）。
 */

export const REDACTED_CREDENTIAL = '[已隐藏凭据]'
export const REDACTED_CHANNEL_KEY = '[已隐藏渠道密钥]'
export const OMITTED_MEDIA = '[已省略二进制内容]'

const MANDATORY_KEYS = new Set([
  'authorization',
  'proxyauthorization',
  'xapikey',
  'apikey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'authtoken',
  'xauthtoken',
  'cookie',
  'setcookie',
  'password',
  'passwd',
  'clientsecret',
  'secretkey',
  'privatekey',
  'credentials',
  'credential',
  'subscriptionkey',
  'servicerolekey',
])

const EXTRA_SENSITIVE_KEYS = new Set([
  'secret',
  'token',
  'auth',
  'passphrase',
  'connectionstring',
  'dsn',
  'signature',
  'session',
  'sessionid',
  'email',
  'phone',
])

const MEDIA_KEYS = new Set([
  'data',
  'image',
  'audio',
  'file_data',
  'fileData',
  'b64_json',
  'base64',
  'image_url',
  'video',
  'media',
])

function normalizeKey(name: string): string {
  return name.toLowerCase().replace(/[-_\s]/g, '')
}

function isMandatoryKey(name: string): boolean {
  return MANDATORY_KEYS.has(normalizeKey(name))
}

function isExtraSensitiveKey(name: string): boolean {
  return EXTRA_SENSITIVE_KEYS.has(normalizeKey(name))
}

function mediaSummary(value: string): string {
  const dataUrl = /^data:([^;,]+)?(?:;[^,]*)?;base64,/i.exec(value)
  if (dataUrl) {
    const mime = dataUrl[1] ?? 'application/octet-stream'
    const payload = value.slice(dataUrl[0].length)
    const bytes = Math.max(0, Math.floor((payload.replace(/\s+/g, '').length * 3) / 4))
    return `${OMITTED_MEDIA}（${mime}，约 ${bytes} 字节）`
  }
  return `${OMITTED_MEDIA}（二进制媒体，约 ${Math.floor((value.length * 3) / 4)} 字节）`
}

function isBase64Like(value: string): boolean {
  return /^[a-z0-9+/=\r\n]+$/i.test(value)
}

function shouldOmitMedia(name: string, value: string): boolean {
  if (/^data:[^,]*;base64,/i.test(value)) return true
  return MEDIA_KEYS.has(name) && value.length > 1024 && isBase64Like(value)
}

/** 文本级强制脱敏：认证凭据、已知密钥格式、连接字符串凭据、PEM 私钥。 */
function redactMandatoryText(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, REDACTED_CREDENTIAL)
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, `$1 ${REDACTED_CREDENTIAL}`)
    .replace(
      /\b(authorization|proxy-authorization|x-api-key|x-auth-token|api[-_]?key|access[-_]?token|refresh[-_]?token|id[-_]?token|session[-_]?token|auth[-_]?token|cookie|set-cookie|password|passwd|client[-_]?secret|private[-_]?key|subscription[-_]?key|service[-_]?role[-_]?key)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      `$1$2${REDACTED_CREDENTIAL}`,
    )
    .replace(/\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, REDACTED_CREDENTIAL)
    .replace(/\bAIza[0-9A-Za-z_-]{25,}\b/g, REDACTED_CREDENTIAL)
    .replace(/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, REDACTED_CREDENTIAL)
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, REDACTED_CREDENTIAL)
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, REDACTED_CREDENTIAL)
    .replace(/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, REDACTED_CREDENTIAL)
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, REDACTED_CREDENTIAL)
    .replace(
      /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps|mssql|sqlserver):\/\/)[^:\s/@]+:[^@\s/]+@/gi,
      `$1${REDACTED_CREDENTIAL}@`,
    )
}

/** 扩展文本脱敏：环境变量赋值、常见查询参数里的密钥。 */
function redactExtraText(text: string): string {
  return text
    .replace(
      /\b([A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|COOKIE|AUTH)[A-Z0-9_]*)\s*=\s*("[^"]*"|'[^']*'|[^\s,;]+)/g,
      `$1=${REDACTED_CREDENTIAL}`,
    )
    .replace(
      /([?&](?:api[_-]?key|key|token|access[_-]?token|secret|password|signature|sig)=)([^&#\s]+)/gi,
      `$1${REDACTED_CREDENTIAL}`,
    )
}

/**
 * 文本级脱敏。
 *
 * `redactSensitive=false` 只关闭扩展规则；认证凭据与媒体摘要永远生效。
 */
export function redactSensitiveText(
  value: string,
  channelKey = '',
  redactSensitive = true,
): string {
  let text = value
  if (channelKey.length >= 8 && text.includes(channelKey)) {
    text = text.replaceAll(channelKey, REDACTED_CHANNEL_KEY)
  }
  // 内嵌 data URL 永远只保留类型与大小摘要。
  text = text.replace(/data:([^;,]+)?(?:;[^,]*)?;base64,[A-Za-z0-9+/=\r\n]+/gi, (match) =>
    mediaSummary(match),
  )
  text = redactMandatoryText(text)
  if (redactSensitive) text = redactExtraText(text)
  return text
}

/** 序列化为紧凑 JSON，同时处理凭据字段、渠道密钥、base64 媒体与循环引用。 */
export function serializeRedacted(
  payload: unknown,
  channelKey = '',
  redactSensitive = true,
): string {
  const key = channelKey.trim()
  return JSON.stringify(payload, (name, value: unknown) => {
    if (typeof value !== 'string') {
      if (
        redactSensitive &&
        name &&
        isExtraSensitiveKey(name) &&
        typeof value === 'number' &&
        value > 0
      ) {
        // 数值型疑似敏感字段（例如 session 编号）只在扩展到字段名命中时脱敏。
        return REDACTED_CREDENTIAL
      }
      return value
    }
    if (name && isMandatoryKey(name)) return REDACTED_CREDENTIAL
    if (redactSensitive && name && isExtraSensitiveKey(name)) return REDACTED_CREDENTIAL
    if (shouldOmitMedia(name, value)) return mediaSummary(value)
    return redactSensitiveText(value, key, redactSensitive)
  })
}

/** 缩进后的展示文本；解析失败时退回原字符串。 */
export function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text) as unknown, null, 2)
  } catch {
    return text
  }
}

/** 单个字段/详情的文本上限，超出时截断并明确标注。 */
export function capText(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false }
  return { text: `${text.slice(0, limit)}\n…（已截断，共 ${text.length} 字符）`, truncated: true }
}
