import { SettingsManager, shouldCompact } from '@earendil-works/pi-coding-agent'
import { expect, it } from 'vitest'
import { configureCompaction } from './compaction-reserve'

const model = { provider: 'test', id: 'large', contextWindow: 1_000_000 }

it('百万窗口超过 90% 时 Pi 自动压缩，不再等到 98% 以上', () => {
  const settings = SettingsManager.inMemory()
  expect(shouldCompact(950_000, model.contextWindow, settings.getCompactionSettings(model))).toBe(false)
  configureCompaction(settings, model)
  const config = settings.getCompactionSettings(model)
  expect(shouldCompact(900_000, model.contextWindow, config)).toBe(false)
  expect(shouldCompact(900_001, model.contextWindow, config)).toBe(true)
  expect(shouldCompact(950_000, model.contextWindow, config)).toBe(true)
})

it('保留显式禁用、较大预留量和最近消息配置', () => {
  const settings = SettingsManager.inMemory({
    compaction: { enabled: false, reserveTokens: 150_000, keepRecentTokens: 30_000 },
  })
  configureCompaction(settings, model)
  expect(settings.getCompactionSettings(model)).toEqual({
    enabled: false, reserveTokens: 150_000, keepRecentTokens: 30_000,
  })
})
