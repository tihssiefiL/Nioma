/** 恢复/备份流式流水线的进度与取消接口（第二十四轮拆分）。 */
export interface RecoveryProgress {
  phase: string
  processedFiles?: number
  totalFiles?: number
  processedBytes?: number
  totalBytes?: number
}

export interface RecoveryCancelToken {
  isCancelled: () => boolean
}
