import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_ANALYSIS_BUDGET,
  sanitizeAnalysisBudget,
  type AnalysisBudget,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

/**
 * 需求分析的宿主预算。
 *
 * 为什么不塞进 `ui.json`：那份文件是界面偏好（主题、列宽、草稿），由渲染层
 * 频繁局部写入；预算是**执行上限**，由主进程在派发前读取。混在一起会让一次
 * 拖动列宽也重写执行配置，也让「谁能改上限」这件事变得含糊。
 *
 * 计划里的 `budget` 字段是模型写的散文，读起来像承诺但不约束任何代码。真正
 * 生效的上限只有这里：用户在设置页调整，主进程读取，模型改不了它。
 *
 * 纯文件存储、不 import electron，因此可以单测，也能在 app.whenReady 之前使用。
 */
export class AnalysisBudgetStore {
  private readonly storePath: string

  constructor(storePath: string = join(getConfigDir(), 'analysis-budget.json')) {
    this.storePath = storePath
  }

  /**
   * 读取当前预算。
   *
   * 文件缺失、损坏、字段越界一律回落默认值而不是抛错：预算读不出来时应当
   * 按保守默认继续跑，而不是让整次分析无法派发。
   */
  get(): AnalysisBudget {
    if (!existsSync(this.storePath)) return { ...DEFAULT_ANALYSIS_BUDGET }
    try {
      return sanitizeAnalysisBudget(JSON.parse(readFileSync(this.storePath, 'utf8')))
    } catch {
      return { ...DEFAULT_ANALYSIS_BUDGET }
    }
  }

  /**
   * 局部更新：只覆盖显式传入的字段，越界值收进合法区间。
   *
   * 与读取共用同一个清洗函数，避免「写进去的」和「读出来的」是两套口径。
   */
  set(patch: Partial<AnalysisBudget>): AnalysisBudget {
    const next = sanitizeAnalysisBudget({ ...this.get(), ...patch })
    writeJsonFileAtomic(this.storePath, next)
    return next
  }
}