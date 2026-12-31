import { expect, it } from 'vitest'
import { chartPath } from './ResourceMonitor'

function point(ts: number, total: number, boot = 1) {
  const values = { total, main: total, renderer: 0, agent: 0 }
  return { ts, boot, memory: values, cpu: values }
}

it('重启和长时间漏采均断开曲线', () => {
  const points = [point(0, 3), point(10000, 5), point(40000, 4), point(42000, 2, 2)]
  expect(chartPath(points, 'memory', 'total', 0, 50000, 5).match(/M/g)).toHaveLength(3)
})

it('长时间窗口合并同列采样时保留峰值', () => {
  const points = [point(0, 0), point(2000, 10), point(4000, 0)]
  expect(chartPath(points, 'cpu', 'main', 0, 86400000, 10)).toContain('V4.00V98.00')
})
