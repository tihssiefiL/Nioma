import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { SecretStore } from '../../storage/secret-store'

/** 密文库键前缀：`remote-bridge-token-<bridgeId>`。 */
const TOKEN_KEY_PREFIX = 'remote-bridge-token-'

/** 一次生成 32 字节随机数，base64url 编码（43 字符，无填充）。 */
export function generateRemoteBridgeToken(): string {
  return randomBytes(32).toString('base64url')
}

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/**
 * Bridge 接入凭据：与 WorkerAuth 同构。
 *
 * - 每个 Bridge 独立一条 token，存 SecretStore；
 * - 校验先 sha256 再常量时间比较；
 * - 撤销即删除，旧 token 立刻失效。
 */
export class RemoteBridgeAuth {
  constructor(private readonly secrets: SecretStore) {}

  setToken(bridgeId: string): string {
    const token = generateRemoteBridgeToken()
    this.secrets.set(TOKEN_KEY_PREFIX + bridgeId, token)
    return token
  }

  getToken(bridgeId: string): string | null {
    return this.secrets.get(TOKEN_KEY_PREFIX + bridgeId)
  }

  revokeToken(bridgeId: string): void {
    this.secrets.delete(TOKEN_KEY_PREFIX + bridgeId)
  }

  verify(token: string, bridgeIds: readonly string[]): string | undefined {
    if (!token) return undefined
    const provided = digest(token)
    let matched: string | undefined
    for (const bridgeId of bridgeIds) {
      const stored = this.secrets.get(TOKEN_KEY_PREFIX + bridgeId)
      if (!stored) continue
      const expected = digest(stored)
      if (expected.length === provided.length && timingSafeEqual(expected, provided)) {
        matched = bridgeId
      }
    }
    return matched
  }
}
