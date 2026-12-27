import { decryptRecord, encryptRecord, validateEnvelopeShape, type EnvelopeContext } from './prototype/envelope.ts'
import type { FileKeyProvider } from './prototype/key-provider.ts'

/**
 * 运行时事件队列溢出 spool 的加密编解码（第二十一轮）。
 *
 * 复用既有 AES-256-GCM 信封与 FileKeyProvider（独立 purpose），记录密文仍为
 * 一行一个信封，AAD 绑定 purpose/实例/bootId/队列全局序号：
 * - 不同 bootId 的记录在解密前即可识别为跨进程遗留（安全清理，不误投递）；
 * - 同 bootId 的记录被交换/截断/搬到别的位置会因 AAD 或认证标签失败而检出；
 * - 加密失败时调用方只能退回有界内存溢出，绝不允许降级写入明文 spool。
 */

export interface RuntimeEventSpoolCipher {
  encryptRecord(plaintext: string, context: { bootId: string; order: number }): unknown
  decryptRecord(payload: unknown, context: { bootId: string; order: number }): string
}

export const RUNTIME_EVENT_SPOOL_PURPOSE = 'runtime-event-spool'

export function createRuntimeEventSpoolCipher(
  provider: FileKeyProvider,
  purpose: string = RUNTIME_EVENT_SPOOL_PURPOSE,
): RuntimeEventSpoolCipher {
  const contextFor = (context: { bootId: string; order: number }): EnvelopeContext => ({
    purpose,
    instanceId: provider.instanceId,
    recordId: `spool:${context.bootId}:${context.order}`,
  })
  return {
    encryptRecord(plaintext, context) {
      // 首次写入才创建用途密钥；钥匙串不可用/锁定时显式抛出 KeyError，由队列
      // 决定退回有界内存，不生成任何明文落盘。
      const key = provider.getOrCreateKey(purpose, { create: true })
      return encryptRecord(key, plaintext, contextFor(context))
    },
    decryptRecord(payload, context) {
      const envelope = validateEnvelopeShape(payload)
      const buffer = decryptRecord(
        envelope,
        (kid) => provider.getKeyById(kid),
        contextFor(context),
      )
      return buffer.toString('utf8')
    },
  }
}
