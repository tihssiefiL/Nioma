/** 大窗口至少留出 10%，同时保留 Pi 或用户配置的更大余量。 */
export function compactionReserve(contextWindow: number, configured = 16_384): number {
  return Math.max(configured, Math.ceil(contextWindow / 10))
}

/** 仅覆盖当前会话的内存设置，保留用户的启用状态及更大的预留量。 */
export function configureCompaction(
  settings: import('@earendil-works/pi-coding-agent').SettingsManager,
  model: { provider: string; id: string; contextWindow: number },
): void {
  const configured = settings.getCompactionReserveTokens(model)
  const reserveTokens = compactionReserve(model.contextWindow, configured)
  if (reserveTokens > configured) {
    settings.applyOverrides({
      compaction: { modelOverrides: { [model.provider + '/' + model.id]: { reserveTokens } } },
    })
  }
}
