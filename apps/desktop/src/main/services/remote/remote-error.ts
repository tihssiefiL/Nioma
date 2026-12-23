import { describeError, type ErrorCode } from '@nioma/protocol'

/** 远程 RPC 的统一错误：带稳定错误码，消息为 `CODE: 中文说明（细节）`。 */
export class RemoteError extends Error {
  constructor(
    readonly code: ErrorCode,
    detail?: string,
  ) {
    super(describeError(code, detail))
    this.name = 'RemoteError'
  }
}
