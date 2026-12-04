/**
 * Stable error-code dictionary. Every actionable failure carries a stable
 * code prefix plus a Chinese message: `CODE: 中文说明（细节）`.
 * Codes are part of the protocol contract — do not rename them casually.
 */
export const ERROR_CODES = {
  // workspace & granted tools
  PATH_OUTSIDE_GRANT: '路径超出授权目录，拒绝访问',
  GRANT_READ_ONLY: '授权目录为只读，拒绝写入',
  BLOCKED_COMMAND: '危险命令已被拦截',
  APPROVAL_REQUIRED: '该命令需要用户确认后才能执行',
  USER_DENIED: '用户拒绝执行该命令',
  APPROVAL_TIMEOUT: '等待用户确认超时，命令未执行',
  USER_NO_ANSWER: '用户未回答问题',
  INTERACTION_INVALID: '确认请求不存在或应答无效',
  NIOMA_PATH_GUARD: '命令试图离开授权目录，已被守卫终止',
  // runtime & host RPC
  RUN_IN_PROGRESS: '已有会话正在运行，请等待完成或先停止',
  HOST_REQUEST_FAILED: '宿主能力调用失败',
  // web search (hidden window)
  SEARCH_EMPTY_QUERY: '搜索词不能为空',
  SEARCH_TIMEOUT: '搜索页加载超时',
  SEARCH_FAILED: '搜索页加载失败',
  SEARCH_EMPTY: '搜索页未返回结果（可能触发验证码或页面结构变化）',
  // web fetch
  FETCH_INVALID_URL: '无效的 URL',
  FETCH_SCHEME: '只支持 http/https',
  FETCH_PRIVATE_ADDRESS: '拒绝访问本机或内网/保留地址',
  FETCH_DNS: '域名无法解析或解析到内网/保留地址',
  FETCH_TOO_LARGE: '响应超过大小上限',
  FETCH_REDIRECT: '重定向异常',
  FETCH_HTTP: 'HTTP 请求失败',
  FETCH_CONTENT_TYPE: '不支持的内容类型',
} as const

export type ErrorCode = keyof typeof ERROR_CODES

/** `CODE: 中文说明`，可附带细节。 */
export function describeError(code: ErrorCode, detail?: string): string {
  const base = `${code}: ${ERROR_CODES[code]}`
  return detail ? `${base}（${detail}）` : base
}