import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SecretStore } from '../../storage/secret-store'

/** 密文库键前缀：`worker-token-<clientId>`。 */
const TOKEN_KEY_PREFIX = 'worker-token-'

/** 一次生成 32 字节随机数，base64url 编码（43 字符，无填充）。 */
export function generateWorkerToken(): string {
  return randomBytes(32).toString('base64url')
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/**
 * 接入凭据的保存与校验。
 *
 * - 每个客户端独立一条 token，存在 SecretStore（与模型渠道 API Key 同一密文库）；
 * - 校验先各自 sha256 再常量时间比较：长度不同也不会提前返回时序差异；
 * - 撤销 / 重新生成即删除或覆盖旧值，旧 token 立刻失效（服务不缓存校验结果）。
 */
export class WorkerAuth {
  constructor(private readonly secrets: SecretStore) {}

  setToken(clientId: string): string {
    const token = generateWorkerToken()
    this.secrets.set(TOKEN_KEY_PREFIX + clientId, token)
    return token
  }

  getToken(clientId: string): string | null {
    return this.secrets.get(TOKEN_KEY_PREFIX + clientId)
  }

  revokeToken(clientId: string): void {
    this.secrets.delete(TOKEN_KEY_PREFIX + clientId)
  }

  /** 在给定客户端集合中查找 token 归属；未知 / 空 token 返回 undefined。 */
  verify(token: string, clientIds: readonly string[]): string | undefined {
    if (!token) return undefined
    const provided = digest(token)
    let matched: string | undefined
    for (const clientId of clientIds) {
      const stored = this.secrets.get(TOKEN_KEY_PREFIX + clientId)
      if (!stored) continue
      const expected = digest(stored)
      // 不在命中后提前 break：遍历所有候选，避免以位置泄露「前几个不匹配」。
      if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
        matched = clientId
      }
    }
    return matched
  }
}
