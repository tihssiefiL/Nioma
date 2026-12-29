/**
 * 真实评测隔离环境的运行时零重试配置与校验（Round 22.2 第二阶段）。
 *
 * 关键点：
 * - Pi SDK 默认 retry.enabled=true / maxRetries=3；仅靠 BudgetController.maxRetries=0
 *   约束不到 Pi 运行时。因此必须在隔离 home 的 Pi agentDir 下、SettingsManager 创建之前
 *   写入全局 settings.json，显式关闭 SDK 自动重试与 Provider 层重试；
 * - 校验必须通过真实 Pi SettingsManager 加载读取（不检查配置文件字面内容充数）；
 * - 项目级 `.pi/settings.json` 会在设置合并中覆盖全局值，因此必须按「全局 + 任务项目」
 *   的真实合并结果校验；不一致时拒绝执行；
 * - 只操作隔离评测 home，拒绝写入用户真实配置目录。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import {
  EVAL_TRACE_HEADERS,
  EVAL_TRACE_VERSION,
  parseEvalTraceJsonl,
  type EvalTraceRecord,
} from '../../../../apps/desktop/src/main/services/eval-request-trace'

export { EVAL_TRACE_HEADERS, EVAL_TRACE_VERSION, parseEvalTraceJsonl, type EvalTraceRecord }

export const STRICT_RETRY_ENV = 'NIOMA_EVAL_STRICT_RETRY'
export const EVAL_RETRY_DIAGNOSTICS_FILE = 'eval-runtime-retry.json'
export const EVAL_REQUEST_TRACE_FILE = 'eval-request-trace.jsonl'

export interface LoadedRetryPolicy {
  enabled: boolean
  maxRetries: number
  baseDelayMs: number
  maxAgentDelayMs: number
  providerMaxRetries?: number
  providerMaxRetryDelayMs: number
  cacheWarmingMode: string
  agentDir: string
  cwd: string
  globalSettingsPath: string
  projectSettingsPath: string
  projectSettingsFilePresent: boolean
}

export interface StrictRetryVerification {
  ok: boolean
  issues: string[]
}

export interface RuntimeRetryDiagnostics {
  version?: number
  strict?: boolean
  ok?: boolean
  issues?: string[]
  loaded?: {
    enabled?: boolean
    maxRetries?: number
    providerMaxRetries?: number | null
    baseDelayMs?: number
    maxAgentDelayMs?: number
    providerMaxRetryDelayMs?: number
  }
  autoRetryStartEvents?: number
  autoRetryEndEvents?: number
  cacheWarmingMode?: string
  sessionsVerified?: number
  agentDir?: string
  cwd?: string
  verifiedAt?: number
}

/** 用户真实配置目录，评测隔离配置绝不能写入这里。 */
function realUserHomes(): string[] {
  return [resolve(join(homedir(), '.nioma')), resolve(join(homedir(), '.nioma-dev'))]
}

export function isIsolatedEvalHome(home: string): boolean {
  const target = resolve(home)
  for (const real of realUserHomes()) {
    if (target === real) return false
    if (target.startsWith(`${real}/`)) return false
  }
  return true
}

export function assertIsolatedEvalHome(home: string): void {
  if (!home || !isIsolatedEvalHome(home)) {
    throw new Error(`拒绝在非隔离目录写入评测运行时重试配置：${home || '(空路径)'}`)
  }
}

/** 写入隔离 home 的 Pi 全局 settings.json（保留其他设置，只强制覆盖 retry 策略）。 */
export function configureEvalRuntimeRetrySettings(home: string): {
  agentDir: string
  settingsPath: string
} {
  assertIsolatedEvalHome(home)
  const agentDir = join(home, 'pi')
  mkdirSync(agentDir, { recursive: true })
  const settingsPath = join(agentDir, 'settings.json')
  let existing: Record<string, unknown> = {}
  if (existsSync(settingsPath)) {
    const raw = readFileSync(settingsPath, 'utf8')
    if (raw.trim().length > 0) {
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (error) {
        throw new Error(
          `隔离 home 的 pi/settings.json 不是合法 JSON，无法保证零重试策略：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>
      } else {
        throw new Error('隔离 home 的 pi/settings.json 顶层不是对象，无法保证零重试策略')
      }
    }
  }
  const existingRetry =
    existing.retry && typeof existing.retry === 'object' && !Array.isArray(existing.retry)
      ? (existing.retry as Record<string, unknown>)
      : {}
  const existingProvider =
    existingRetry.provider && typeof existingRetry.provider === 'object' && !Array.isArray(existingRetry.provider)
      ? (existingRetry.provider as Record<string, unknown>)
      : {}
  const next = {
    ...existing,
    // idle 缓存预热会重放请求（额外请求/费用路径），严格评测隔离关闭。
    cacheWarming: 'off',
    retry: {
      ...existingRetry,
      enabled: false,
      maxRetries: 0,
      // 若隔离失效导致重试意外发生，0 延迟让回归测试立即暴露，而不是等待 2s 退避。
      baseDelayMs: 0,
      maxAgentDelayMs: 0,
      provider: {
        ...existingProvider,
        maxRetries: 0,
      },
    },
  }
  writeFileSync(settingsPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return { agentDir, settingsPath }
}

/** 通过真实 Pi SDK SettingsManager 加载并读取生效的重试配置（全局 + 项目级合并）。 */
export function loadRetryPolicyFromPi(agentDir: string, cwd: string): LoadedRetryPolicy {
  const settingsManager = pi.SettingsManager.create(cwd, agentDir)
  const retry = settingsManager.getRetrySettings()
  const provider = settingsManager.getProviderRetrySettings()
  const cacheWarmingMode = settingsManager.getCacheWarmingMode()
  return {
    enabled: retry.enabled,
    maxRetries: retry.maxRetries,
    baseDelayMs: retry.baseDelayMs,
    maxAgentDelayMs: retry.maxAgentDelayMs,
    ...(provider.maxRetries !== undefined ? { providerMaxRetries: provider.maxRetries } : {}),
    providerMaxRetryDelayMs: provider.maxRetryDelayMs,
    cacheWarmingMode,
    agentDir,
    cwd,
    globalSettingsPath: join(agentDir, 'settings.json'),
    projectSettingsPath: join(cwd, '.pi', 'settings.json'),
    projectSettingsFilePresent: existsSync(join(cwd, '.pi', 'settings.json')),
  }
}

export function evaluateStrictRetryPolicy(
  policy: Pick<LoadedRetryPolicy, 'enabled' | 'maxRetries' | 'providerMaxRetries'> &
    Partial<Pick<LoadedRetryPolicy, 'cacheWarmingMode'>>,
): StrictRetryVerification {
  const issues: string[] = []
  if (policy.enabled !== false) {
    issues.push(`retry.enabled=${String(policy.enabled)}（要求 false）`)
  }
  if (policy.maxRetries !== 0) {
    issues.push(`retry.maxRetries=${String(policy.maxRetries)}（要求 0）`)
  }
  if (policy.providerMaxRetries !== 0) {
    issues.push(`retry.provider.maxRetries=${String(policy.providerMaxRetries)}（要求 0）`)
  }
  if (policy.cacheWarmingMode !== undefined && policy.cacheWarmingMode !== 'off') {
    issues.push(`cacheWarming=${String(policy.cacheWarmingMode)}（要求 off，避免空闲缓存预热重放额外请求）`)
  }
  return { ok: issues.length === 0, issues }
}

/** 写入严格策略并用真实 SDK 读取验证（配置后立即校验）。 */
export function configureAndVerifyEvalRetryPolicy(home: string, cwd: string): {
  agentDir: string
  settingsPath: string
  policy: LoadedRetryPolicy
  verification: StrictRetryVerification
} {
  const { agentDir, settingsPath } = configureEvalRuntimeRetrySettings(home)
  const policy = loadRetryPolicyFromPi(agentDir, cwd)
  const verification = evaluateStrictRetryPolicy(policy)
  return { agentDir, settingsPath, policy, verification }
}

export function describeStrictRetryPolicy(policy: LoadedRetryPolicy): string {
  return `enabled=${String(policy.enabled)} maxRetries=${String(policy.maxRetries)} provider.maxRetries=${String(policy.providerMaxRetries)} cacheWarming=${policy.cacheWarmingMode} baseDelayMs=${policy.baseDelayMs}（Pi SettingsManager 实际加载：${policy.globalSettingsPath}${policy.projectSettingsFilePresent ? ` + 项目级 ${policy.projectSettingsPath}` : ''}）`
}

/** 预检使用：在独立临时隔离 home 中配置并用真实 Pi SDK 验证（不触碰任何真实目录）。 */
export function buildRuntimeRetryPreflightEvidence(): {
  ok: boolean
  issues: string[]
  loaded: LoadedRetryPolicy
  sdkDefault: { enabled: boolean; maxRetries: number; providerMaxRetries?: number }
  detail: string
} {
  const root = mkdtempSync(join(tmpdir(), 'nioma-r22-retry-preflight-'))
  try {
    const home = join(root, 'home')
    const project = join(root, 'project')
    mkdirSync(project, { recursive: true })
    const { policy, verification } = configureAndVerifyEvalRetryPolicy(home, project)
    const sdkDefault = pi.SettingsManager.inMemory()
    const defaultRetry = sdkDefault.getRetrySettings()
    const defaultProvider = sdkDefault.getProviderRetrySettings()
    const result = {
      ok: verification.ok && policy.enabled === false && policy.maxRetries === 0 && policy.providerMaxRetries === 0,
      issues: verification.issues,
      loaded: policy,
      sdkDefault: {
        enabled: defaultRetry.enabled,
        maxRetries: defaultRetry.maxRetries,
        ...(defaultProvider.maxRetries !== undefined ? { providerMaxRetries: defaultProvider.maxRetries } : {}),
      },
      detail: verification.ok
        ? `真实 Pi SettingsManager 加载：${describeStrictRetryPolicy(policy)}；SDK 默认 enabled=${defaultRetry.enabled}/maxRetries=${defaultRetry.maxRetries} 已被隔离配置覆盖`
        : `运行时重试策略不是零重试：${verification.issues.join('；')}`,
    }
    try {
      rmSync(root, { recursive: true, force: true })
    } catch (error) {
      result.ok = false
      result.issues.push(
        `预检临时目录清理失败（${root}）：${error instanceof Error ? error.message : String(error)}`,
      )
    }
    return result
  } catch (error) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch (cleanupError) {
      console.error(
        `[runtime-retry] 预检异常后的临时目录清理失败（${root}）：${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
      )
    }
    throw error
  }
}

export function readRuntimeRetryDiagnostics(home: string): RuntimeRetryDiagnostics | null {
  const file = join(home, EVAL_RETRY_DIAGNOSTICS_FILE)
  if (!existsSync(file)) return null
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as RuntimeRetryDiagnostics
    }
  } catch {
    // ignore
  }
  return null
}

export function readEvalRequestTraceRecords(home: string): EvalTraceRecord[] {
  const file = join(home, EVAL_REQUEST_TRACE_FILE)
  if (!existsSync(file)) return []
  try {
    return parseEvalTraceJsonl(readFileSync(file, 'utf8'))
  } catch {
    return []
  }
}
