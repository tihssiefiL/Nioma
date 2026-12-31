/**
 * e2e 验收的共用引导。
 *
 * 每个验收脚本都需要同一套准备：隔离的 home、从开发目录复制凭据、造项目与会话、
 * 启动 Electron、等待一轮对话结束、读工具步骤与回复。以前这些在
 * `e2e-page.ts` 与 `e2e-trigger.ts` 里各写一遍，改一处就要抄两份。
 *
 * 这里只做「准备与读状态」，不涉及任何被验证的业务逻辑 —— 断言仍留在各脚本里。
 */

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { _electron as electron, type ElectronApplication, type Page } from 'playwright'
import { ResourceScope, type CleanupReport } from './agent-eval/resource-lifecycle'
import { EvalRunRegistry, isValidOwnedTempPath } from './agent-eval/round22/residual-registry'
import { ensureLocalhostNoProxy } from './agent-eval/round22/runtime-env'

/** 一轮对话的最终状态与产物。 */
export interface TurnOutcome {
  /** 会话终态，形如 `user:63:none,assistant:120:done`。 */
  state: string
  /** 最后一段非空 assistant 文本。 */
  answer: string
  /** 本轮新增的工具步骤名（按出现顺序）。 */
  steps: string[]
  /** 是否发生过未预期的审批/提问弹窗（已自动拒绝/跳过）。 */
  dialogs: number
}

export interface HarnessOptions {
  /** 临时目录前缀，便于在 /tmp 里辨认来源。 */
  prefix: string
  /**
   * 不读取真实渠道凭据：使用占位渠道跳过首次引导，不发任何模型请求。
   * 终端、Git 等不涉及模型链路的脚本用这个模式。
   */
  noCredentials?: boolean
  /** 额外临时项目（多项目场景，例如终端跨项目保留）。 */
  extraProjects?: Array<{
    id: string
    name: string
    files?: Record<string, string>
    dirs?: string[]
  }>
  /** 指定安装版可执行文件；缺省用开发构建 out/main/index.js。 */
  exe?: string
  /** 启动后等待的就绪条件；缺省等待对话页出现。 */
  ready?: { text?: string; selector?: string }
  /** 写入 ui.json 的初始界面偏好（theme / selection 等）。 */
  uiPrefs?: Record<string, unknown>
  /** 主项目 id；缺省为 `<prefix>-project`。 */
  projectId?: string
  /** 项目根下要预置的文件：相对路径 → 内容。 */
  projectFiles?: Record<string, string>
  /** 需要预建的空目录（相对项目根）。 */
  projectDirs?: string[]
  /** 要全局启用的内置技能名；会写进 skills-index.json。 */
  enabledSkills?: string[]
  /**
   * 把项目放进仓库内（`apps/desktop/.<prefix>-project-*`）。
   * 需要项目里能解析到仓库依赖时用（例如测试文件 import @playwright/test）。
   */
  projectInRepo?: boolean
  /** 仓库根；projectInRepo 时用来定位落点。 */
  repoRoot?: string
  /**
   * 延迟复制凭据到隔离 home：在隔离目录、零重试配置与本地代理准备完成后再注入，
   * 尽量缩短真实凭据在临时目录的停留时间。
   */
  deferCredentials?: boolean
  /** 凭据来源 home（离线启动验证使用合成来源，绝不读取真实用户凭据）。 */
  credentialsSourceHome?: string
  /** 合成凭据模式：本地测试场景不使用真实钥匙串/NIOMA_E2E_REAL_KEYCHAIN。 */
  syntheticCredentials?: boolean
  /** 测试注入：替换 Electron 启动器，用于稳定复现启动失败阶段。 */
  electronLauncher?: HarnessElectronLauncher
}

export interface HarnessLaunchInput {
  executablePath?: string
  args: string[]
  env: Record<string, string>
}

export type HarnessElectronLauncher = (
  input: HarnessLaunchInput,
) => Promise<{ app: ElectronApplication; page: Page }>

export interface Harness {
  home: string
  /** 主项目根目录。 */
  project: string
  /** 所有项目（含额外项目）：id → 根目录。 */
  projects: Record<string, string>
  env: Record<string, string>
  /** 凭据是否已注入隔离 home（延迟注入/无凭据模式可检查）。 */
  credentialsInstalled(): boolean
  /** 延迟复制凭据到隔离 home；可重复调用。 */
  installCredentials(): void
  launch(): Promise<{ app: ElectronApplication; page: Page }>
  /** 释放本次 harness 创建的全部隔离资源（幂等，返回逐项清理结果）。 */
  cleanup(): CleanupReport
}

/** 临时 home 的凭据来源：优先开发目录，其次正式目录。 */
function credentialsHome(): string {
  const devHome = join(homedir(), '.nioma-dev')
  if (existsSync(join(devHome, 'channels.json'))) return devHome
  const realHome = join(homedir(), '.nioma')
  if (existsSync(join(realHome, 'channels.json'))) return realHome
  throw new Error('缺少可用的渠道配置：请先在应用里保存渠道与 Key（~/.nioma-dev 或 ~/.nioma）')
}

/** 新版受保护凭据布局：独立数据密钥（safeStorage 包装）、版本指针、密文。 */
const PROTECTED_CREDENTIAL_FILES = ['secret-keys.json', 'secrets.state.json', 'secrets.v2.json'] as const
/** 旧版布局：明文 master.key 与 v1 密文，只用于来源尚未升级的机器。 */
const LEGACY_CREDENTIAL_FILES = ['secrets.json', 'master.key'] as const

/**
 * 复制渠道与凭据到隔离 home。
 *
 * 新版包装密钥由 Electron safeStorage 保护，按 OS 用户（钥匙串 / DPAPI /
 * 密钥环）而非配置目录绑定，所以同一用户下换 home 仍能解开。源目录还是旧版
 * 时原样复制，由应用启动时自动迁移。
 */
export function copyCredentialFiles(sourceHome: string, targetHome: string): void {
  const channels = join(sourceHome, 'channels.json')
  if (!existsSync(channels)) {
    throw new Error(`缺少 ${channels}，请先在应用里保存渠道与 Key`)
  }
  const hasProtected =
    existsSync(join(sourceHome, 'secret-keys.json')) && existsSync(join(sourceHome, 'secrets.v2.json'))
  const hasLegacy =
    existsSync(join(sourceHome, 'secrets.json')) && existsSync(join(sourceHome, 'master.key'))
  if (!hasProtected && !hasLegacy) {
    throw new Error(
      `缺少凭据文件：${sourceHome} 需要受保护凭据（${PROTECTED_CREDENTIAL_FILES.join('/')}）或旧版凭据（${LEGACY_CREDENTIAL_FILES.join('/')}）`,
    )
  }
  copyFileSync(channels, join(targetHome, 'channels.json'))
  try {
    chmodSync(join(targetHome, 'channels.json'), 0o600)
  } catch {
    // 某些文件系统不支持 chmod；不阻断复制。
  }
  for (const file of [...PROTECTED_CREDENTIAL_FILES, ...LEGACY_CREDENTIAL_FILES]) {
    const from = join(sourceHome, file)
    if (!existsSync(from)) continue
    const target = join(targetHome, file)
    copyFileSync(from, target)
    try {
      chmodSync(target, 0o600)
    } catch {
      // 某些文件系统不支持 chmod；不阻断复制。
    }
  }
}

/** 当前生效的密文文件：有版本指针时为新版 secrets.v2.json，否则为旧版 secrets.json。 */
export interface StoredSecretFile {
  file: 'secrets.json' | 'secrets.v2.json'
  container: Record<string, unknown>
  entries: Record<string, string>
  formatPrefix: 'v1.' | 'v2.'
}

/** 读取隔离 home 的生效密文（用于检查前缀与克隆一个密文条目做第二渠道）。 */
export function readStoredSecretFile(home: string): StoredSecretFile {
  if (existsSync(join(home, 'secrets.state.json'))) {
    const file = 'secrets.v2.json'
    const container = JSON.parse(readFileSync(join(home, file), 'utf8')) as Record<string, unknown>
    const entries = (container.entries ?? {}) as Record<string, string>
    return { file, container, entries, formatPrefix: 'v2.' }
  }
  const file = 'secrets.json'
  const container = JSON.parse(readFileSync(join(home, file), 'utf8')) as Record<string, unknown>
  return { file, container, entries: container as Record<string, string>, formatPrefix: 'v1.' }
}

/** 把克隆后的密文写回生效密文文件（v2 的 entries 与 container.entries 同一对象）。 */
export function writeStoredSecretFile(home: string, stored: StoredSecretFile): void {
  writeFileSync(join(home, stored.file), JSON.stringify(stored.container))
}

/** 准备隔离环境：凭据复制、项目与会话预置、技能启用。 */
export function prepareHarness(options: HarnessOptions): Harness {
  // 本机 inspector 与本地服务不应走外部代理；仅作用于当前进程及隔离应用。
  ensureLocalhostNoProxy(process.env)
  const registry = new EvalRunRegistry({ runId: `harness-${options.prefix}` })
  const scope = new ResourceScope(`e2e-harness:${options.prefix}`, { autoRegister: true })
  const ownedPaths: Array<{ path: string; kind: string }> = []
  let cleanupIndex = 0

  const trackPath = (path: string, kind: string, containsCredentials: boolean): void => {
    const isOwned = isValidOwnedTempPath(path)
    ownedPaths.push({ path, kind })
    cleanupIndex += 1
    const stepId = `remove:${kind}:${cleanupIndex}`
    scope.register(stepId, kind, () => {
      try {
        rmSync(path, { recursive: true, force: true })
      } catch (error) {
        throw new Error(
          `清理 ${kind} 失败（${path}）：${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (isOwned) {
        try {
          registry.untrack(path)
        } catch (error) {
          throw new Error(
            `撤销临时资源登记失败（${path}）：${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    })
    if (isOwned) {
      try {
        registry.track(path, { kind, containsCredentials })
      } catch (error) {
        throw new Error(
          `登记临时资源失败（${path}）：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
  }

  const attachFailureContext = (error: unknown, report: CleanupReport, paths: Array<{ path: string; kind: string }>): void => {
    if (error && typeof error === 'object') {
      const record = error as Record<string, unknown>
      record.ownedPaths = paths.map((item) => item.path)
      record.cleanupReport = report
      if (report.failures.length > 0) record.cleanupFailures = report.failures
    }
    if (report.failures.length > 0) {
      console.error(`[e2e-harness] 初始化失败后的清理存在失败项：${report.failures.join('；')}`)
    }
  }

  let home = ''
  let project = ''
  let credentialsInstalled = false

  const installCredentials = (): void => {
    if (options.noCredentials || credentialsInstalled) return
    if (isValidOwnedTempPath(home)) {
      // 复制前先标记：即使复制中途失败，残留 home 也可能已包含部分凭据文件。
      try {
        registry.track(home, { kind: 'isolated-home', containsCredentials: true })
      } catch (error) {
        throw new Error(
          `登记含凭据隔离 home 失败（${home}）：${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    const source = options.credentialsSourceHome ?? credentialsHome()
    copyCredentialFiles(source, home)
    credentialsInstalled = true
  }

  try {
    home = mkdtempSync(join(tmpdir(), `nioma-${options.prefix}-home-`))
    chmodSync(home, 0o700)
    trackPath(home, 'isolated-home', false)
    const projectParent = options.projectInRepo ? join(options.repoRoot ?? resolve('.'), 'apps', 'desktop') : tmpdir()
    if (options.projectInRepo) mkdirSync(projectParent, { recursive: true })
    project = mkdtempSync(join(projectParent, `.${options.prefix}-project-`))
    chmodSync(project, 0o700)
    trackPath(project, 'project-dir', false)

    if (options.noCredentials) {
      // 无凭据模式在读取真实渠道配置前分支：占位渠道只为跳过首次引导。
      const now = Date.now()
      writeFileSync(
        join(home, 'channels.json'),
        JSON.stringify([
          {
            id: `${options.prefix}-placeholder-channel`,
            provider: 'openai',
            label: '占位渠道',
            baseUrl: 'https://example.invalid/v1',
            models: ['placeholder-model'],
            createdAt: now,
            updatedAt: now,
          },
        ]),
        { encoding: 'utf8', mode: 0o600 },
      )
    } else if (!options.deferCredentials) {
      installCredentials()
    }

    for (const dir of options.projectDirs ?? []) {
      mkdirSync(join(project, dir), { recursive: true })
    }
    for (const [relative, content] of Object.entries(options.projectFiles ?? {})) {
      const target = join(project, relative)
      mkdirSync(dirname(target), { recursive: true })
      writeFileSync(target, content)
    }

    const projectId = options.projectId ?? `${options.prefix}-project`
    const projects: Record<string, string> = { [projectId]: project }
    const projectEntries = [
      {
        id: projectId,
        name: `${options.prefix} 项目`,
        root: project,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
    ]
    for (const extra of options.extraProjects ?? []) {
      const root = mkdtempSync(join(tmpdir(), `nioma-${options.prefix}-${extra.id}-`))
      chmodSync(root, 0o700)
      trackPath(root, 'extra-project-dir', false)
      for (const dir of extra.dirs ?? []) mkdirSync(join(root, dir), { recursive: true })
      for (const [relative, content] of Object.entries(extra.files ?? {})) {
        const target = join(root, relative)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, content)
      }
      projects[extra.id] = root
      projectEntries.push({
        id: extra.id,
        name: extra.name,
        root,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
    }
    if (options.enabledSkills && options.enabledSkills.length > 0) {
      writeFileSync(
        join(home, 'skills-index.json'),
        JSON.stringify({
          version: 1,
          entries: options.enabledSkills.map((name) => ({
            name,
            source: 'builtin',
            global: true,
            installedAt: Date.now(),
          })),
        }),
      )
    }

    const now = Date.now()
    writeFileSync(
      join(home, 'projects.json'),
      JSON.stringify({
        version: 1,
        projects: projectEntries,
        sessions: [
          {
            id: 'default',
            projectId,
            mode: 'agent',
            title: '默认会话',
            channelId: '',
            modelId: '',
            status: 'idle',
            createdAt: now,
            updatedAt: now,
          },
        ],
      }),
    )
    writeFileSync(
      join(home, 'ui.json'),
      JSON.stringify({
        theme: 'dark',
        selection: { mode: 'agent', projectId, sessionId: 'default' },
        ...(options.uiPrefs ?? {}),
      }),
    )

    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(process.env)) {
      if (value === undefined) continue
      // 宿主要是本身就跑在 Pi/Nioma 会话里（例如被桌面端 Agent 调用），这些
      // 变量会把隔离测试的 Agent 指回宿主真实 ~/.nioma 或会话文件；隔离夹具
      // 必须清掉它们，由被测应用自己设置 PI_CODING_AGENT_DIR。
      if (key.startsWith('PI_')) continue
      env[key] = value
    }
    // 本机 inspector / 本地代理请求不被外部 HTTP 代理劫持；只修改子进程环境。
    ensureLocalhostNoProxy(env)
    env.NIOMA_HOME = home
    env.NIOMA_E2E_BACKGROUND ??= '1'
    // Electron userData 也放在隔离 home 内，避免受限环境无法写系统 Application Support。
    env.NIOMA_E2E_USER_DATA_DIR = join(home, 'electron-user-data')
    // 启动自动查新发现新版会把界面带到「设置 → 关于」，脚本都从对话页出发，这里关掉。
    env.NIOMA_DISABLE_UPDATE_CHECK = '1'
    if (!options.noCredentials && !options.syntheticCredentials) {
      // 复制的真实凭据由系统钥匙串保护；Playwright 默认注入 --use-mock-keychain，
      // 会让 safeStorage 用 mock key 解密而失败（渠道显示未配置 API Key）。
      // 仅自动化夹具在需要真实凭据时显式要求应用恢复系统钥匙串。
      env.NIOMA_E2E_REAL_KEYCHAIN = '1'
    }
    delete env.ELECTRON_RENDERER_URL

    const defaultLauncher: HarnessElectronLauncher = async (input) => {
      const app = input.executablePath
        ? await electron.launch({ executablePath: input.executablePath, env: input.env })
        : await electron.launch({ args: input.args, env: input.env })
      let page: Page
      try {
        page = await app.firstWindow()
        await page.waitForLoadState('domcontentloaded')
        if (options.ready?.selector) {
          await page.locator(options.ready.selector).first().waitFor({ timeout: 30_000 })
        } else {
          await page.getByText(options.ready?.text ?? '文件与命令工具已启用').waitFor({ timeout: 30_000 })
        }
      } catch (error) {
        let closeFailure: string | undefined
        try {
          await app.close()
        } catch (closeError) {
          closeFailure = closeError instanceof Error ? closeError.message : String(closeError)
          console.error(`[e2e-harness] 启动后加载失败且关闭 Electron 失败：${closeFailure}`)
        }
        if (error && typeof error === 'object' && closeFailure) {
          const record = error as Record<string, unknown>
          record.cleanupFailures = [closeFailure]
        }
        throw error
      }
      return { app, page }
    }

    const harness: Harness = {
      home,
      project,
      projects,
      env,
      credentialsInstalled() {
        return credentialsInstalled
      },
      installCredentials,
      async launch() {
        if (!options.noCredentials && !credentialsInstalled) installCredentials()
        // 受限 CI/沙箱环境（无系统权限初始化 Chromium sandbox）由脚本显式开启；
        // 普通本地开发与正式运行不设置该环境变量，保持默认沙箱。
        const isolationArgs = env.NIOMA_E2E_NO_SANDBOX === '1' ? ['--no-sandbox', '--disable-gpu'] : []
        const launcher = options.electronLauncher ?? defaultLauncher
        const input: HarnessLaunchInput = {
          ...(options.exe ? { executablePath: options.exe } : {}),
          args: options.exe ? [...isolationArgs] : [...isolationArgs, resolve('apps/desktop/out/main/index.js')],
          env,
        }
        return launcher(input)
      },
      cleanup() {
        const report = scope.disposeSync()
        registry.finish()
        return report
      },
    }
    return harness
  } catch (error) {
    const report = scope.disposeSync()
    registry.finish()
    attachFailureContext(error, report, ownedPaths)
    throw error
  }
}

/** 等应用空闲：界面上没有正在跑的轮次。 */
export async function waitForIdle(page: Page): Promise<void> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    const state = await page.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
    )
    if (!state.includes(':streaming')) return
    await page.waitForTimeout(200)
  }
}

/**
 * 点击发送后必须先等到本轮真的开始流式。
 *
 * 否则上一轮留下的 `:done` 会让「轮询到终态」立刻返回，脚本误以为本轮已完成，
 * 读到的是上一轮的回复 —— 这是最容易让验收假通过的地方。
 */
export async function waitForStreamingStart(page: Page, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const state = await page.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
    )
    if (state.includes(':streaming')) return
    await page.waitForTimeout(200)
  }
  throw new Error('点击发送后 60s 内未观察到流式输出，本轮可能没有启动')
}

/** 轮询到终态；顺手处理未预期的审批/提问弹窗，避免它们把一轮挂死。 */
export async function waitForTurnEnd(
  page: Page,
  timeoutMs: number,
  options?: {
    /** 提问弹窗的答案；给了就照答，没给才跳过。模拟真实用户，而不是逼模型猜。 */
    answer?: string
    onDialog?: (kind: 'approval' | 'ask') => void
    /** 轮询期间回调（评测夹具用：观察到特定工具步骤后注入并发修改等）。 */
    onPoll?: () => Promise<void> | void
  },
): Promise<string> {
  const onDialog = options?.onDialog
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await options?.onPoll?.()
    } catch {
      // 夹具回调不能中断等待终态
    }
    const state = await page.evaluate(
      () => document.querySelector('.chat')?.getAttribute('data-state') ?? '',
    )
    if (state.endsWith(':done') || state.endsWith(':failed') || state.endsWith(':stopped')) return state

    const approval = page.locator('.interaction-card.approval')
    if ((await approval.count()) > 0) {
      onDialog?.('approval')
      await page.getByRole('button', { name: '拒绝' }).click()
      await approval.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
    }
    const ask = page.locator('.interaction-card.ask')
    if ((await ask.count()) > 0) {
      onDialog?.('ask')
      if (options?.answer) {
        // 真实用户会补充信息；跳过会让模型在信息缺失时被迫自行决定。
        // 面板是逐题作答：填当前题 → 下一题/提交回答 → 复核页「确认提交」。
        // 面板可能有多题，且第一节常是选项题（按钮就是选项）。
        // 每题：能填自定义就填，能点选项就点一个，然后「下一题 / 提交回答」前进，
        // 最后在复核页「确认提交」。点错顺序会让面板挂着，整轮超时。
        for (let guard = 0; guard < 10; guard += 1) {
          if ((await ask.count()) === 0) break

          const confirm = page.getByRole('button', { name: '确认提交' })
          if ((await confirm.count()) > 0) {
            await confirm.first().click()
            break
          }

          const input = page.locator('.interaction-custom').first()
          if ((await input.count()) > 0) {
            const current = await input.inputValue().catch(() => '')
            if (!current) await input.fill(options.answer)
          } else {
            // 纯选项题：选第一个有效选项（标题按钮 1..5 之类也算）。
            const option = ask.locator('button').filter({ hasNotText: /下一题|上一题|提交回答|全部跳过/ }).first()
            if ((await option.count()) > 0) await option.click().catch(() => undefined)
          }

          const next = page.getByRole('button', { name: '下一题' })
          if ((await next.count()) > 0) {
            await next.first().click()
            continue
          }
          const submitAnswer = page.getByRole('button', { name: '提交回答' })
          if ((await submitAnswer.count()) > 0) {
            await submitAnswer.first().click()
            continue
          }
          break
        }
      } else {
        await page.getByRole('button', { name: '全部跳过' }).first().click()
        const confirmSkip = page.getByRole('button', { name: '确认跳过' })
        if ((await confirmSkip.count()) > 0) await confirmSkip.first().click()
      }
      await ask.waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {})
    }
    await page.waitForTimeout(200)
  }
  return 'timeout'
}

/** 最后一段非空 assistant 文本；跳过「思考中…」占位。 */
export async function lastAssistantText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const nodes = document.querySelectorAll('.message.assistant .message-text')
    for (let index = nodes.length - 1; index >= 0; index--) {
      const text = nodes[index]?.textContent ?? ''
      if (text.trim() && text.trim() !== '思考中…') return text
    }
    return ''
  })
}

/** 当前可见的工具步骤名（工具过程块折叠时为空）。 */
export async function visibleStepNames(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll('.step-item .step-name')].map((el) => el.textContent ?? ''),
  )
}

/** 工具过程在轮次结束后默认折叠，点开最新一块再读。 */
export async function expandLastSteps(page: Page): Promise<void> {
  const header = page.locator('.steps-header')
  if ((await header.count()) === 0) return
  await header.last().click()
  await page.waitForTimeout(200)
}

/**
 * 跑一轮完整对话：发送 → 等流式开始 → 等终态 → 读回复与本轮步骤。
 *
 * `steps` 是本轮新增的那一段（按发送前的步骤数切片），跨轮比较时不会把
 * 上一轮的步骤混进来。
 */
export async function ask(
  page: Page,
  prompt: string,
  timeoutMs = 300_000,
  /** 模型提问时的答复；不给就跳过。 */
  reply?: string,
  /** 轮询期间回调（评测夹具注入并发修改等）。 */
  hooks?: { onPoll?: () => Promise<void> | void },
): Promise<TurnOutcome> {
  await waitForIdle(page)
  await expandLastSteps(page).catch(() => undefined)
  const before = (await visibleStepNames(page)).length

  await page.fill('.composer textarea', prompt)
  await page.getByRole('button', { name: '发送' }).click()

  let dialogs = 0
  await waitForStreamingStart(page)
  const state = await waitForTurnEnd(page, timeoutMs, {
    ...(reply ? { answer: reply } : {}),
    onDialog: () => {
      dialogs += 1
    },
    ...(hooks?.onPoll ? { onPoll: hooks.onPoll } : {}),
  })

  await expandLastSteps(page).catch(() => undefined)
  const all = await visibleStepNames(page)
  const answer = await lastAssistantText(page)

  return { state, answer, steps: all.slice(before), dialogs }
}

/**
 * 本次会话真正加载过哪些技能。
 *
 * 不能按「正文里是否出现技能名」判断：技能正文会互相提及（page-audit 里写着
 * 「那属于 test-automation」），一搜就误判成另一个技能。skill 工具的返回固定以
 * `# 技能：<name>` 开头，认这个标记才准。
 */
export async function loadedSkills(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const outputs = [...document.querySelectorAll('.step-output')].map((el) => el.textContent ?? '')
    const names = new Set<string>()
    for (const text of outputs) {
      for (const match of text.matchAll(/技能：([A-Za-z0-9][A-Za-z0-9_-]{0,63})/g)) {
        if (match[1]) names.add(match[1])
      }
    }
    return [...names]
  })
}
