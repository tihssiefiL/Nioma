import { useEffect, useState } from 'react'
import {
  DEFAULT_ANALYSIS_BUDGET,
  MAX_ANALYSIS_ROUNDS,
  MAX_EXPERTS_PER_ANALYSIS,
  type AnalysisBudget,
} from '@nioma/protocol'
import { formatIpcError } from '../lib/ipc-error'
import { notifySettingsSaved } from '../lib/settings-feedback'
import { Checkbox, Select } from '../ui'

/** 单波超时的档位：够跑一次测试，也够等一次方案审批，不给人无限细调的负担。 */
const TIMEOUT_PRESETS: ReadonlyArray<number> = [5, 10, 20, 30, 45, 60]

function rangeOptions(max: number, unit: string): Array<{ value: string; label: string }> {
  return Array.from({ length: max }, (_, index) => ({
    value: String(index + 1),
    label: `${index + 1} ${unit}`,
  }))
}

/**
 * 需求分析的执行预算。
 *
 * 这些上限由宿主强制，不是写给模型看的建议：计划里模型自己声明的「预算」
 * 一律不作数，派发波次、并发与等待上限都从这里取。改动即时保存，下一次
 * 派发生效，不必重启。
 */
export function AnalysisBudgetPanel(): React.JSX.Element {
  const [budget, setBudget] = useState<AnalysisBudget>(DEFAULT_ANALYSIS_BUDGET)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let cancelled = false
    void window.nioma.analysis
      .budget()
      .then((value) => {
        if (!cancelled) setBudget(value)
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(formatIpcError(cause, '读取执行预算失败'))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [])

  async function save(patch: Partial<AnalysisBudget>, label: string): Promise<void> {
    const previous = budget
    // 先改显示值，保存失败再退回：设置页的其它面板也是这个节奏。
    setBudget({ ...budget, ...patch })
    setError('')
    try {
      const next = await window.nioma.analysis.setBudget(patch)
      setBudget(next)
      notifySettingsSaved(label)
    } catch (cause) {
      setBudget(previous)
      setError(formatIpcError(cause, '保存执行预算失败'))
    }
  }

  const timeoutOptions = TIMEOUT_PRESETS.includes(budget.waveTimeoutMinutes)
    ? TIMEOUT_PRESETS
    : [...TIMEOUT_PRESETS, budget.waveTimeoutMinutes].sort((a, b) => a - b)

  return (
    <section className="settings-block">
      <header className="settings-block-header">
        <div>
          <h2>执行预算</h2>
          <p className="muted">
            需求分析会派子会话去评估与实施，这里的上限由宿主强制，模型在计划里自己写的预算不作数。
            保存在本机（~/.nioma/analysis-budget.json），改完下一次派发即生效。
          </p>
        </div>
      </header>

      {error ? <div className="alert error">{error}</div> : null}

      {loading ? (
        <p className="muted">正在读取执行预算…</p>
      ) : (
        <div className="setting-rows">
          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">专家人数上限</div>
              <div className="setting-row-hint">
                一次分析最多几位专家参与，同时也是并发子会话的上限；默认{' '}
                {DEFAULT_ANALYSIS_BUDGET.maxExperts} 位
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="专家人数上限"
                value={String(budget.maxExperts)}
                options={rangeOptions(MAX_EXPERTS_PER_ANALYSIS, '位')}
                onChange={(value) => void save({ maxExperts: Number(value) }, `专家上限 ${value} 位`)}
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">讨论轮次上限</div>
              <div className="setting-row-hint">
                追问与讨论最多几轮，到顶就收口出计划，避免无限聊下去；默认{' '}
                {DEFAULT_ANALYSIS_BUDGET.maxRounds} 轮
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="讨论轮次上限"
                value={String(budget.maxRounds)}
                options={rangeOptions(Math.max(8, MAX_ANALYSIS_ROUNDS), '轮')}
                onChange={(value) => void save({ maxRounds: Number(value) }, `讨论轮次 ${value} 轮`)}
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">单波并发上限</div>
              <div className="setting-row-hint">
                一波最多同时派几个子会话。可写任务始终一波一个（工作区没有隔离），这个值只影响只读任务
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="单波并发上限"
                value={String(budget.maxPerWave)}
                options={rangeOptions(MAX_EXPERTS_PER_ANALYSIS, '个')}
                onChange={(value) => void save({ maxPerWave: Number(value) }, `单波并发 ${value} 个`)}
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">单波等待上限</div>
              <div className="setting-row-hint">
                超过这个时间仍未报完成的子会话按超时处理；写任务要跑测试、也可能等你审批方案，别设太短
              </div>
            </div>
            <div className="setting-row-actions">
              <Select
                aria-label="单波等待上限"
                value={String(budget.waveTimeoutMinutes)}
                options={timeoutOptions.map((value) => ({
                  value: String(value),
                  label: `${value} 分钟`,
                }))}
                onChange={(value) =>
                  void save({ waveTimeoutMinutes: Number(value) }, `单波上限 ${value} 分钟`)
                }
              />
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">独立验收</div>
              <div className="setting-row-hint">
                实施完成后另派一个子会话，只跑计划申报过的命令并记录真实退出码。关闭后报告里只有执行子会话的自报结论
              </div>
            </div>
            <div className="setting-row-actions">
              <Checkbox
                checked={budget.runVerification}
                onChange={(checked) =>
                  void save({ runVerification: checked }, checked ? '已开启独立验收' : '已关闭独立验收')
                }
              >
                启用
              </Checkbox>
            </div>
          </div>

          <div className="setting-row">
            <div className="setting-row-text">
              <div className="setting-row-title">恢复默认</div>
              <div className="setting-row-hint">
                {DEFAULT_ANALYSIS_BUDGET.maxExperts} 位专家、{DEFAULT_ANALYSIS_BUDGET.maxRounds} 轮讨论、
                单波 {DEFAULT_ANALYSIS_BUDGET.maxPerWave} 个、{DEFAULT_ANALYSIS_BUDGET.waveTimeoutMinutes}{' '}
                分钟、开启独立验收
              </div>
            </div>
            <div className="setting-row-actions">
              <button
                type="button"
                className="ghost"
                onClick={() => void save(DEFAULT_ANALYSIS_BUDGET, '执行预算已恢复默认')}
              >
                恢复默认
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  )
}