import { useSyncExternalStore } from 'react'
import type { DiagnosticsReport } from '@nioma/protocol'
import { Button, confirm, notify } from '../ui'
import {
  clearInputPerformance, inputPerformanceSnapshot, startInputPerformance,
  stopInputPerformance, subscribeInputPerformance,
} from '../lib/input-performance'

export function InputPerformance({ environment }: { environment: DiagnosticsReport['environment'] }) {
  const { active, reports, notice } = useSyncExternalStore(subscribeInputPerformance, inputPerformanceSnapshot)
  const latest = reports[0]

  async function copy() {
    try {
      await window.nioma.clipboard.write(JSON.stringify({ inputPerformanceV1: reports }, null, 2))
      notify.success({ title: '已复制输入性能记录' })
    } catch {
      notify.error({ title: '复制输入性能记录失败' })
    }
  }

  async function clear() {
    if (await confirm({ title: '清空输入性能记录？', content: '本机保存的输入性能汇总将被删除。', okText: '清空' })) {
      clearInputPerformance()
    }
  }

  return (
    <section aria-label="输入性能">
      <h3>输入性能</h3>
      <p className="muted">
        开始后回到对话框连续打字，60 秒后自动结束。对比时请使用相同会话和输入法。
        仅在本机保留最近 10 次汇总，不记录输入内容。
      </p>
      <div className="settings-actions">
        <Button variant="primary" onClick={() => active ? stopInputPerformance() : startInputPerformance(environment)}>
          {active ? '结束采样' : '开始采样'}
        </Button>
        <Button variant="ghost" disabled={!latest} onClick={() => void copy()}>复制性能记录</Button>
        <Button variant="ghost" disabled={!latest || active} onClick={() => void clear()}>清空记录</Button>
      </div>
      <p className="muted" role="status">
        {active ? '正在采样，请返回对话输入文字。结束后可在这里查看结果。' :
          notice || (latest ? '以下为最近一次采样。' : '尚无输入性能记录。')}
      </p>
      {latest && <>
        <dl className="diagnostics-grid">
          <div><dt>输入到下一帧 P50 / P95</dt><dd>{latest.frameP50Ms} / {latest.frameP95Ms} ms</dd></div>
          <div><dt>最长延迟 / ≥ 50 ms 次数</dt><dd>{latest.frameMaxMs} ms / {latest.slowCount} 次</dd></div>
          <div><dt>输入事件到处理函数 P95</dt><dd>{latest.delayP95Ms} ms</dd></div>
          <div><dt>渲染进程 CPU 均值 / 峰值</dt><dd>{latest.cpuIntervals
            ? `${latest.cpuMeanPercent}% / ${latest.cpuMaxPercent}%（${latest.cpuIntervals} 段）` : '无完整采样区间'}</dd></div>
          <div><dt>输入事件 / 输入法组合中 / 任务运行中</dt><dd>{latest.count} / {latest.composing} / {latest.running}</dd></div>
          <div><dt>历史消息数 / 采样时长</dt><dd>{latest.minMessages}–{latest.maxMessages} 条 / {latest.durationSeconds} 秒</dd></div>
        </dl>
        <p className="muted">
          P95 表示 95% 的事件延迟不超过该值。下一帧按绘制前回调估算，不含屏幕显示耗时。
          CPU 每秒读取一次，仅统计有输入的区间，包含渲染进程的其他工作。
        </p>
        <h3>历次采样</h3>
        <ul className="diagnostics-list">
          {reports.map(row => (
            <li key={row.startedAt}>
              {new Date(row.startedAt).toLocaleString('zh-CN')} · v{row.appVersion} · {row.platform}/{row.arch}
              {' · '}{row.maxMessages} 条消息 · {row.count} 次输入 · P95 {row.frameP95Ms} ms
              {' · '}平均 CPU {row.cpuMeanPercent === null ? '—' : row.cpuMeanPercent + '%'}
            </li>
          ))}
        </ul>
      </>}
    </section>
  )
}
