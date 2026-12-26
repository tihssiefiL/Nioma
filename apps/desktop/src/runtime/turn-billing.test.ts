import { afterEach, expect, it, vi } from 'vitest'
import { createTurnBilling } from './turn-billing'

const channel = { provider: 'deepseek', modelId: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'test' }
const turn = { input: 100, output: 10, cacheRead: 50, cacheWrite: 0, total: 160 }
const call = { ...turn, cost: { total: 0.01 } }
const weekend = Date.UTC(2026, 11, 26, 2)
afterEach(() => { vi.unstubAllGlobals() })

it('prefers provider amounts, including zero, and marks mixed totals as estimated', () => {
  const billing = createTurnBilling(channel)
  billing.record({ ...turn, cost: { total: 0, totalFromProvider: true } }, weekend)
  expect(billing.resolve(turn)).toEqual({ source: 'reported', currency: 'USD', amount: 0 })
  billing.record({ ...turn, cost: { total: 0.02, totalFromProvider: true } }, weekend)
  expect(billing.resolve({ ...turn, total: 320 })?.amount).toBe(0.02)
  billing.record(call, weekend)
  expect(billing.resolve({ ...turn, total: 480 })).toEqual({ source: 'catalog', currency: 'USD', amount: 0.03 })
})

it.each([['CNY', 0.000141], ['USD', 0.00002115]] as const)('uses official %s rates including cached input', async (currency, amount) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ balance_infos: [{ currency }] })))
  const billing = createTurnBilling(channel)
  await billing.loadCurrency()
  billing.record(call, weekend)
  expect(billing.resolve(turn)).toEqual({ source: 'official', currency, amount })
  billing.record(call, Date.UTC(2026, 11, 25, 2))
  expect(billing.resolve({ ...turn, total: 320 })?.upperBound).toBeCloseTo(3 * amount, 10)
})

it('does not send gateway credentials to DeepSeek or guess a currency', async () => {
  const request = vi.fn()
  vi.stubGlobal('fetch', request)
  for (const config of [{ provider: 'opencode-go' }, { baseUrl: 'https://api.deepseek.com.example/v1' }]) {
    const billing = createTurnBilling({ ...channel, ...config })
    await billing.loadCurrency()
    billing.record(call, weekend)
    expect(billing.resolve(turn)?.source).toBe('catalog')
  }
  expect(request).not.toHaveBeenCalled()
})

it('omits partial or unavailable costs when currency lookup fails', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
  const billing = createTurnBilling(channel)
  await billing.loadCurrency()
  billing.record(call, weekend)
  expect(billing.resolve(turn)?.source).toBe('catalog')
  expect(billing.resolve({ ...turn, total: 320 })).toBeUndefined()
  billing.record({ ...turn, cost: { total: 0 } }, weekend)
  expect(billing.resolve({ ...turn, total: 320 })).toBeUndefined()
})
