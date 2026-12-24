import type { HostPayloadMap, HostResultMap } from '@nioma/protocol'

/** 主进程侧派发服务的最小接口：服务层返回数组，协议层要求 `{ results }`。 */
export interface DelegationHostService {
  delegate(input: HostPayloadMap['delegateAgents']): Promise<HostResultMap['delegateAgents']['results']>
}

/**
 * 主进程边界：把服务层返回的数组包装成协议约定的 `{ results }`。
 *
 * 运行时按 `result.results` 解包；这里直接返回数组会让父会话收到空结果。
 * 返回值标注为协议类型，漏包会在编译期报错。
 */
export async function delegateAgentsHostResult(
  delegation: DelegationHostService,
  payload: HostPayloadMap['delegateAgents'],
): Promise<HostResultMap['delegateAgents']> {
  return { results: await delegation.delegate(payload) }
}
