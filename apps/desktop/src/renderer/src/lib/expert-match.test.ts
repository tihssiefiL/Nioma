import { describe, expect, it } from 'vitest'
import type { ExpertProfile, ProjectStack } from '@nioma/protocol'
import { explainExpert, recommendExpertIds, recommendExperts, scoreExpert } from './expert-match'

function expert(id: string, capabilities: string[]): ExpertProfile {
  return {
    id,
    name: id,
    description: '',
    category: 'engineering',
    systemPrompt: '',
    capabilities,
    limitations: [],
    allowedTools: ['read'],
    writeScope: 'readonly',
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
  }
}

const frontend = expert('frontend', ['frontend', 'ui', 'accessibility'])
const backend = expert('backend', ['backend', 'api', 'auth'])
const data = expert('data', ['database', 'migration'])
const architect = expert('architect', ['architecture', 'trade-off'])
const product = expert('product', ['product', 'requirements'])
const linux = expert('linux', ['linux', 'distro', 'package-manager', 'systemd'])
const ops = expert('ops', ['ops', 'deployment', 'scripting', 'backup', 'monitoring'])
const middleware = expert('middleware', ['middleware', 'service-config', 'reverse-proxy', 'tls'])
const container = expert('container', ['container', 'docker', 'kubernetes', 'cluster'])
const roster = [product, frontend, backend, data, architect, linux, ops, middleware, container]

describe('scoreExpert', () => {
  it('scores the expert whose capabilities match the requirement topic', () => {
    expect(scoreExpert('给页面加一个筛选面板，调整按钮样式', frontend)).toBeGreaterThan(0)
    expect(scoreExpert('给页面加一个筛选面板，调整按钮样式', backend)).toBe(0)
  })

  it('returns zero for an empty requirement instead of matching everything', () => {
    expect(scoreExpert('   ', frontend)).toBe(0)
  })
})

describe('recommendExpertIds', () => {
  it('preselects the frontend expert for a UI request', () => {
    expect(recommendExpertIds('给首页加一个筛选面板，点按钮展开', roster)[0]).toBe('frontend')
  })

  it('preselects the backend expert for an API request', () => {
    expect(recommendExpertIds('给上传接口加鉴权与超时重试', roster)[0]).toBe('backend')
  })

  // 同一件事在不同发行版上做法不同：这类需求不该只拉一位「接口专家」。
  it('preselects both the distro and middleware experts for a per-distro install', () => {
    const picked = recommendExpertIds('在 CentOS 上用 dnf 装 nginx 并配反向代理', roster)
    expect(picked).toContain('linux')
    expect(picked).toContain('middleware')
  })

  it('routes deployment work to the ops expert instead of the API expert', () => {
    expect(recommendExpertIds('把服务部署到生产环境', roster)[0]).toBe('ops')
    expect(recommendExpertIds('写个备份脚本并配 cron 定时任务', roster)[0]).toBe('ops')
  })

  it('routes clustered workloads to the container expert', () => {
    expect(recommendExpertIds('k8s 集群滚动升级时探针一直失败', roster)[0]).toBe('container')
  })

  // 「安装」这类通用词不进关键词表：装个依赖不该把中间件专家拉进阵容。
  it('does not treat a generic install as middleware work', () => {
    const picked = recommendExpertIds('安装依赖后打包一下', roster)
    expect(picked).not.toContain('middleware')
  })

  it('falls back to clarification roles when no topic matches', () => {
    const picked = recommendExpertIds('把这件事做得更好一点', roster)
    expect(picked).toContain('product')
    expect(picked).not.toContain('data')
  })

  it('returns nothing before a requirement is written', () => {
    expect(recommendExpertIds('', roster)).toEqual([])
  })

  it('respects the limit and keeps the order stable for ties', () => {
    const picked = recommendExpertIds('界面和接口都要改', roster, 2)
    expect(picked).toHaveLength(2)
    expect(picked[0]).toBe('frontend')
    expect(picked[1]).toBe('backend')
  })
})

/**
 * 项目栈是第二路信号：只看需求文本时，Java 项目的需求里出现「页面」就把前端
 * 专家排到第一，而项目里根本没有前端代码。这里钉的是「栈事实能进推荐与理由」。
 */
describe('explainExpert with a project stack', () => {
  const javaStack: ProjectStack = {
    root: '/tmp/java-demo',
    languages: ['java'],
    frameworks: ['backend', 'database', 'spring-boot'],
    tools: ['maven', 'docker'],
    signals: ['pom.xml', 'Dockerfile'],
  }

  it('explains a requirement hit in the user’s own words', () => {
    const result = explainExpert('给页面加一个筛选面板', frontend)
    expect(result.score).toBeGreaterThan(0)
    expect(result.reasons.some((reason) => reason.startsWith('需求提到「'))).toBe(true)
  })

  it('adds stack evidence on top of the requirement score', () => {
    const without = explainExpert('接口要加一个批量导出', backend)
    const withStack = explainExpert('接口要加一个批量导出', backend, javaStack)
    expect(withStack.score).toBeGreaterThan(without.score)
    expect(withStack.reasons).toContain('项目依赖 backend')
    // 需求理由仍然在：栈是补充依据，不是替换。
    expect(withStack.reasons.some((reason) => reason.startsWith('需求提到「'))).toBe(true)
  })

  it('brings the backend expert into a Java project even when the text only says 页面', () => {
    const picked = recommendExperts('给页面加一个筛选面板', roster, javaStack)
    const ids = picked.map((item) => item.id)
    // 改造前 backend 完全不命中，用户看不到「这其实是个 Java 项目」这条依据。
    expect(ids).toContain('backend')
    const backendPick = picked.find((item) => item.id === 'backend')
    expect(backendPick?.reasons).toContain('项目依赖 backend')
    // 前端仍然排在前面：用户明确说要做的事比项目里恰好有什么更能决定请谁。
    expect(ids[0]).toBe('frontend')
  })

  it('does not turn a TypeScript stack into a frontend recommendation', () => {
    const tsStack: ProjectStack = {
      root: '/tmp/ts',
      languages: ['typescript'],
      frameworks: [],
      tools: ['bun'],
      signals: ['package.json'],
    }
    // ts/js 故意不映射成 frontend：后端服务也写 TypeScript，映射了等于人人都是前端。
    expect(explainExpert('整理一下这段逻辑', frontend, tsStack).score).toBe(0)
  })

  it('deduplicates stack reasons so one tag does not flood the card', () => {
    const result = explainExpert('随便做点什么', backend, javaStack)
    const backendReasons = result.reasons.filter((reason) => reason.includes('backend'))
    expect(backendReasons).toHaveLength(1)
  })

  it('keeps the clarification fallback with a readable reason when nothing matches', () => {
    // 这两位的能力都不在 Java 画像里，需求也没命中主题：两路皆空才走兜底。
    const picked = recommendExperts('帮我看看这件事', [frontend, architect], javaStack)
    expect(picked.every((item) => item.score === 0)).toBe(true)
    expect(picked.map((item) => item.id)).toEqual(['architect'])
    expect(picked[0]?.reasons).toEqual(['先把需求与取舍讲清楚'])
  })

  it('still returns nothing before a requirement is written, and honours the limit', () => {
    expect(recommendExperts('   ', roster, javaStack)).toEqual([])
    expect(recommendExperts('界面和接口都要改', roster, javaStack, 1)).toHaveLength(1)
    // 旧入口带上画像后行为一致。
    expect(recommendExpertIds('界面和接口都要改', roster, 2, javaStack)).toEqual(
      recommendExperts('界面和接口都要改', roster, javaStack, 2).map((item) => item.id),
    )
  })
})
