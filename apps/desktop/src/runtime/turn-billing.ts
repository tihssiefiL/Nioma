import type { AgentChannel, Usage } from '@nioma/protocol'

type Billing = NonNullable<Usage['billing']>
type Currency = Billing['currency']
type CallUsage = Pick<Usage, 'input' | 'output' | 'cacheRead' | 'cacheWrite'> & {
  cost: { total: number; totalFromProvider?: boolean }
}

// https://api-docs.deepseek.com/zh-cn/quick_start/pricing
// https://api-docs.deepseek.com/quick_start/pricing
// 每百万 Token 空闲时段价格，依次为未命中、命中、输出。高峰价为两倍。
const rates = {
  flash: { CNY: [1, 0.02, 4], USD: [0.15, 0.003, 0.6] },
  pro: { CNY: [4.5, 0.15, 13.5], USD: [0.66, 0.022, 1.98] },
} as const

function officialModel(channel: AgentChannel) {
  if (channel.provider !== 'deepseek' || !/^https:\/\/api\.deepseek\.com(?:\/v1)?\/?$/.test(channel.baseUrl)) return
  if (channel.modelId === 'deepseek-v4-pro') return rates.pro
  if (['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp'].includes(channel.modelId)) return rates.flash
}

async function accountCurrency(key: string): Promise<Currency | undefined> {
  try {
    const response = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    })
    if (!response.ok) return
    const { balance_infos: balances } = await response.json() as { balance_infos?: { currency: string }[] }
    if (!Array.isArray(balances) || balances.length !== 1) return
    const currency = balances[0]?.currency
    if (currency === 'CNY' || currency === 'USD') return currency
  } catch {
    // 不保存余额，查询失败也不影响模型请求。
  }
}

// 周中高峰可能遇到中国法定节假日，无法确认时以区间展示。
function possiblePeak(time: number): boolean {
  const date = new Date(time)
  const hour = date.getUTCHours()
  return date.getUTCDay() % 6 !== 0 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))
}

export function createTurnBilling(channel: AgentChannel) {
  const prices = officialModel(channel)
  let currency: Currency | undefined
  let tokens = 0
  let reported = 0
  let allReported = true
  let missing = false
  let estimated = 0
  const calls: { usage: CallUsage; peak: boolean }[] = []
  return {
    async loadCurrency() {
      if (prices && channel.apiKey) currency = await accountCurrency(channel.apiKey)
    },
    record(usage: CallUsage, start: number) {
      const count = usage.input + usage.cacheRead + usage.cacheWrite + usage.output
      const { total, totalFromProvider } = usage.cost
      if (!count && !total && !totalFromProvider) return
      tokens += count
      const valid = Number.isFinite(total) && total >= 0
      if (totalFromProvider && valid) reported += total
      else {
        allReported = false
        if (!valid || !total) missing = true
        else estimated += total
        calls.push({ usage, peak: possiblePeak(start) })
      }
    },
    resolve(turn: Usage): Billing | undefined {
      if (tokens !== turn.total || (!tokens && !reported)) return
      if (allReported) return { source: 'reported', currency: 'USD', amount: reported }
      if (prices && currency && (!reported || currency === 'USD') && calls.every(c => !c.usage.cacheWrite)) {
        const [input, cached, output] = prices[currency]
        let amount = reported
        let extra = 0
        for (const { usage, peak } of calls) {
          const fee = (usage.input * input + usage.cacheRead * cached + usage.output * output) / 1e6
          amount += fee
          if (peak) extra += fee
        }
        return { source: 'official', currency, amount, ...(extra ? { upperBound: amount + extra } : {}) }
      }
      if (!missing && estimated > 0) {
        return { source: 'catalog', currency: 'USD', amount: reported + estimated }
      }
    },
  }
}
