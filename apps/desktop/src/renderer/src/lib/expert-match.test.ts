import { describe, expect, it } from 'vitest'
import type { ExpertProfile } from '@nioma/protocol'
import { recommendExpertIds, scoreExpert } from './expert-match'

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
