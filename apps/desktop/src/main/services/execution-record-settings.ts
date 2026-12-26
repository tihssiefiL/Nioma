import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_EXECUTION_RECORD_SETTINGS,
  DEV_EXECUTION_RECORD_SETTINGS,
  sanitizeExecutionRecordSettings,
  type ExecutionCapturePolicy,
  type ExecutionRecordSettings,
} from '@nioma/protocol'
import { getConfigDir } from '../config-paths'
import { writeJsonFileAtomic } from '../storage/safe-file'

export interface ExecutionRecordSettingsStoreOptions {
  /** 设置文件路径；缺省在 `~/.nioma/execution-records/settings.json`。 */
  path?: string
  /** 开发模式保留完整调试能力：默认开启详细正文采集。 */
  devMode?: boolean
}

/**
 * 「执行记录」设置。
 *
 * 与 `ui.json` 分开：执行记录配置决定隐私采集边界与保留/容量策略，属于执行
 * 配置而不是界面偏好。读取时清洗越界值，文件损坏回落默认值而不是阻止启动。
 */
export class ExecutionRecordSettingsStore {
  private readonly storePath: string
  private readonly defaults: ExecutionRecordSettings

  constructor(options: ExecutionRecordSettingsStoreOptions = {}) {
    this.storePath =
      options.path ?? join(getConfigDir(), 'execution-records', 'settings.json')
    this.defaults = options.devMode
      ? { ...DEV_EXECUTION_RECORD_SETTINGS }
      : { ...DEFAULT_EXECUTION_RECORD_SETTINGS }
  }

  getDefaults(): ExecutionRecordSettings {
    return { ...this.defaults }
  }

  get(): ExecutionRecordSettings {
    if (!existsSync(this.storePath)) return { ...this.defaults }
    try {
      const raw: unknown = JSON.parse(readFileSync(this.storePath, 'utf8'))
      return sanitizeExecutionRecordSettings(raw, this.defaults)
    } catch {
      return { ...this.defaults }
    }
  }

  set(patch: Partial<ExecutionRecordSettings>): ExecutionRecordSettings {
    const next = sanitizeExecutionRecordSettings({ ...this.get(), ...patch }, this.defaults)
    writeJsonFileAtomic(this.storePath, next)
    return next
  }

  /** 本轮实际生效的采集策略；总开关关闭时详细开关全部收窄为 false。 */
  capturePolicy(): ExecutionCapturePolicy {
    const settings = this.get()
    const recordTimeline = settings.recordTimeline === true
    return {
      recordTimeline,
      requestBodies: recordTimeline && settings.saveRequestBodies === true,
      responseBodies: recordTimeline && settings.saveResponseBodies === true,
      toolDetails: recordTimeline && settings.saveToolDetails === true,
      redactSensitive: settings.redactSensitive !== false,
    }
  }
}
