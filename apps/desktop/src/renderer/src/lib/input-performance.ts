import type { DiagnosticsReport } from '@nioma/protocol'

const KEY = 'nioma.input-performance.v1'
const LIMIT = 10
const DURATION = 60_000

interface InputSample {
  delay: number
  frame: number
  messages: number
  composing: boolean
  running: boolean
}

type Environment = Pick<DiagnosticsReport['environment'], 'appVersion' | 'platform' | 'arch' | 'electron'>

function percentile(sorted: number[], fraction: number): number {
  return sorted[Math.ceil(sorted.length * fraction) - 1]!
}

const round = (value: number) => Math.round(value * 10) / 10

export function summarizeInputs(samples: InputSample[], cpu: number[]) {
  if (!samples.length) return null
  const frames = samples.map(s => s.frame).sort((a, b) => a - b)
  const delays = samples.map(s => s.delay).sort((a, b) => a - b)
  const messages = samples.map(s => s.messages)
  return {
    count: samples.length,
    composing: samples.filter(s => s.composing).length,
    running: samples.filter(s => s.running).length,
    minMessages: Math.min(...messages),
    maxMessages: Math.max(...messages),
    delayP95Ms: round(percentile(delays, 0.95)),
    frameP50Ms: round(percentile(frames, 0.5)),
    frameP95Ms: round(percentile(frames, 0.95)),
    frameMaxMs: round(frames.at(-1)!),
    slowCount: frames.filter(ms => ms >= 50).length,
    cpuIntervals: cpu.length,
    cpuMeanPercent: cpu.length ? round(cpu.reduce((sum, n) => sum + n, 0) / cpu.length) : null,
    cpuMaxPercent: cpu.length ? round(Math.max(...cpu)) : null,
  }
}

export type InputReport = Environment & NonNullable<ReturnType<typeof summarizeInputs>> & {
  startedAt: number
  durationSeconds: number
}

function readReports(): InputReport[] {
  try {
    const rows = JSON.parse(localStorage.getItem(KEY) ?? '[]')
    return Array.isArray(rows) ? rows.filter(row => row && typeof row.startedAt === 'number').slice(0, LIMIT) : []
  } catch {
    return []
  }
}

// 采样跨设置页挂载周期。只在开始、结束和清空时通知 UI，逐键不写盘、不发 IPC。
let state = { reports: readReports(), active: false, notice: '' }
const listeners = new Set<() => void>()
export const inputPerformanceSnapshot = () => state
export function subscribeInputPerformance(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

function publish(reports: InputReport[], notice = '') {
  if (reports !== state.reports) {
    try {
      if (reports.length) localStorage.setItem(KEY, JSON.stringify(reports))
      else localStorage.removeItem(KEY)
    } catch {
      notice = '本地存储不可用，变更仅在当前窗口生效。'
    }
  }
  state = { reports, active: !!session, notice }
  listeners.forEach(listener => listener())
}

interface Session {
  environment: Environment
  startedAt: number
  start: number
  samples: InputSample[]
  cpu: number[]
  inputs: number
  interval: number
  timeout: number
}
let session: Session | null = null

export function startInputPerformance(environment: Environment) {
  if (session) return
  const { appVersion, platform, arch, electron } = environment
  const current: Session = {
    environment: { appVersion, platform, arch, electron },
    start: performance.now(), startedAt: Date.now(), samples: [], cpu: [], inputs: 0,
    interval: window.setInterval(() => void poll(), 1000),
    timeout: window.setTimeout(stopInputPerformance, DURATION),
  }
  session = current
  // Electron 首次读取仅建立基线。只统计发生过输入的区间，排除浏览设置的空闲时间。
  let baseline = false
  let previous = 0
  let pending = false
  async function poll() {
    if (pending || session !== current) return
    pending = true
    const count = current.inputs
    try {
      const value = await window.nioma.diagnostics.rendererCpu()
      if (baseline && count > previous && value !== null) current.cpu.push(value)
      baseline = value !== null
    } catch {
      baseline = false
    } finally {
      previous = count
      pending = false
    }
  }
  void poll()
  publish(state.reports)
}

export function recordComposerInput(timeStamp: number, messages: number, composing: boolean, running: boolean) {
  const current = session
  if (!current || document.hidden || current.inputs >= 10000) return
  const start = performance.now()
  if (timeStamp < current.start || timeStamp > start) return
  current.inputs++
  // rAF 在绘制之前执行。记录回调实际开始时间，不能用帧起始时间代替。
  requestAnimationFrame(() => {
    if (current !== session || document.hidden) return
    current.samples.push({
      delay: start - timeStamp, frame: performance.now() - timeStamp, messages, composing, running,
    })
  })
}

export function stopInputPerformance() {
  const current = session
  if (!current) return
  session = null
  window.clearInterval(current.interval)
  window.clearTimeout(current.timeout)
  const summary = summarizeInputs(current.samples, current.cpu)
  if (!summary) return publish(state.reports, '没有采集到输入，请开始后回到对话框打字。')
  const report = {
    ...current.environment, startedAt: current.startedAt,
    durationSeconds: round((performance.now() - current.start) / 1000), ...summary,
  }
  publish([report, ...state.reports].slice(0, LIMIT))
}

export function clearInputPerformance() {
  publish([])
}
