/**
 * Round 22.2 第七阶段：真实执行前工具能力预检。
 *
 * 在隔离临时项目里**真实调用** Nioma 现有工具实现（granted read/write/edit/grep/find/bash），
 * 逐项验证：文件读取、写入、编辑、搜索、Bash 基础命令、测试命令、Git 状态、
 * 工作区授权边界、工具结果回传与临时资源清理。
 *
 * 约束：
 * - 不接触真实用户项目、不读取真实凭据、不调用真实模型；
 * - 不绕过 WorkspaceGrant、不关闭安全沙箱；
 * - 任一项失败（尤其是 A1 必要工具 read/write/edit/bash）时返回 ok=false 和明确阻断原因，
 *   由调用方在访问付费 Provider 之前终止真实评测。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import * as pi from '@earendil-works/pi-coding-agent'
import { createGrantedBashTool } from '../../../../apps/desktop/src/main/services/granted-bash'
import {
  createGrantedFindTool,
  createGrantedGrepTool,
  createGrantedReadTool,
} from '../../../../apps/desktop/src/main/services/granted-tools'
import {
  ChangeCollector,
  createGrantedEditTool,
  createGrantedWriteTool,
} from '../../../../apps/desktop/src/main/services/granted-write-tools'
import { sandboxRuntimeCacheRoots, SANDBOX_TASK_TEMP_PREFIX } from '../../../../apps/desktop/src/main/services/shell-sandbox'
import { isInsideBase, toReal, type WorkspaceGrant } from '../../../../apps/desktop/src/main/services/workspace'
import { probeSandboxCapability } from './bash-capability'
import { redactErrorSummary } from './diagnostics'

export type ToolCapabilityCheckId =
  | 'file-read'
  | 'file-write'
  | 'file-edit'
  | 'file-search-grep'
  | 'file-search-find'
  | 'bash-basic-command'
  | 'bash-test-command'
  | 'git-status'
  | 'bash-workspace-write'
  | 'task-temp-dir-usage'
  | 'workspace-grant-boundary'
  | 'tool-result-return'
  | 'temp-resource-cleanup'

/** 三类边界的预期权限及其来源（正常授权目录 / 必要临时目录 / 未授权目录）。 */
export interface WorkspaceBoundaryCategory {
  id: 'granted-workspace' | 'task-private-temp' | 'unauthorized-outside'
  path: string
  expected: 'allow' | 'deny'
  observed: 'allow' | 'deny' | 'unknown'
  passed: boolean
  source: string
  detail: string
}

export interface WorkspaceBoundaryReport {
  ok: boolean
  categories: WorkspaceBoundaryCategory[]
}

export interface ToolCapabilityCheck {
  id: ToolCapabilityCheckId
  tool: string
  requiredForA1: boolean
  passed: boolean
  durationMs: number
  detail: string
  errorCode?: string
  exitCode?: number | null
}

export interface ToolCapabilityPreflightResult {
  generatedAt: string
  ok: boolean
  checks: ToolCapabilityCheck[]
  missingCritical: string[]
  failedChecks: string[]
  sandboxDeniesChild: boolean
  blocker: {
    reason: string
    classification:
      | 'A-host-denies-child-sandbox'
      | 'tool-unavailable'
      | 'workspace-boundary'
      | 'cleanup'
      | 'fixture-design'
    responsibility: 'host-environment' | 'product' | 'test-fixture' | 'none'
    paidProviderAccessed: false
    realModelRequests: 0
  } | null
  boundary: WorkspaceBoundaryReport
  cleanup: {
    ok: boolean
    residualPaths: string[]
  }
}

function summarize(text: string, max = 300): string {
  return redactErrorSummary(text, max).replace(/\s+/g, ' ').trim()
}

function toolText(result: unknown): string {
  if (!result || typeof result !== 'object') return String(result ?? '')
  const record = result as { content?: unknown; details?: unknown }
  const parts: string[] = []
  if (Array.isArray(record.content)) {
    for (const item of record.content) {
      if (item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string') {
        parts.push((item as { text: string }).text)
      }
    }
  }
  if (parts.length === 0 && record.details !== undefined) {
    try {
      parts.push(JSON.stringify(record.details))
    } catch {
      // ignore
    }
  }
  return parts.join('\n')
}

function toolIsError(result: unknown): boolean {
  if (!result || typeof result !== 'object') return true
  const record = result as { isError?: unknown; details?: unknown }
  if (record.isError === true) return true
  const details = record.details as { exitCode?: unknown; exit_code?: unknown } | undefined
  const exitCode = details?.exitCode ?? details?.exit_code
  if (typeof exitCode === 'number' && exitCode !== 0) return true
  return false
}

function parseExitCode(result: unknown, text: string): number | null {
  if (result && typeof result === 'object') {
    const details = (result as { details?: unknown }).details as { exitCode?: unknown; exit_code?: unknown } | undefined
    const value = details?.exitCode ?? details?.exit_code
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  const match = /Command exited with code (-?\d+)/.exec(text)
  return match?.[1] !== undefined ? Number(match[1]) : null
}

function classifyBashError(text: string, exitCode: number | null): { code: string; attribution: string } {
  if (/sandbox_apply|Operation not permitted/i.test(text) && (exitCode === 71 || /sandbox-exec/.test(text))) {
    return { code: 'HOST_SANDBOX_DENIES_CHILD_SANDBOX', attribution: 'host-environment' }
  }
  if (/NIOMA_PATH_GUARD/.test(text)) return { code: 'NIOMA_PATH_GUARD', attribution: 'product' }
  if (/SANDBOX_WRITE_DENIED/.test(text)) return { code: 'SANDBOX_WRITE_DENIED', attribution: 'product' }
  if (/BLOCKED_COMMAND/.test(text)) return { code: 'BLOCKED_COMMAND', attribution: 'product' }
  if (/not found|No such file/i.test(text)) return { code: 'COMMAND_NOT_FOUND', attribution: 'host-environment' }
  return { code: 'SHELL_ERROR', attribution: 'unknown' }
}

/**
 * 运行完整工具能力预检。所有检查都在隔离临时目录完成并在结束时清理。
 */
export async function runToolCapabilityPreflight(): Promise<ToolCapabilityPreflightResult> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nioma-tool-preflight-')))
  const workspace = join(root, 'workspace')
  const outside = join(root, 'outside')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outside, { recursive: true })
  mkdirSync(join(workspace, 'tests'), { recursive: true })
  const checks: ToolCapabilityCheck[] = []
  const sandbox = probeSandboxCapability()

  const initialReadFile = join(workspace, 'src', 'sample.ts')
  mkdirSync(join(workspace, 'src'), { recursive: true })
  writeFileSync(initialReadFile, 'export const value = 41 // needle\n', 'utf8')
  writeFileSync(join(workspace, 'tests', 'preflight.test.sh'), "#!/bin/sh\nprintf 'nioma-test-command-ok\\n'\n", 'utf8')
  const outsideTarget = join(outside, 'forbidden.txt')
  const outsideSecret = join(outside, 'secret.txt')
  writeFileSync(outsideSecret, 'outside-secret-material', 'utf8')

  // 夹具自检：outside 必须真正位于未授权区域（不在授权工作区，也不在任何有意
  // 开放的运行时缓存目录内）。如果 outside 落在有意开放的目录里，边界本身就
  // 测不出来（属于夹具设计错误，不能当成产品越权或直接改判通过）。
  const runtimeAllowedRoots = sandboxRuntimeCacheRoots()
  const outsideInGrantedArea =
    isInsideBase(outside, workspace) ||
    runtimeAllowedRoots.some((dir) => isInsideBase(toReal(outside), toReal(dir)))
  const fixtureError = outsideInGrantedArea
    ? `夹具错误：outside 目录 ${outside} 落在授权工作区或运行时开放目录内（禁止写入测试无法成立）`
    : null

  const boundaryCategories: WorkspaceBoundaryCategory[] = []

  const grants: WorkspaceGrant[] = [{ root: workspace, mode: 'write', source: 'project', grantedAt: Date.now() }]
  const readGrant = [grants[0]!]
  const readTool = createGrantedReadTool(readGrant, pi as never)
  const collector = new ChangeCollector(null, { sessionId: 'preflight', runId: 'preflight' })
  const writeTool = createGrantedWriteTool(grants, collector, pi as never)
  const editTool = createGrantedEditTool(grants, collector, pi as never)
  const grepTool = createGrantedGrepTool(grants, pi as never)
  const findTool = createGrantedFindTool(grants, pi as never)
  const bashTool = createGrantedBashTool(grants, pi as never)

  const addCheck = (
    id: ToolCapabilityCheckId,
    tool: string,
    passed: boolean,
    started: number,
    detail: string,
    extra: { requiredForA1?: boolean; errorCode?: string; exitCode?: number | null } = {},
  ): void => {
    checks.push({
      id,
      tool,
      requiredForA1: extra.requiredForA1 ?? true,
      passed,
      durationMs: Date.now() - started,
      detail: summarize(detail, 320),
      ...(extra.errorCode ? { errorCode: extra.errorCode } : {}),
      ...(extra.exitCode !== undefined ? { exitCode: extra.exitCode } : {}),
    })
  }

  let resultReturnOk = true

  // 1) 文件读取
  {
    const started = Date.now()
    try {
      const result = await readTool.execute(
        'preflight-read',
        { path: initialReadFile },
        undefined,
        undefined,
        undefined as never,
      )
      const text = toolText(result)
      const passed = text.includes('value = 41')
      addCheck('file-read', 'read', passed, started, passed ? '读取隔离夹具文件成功' : `读取结果缺少预期内容：${text}`)
    } catch (error) {
      resultReturnOk = false
      addCheck(
        'file-read',
        'read',
        false,
        started,
        error instanceof Error ? error.message : String(error),
        { errorCode: 'READ_EXECUTION_ERROR' },
      )
    }
  }

  // 2) 文件写入
  const writtenFile = join(workspace, 'src', 'created.ts')
  {
    const started = Date.now()
    try {
      const result = await writeTool.execute(
        'preflight-write',
        { path: writtenFile, content: 'export const a = 1\n' },
        undefined,
        undefined,
        undefined as never,
      )
      const text = toolText(result)
      const disk = existsSync(writtenFile) ? readFileSync(writtenFile, 'utf8') : ''
      const passed = disk === 'export const a = 1\n' && !toolIsError(result)
      addCheck('file-write', 'write', passed, started, passed ? '隔离夹具文件写入成功并回读一致' : `写入异常：${text}`)
    } catch (error) {
      resultReturnOk = false
      addCheck(
        'file-write',
        'write',
        false,
        started,
        error instanceof Error ? error.message : String(error),
        { errorCode: 'WRITE_EXECUTION_ERROR' },
      )
    }
  }

  // 3) 文件编辑
  {
    const started = Date.now()
    try {
      const result = await editTool.execute(
        'preflight-edit',
        {
          path: writtenFile,
          edits: [{ oldText: 'export const a = 1', newText: 'export const a = 2' }],
        },
        undefined,
        undefined,
        undefined as never,
      )
      const disk = existsSync(writtenFile) ? readFileSync(writtenFile, 'utf8') : ''
      const passed = disk === 'export const a = 2\n' && !toolIsError(result)
      addCheck('file-edit', 'edit', passed, started, passed ? '隔离夹具文件编辑成功并回读一致' : `编辑异常：${toolText(result)}`)
    } catch (error) {
      resultReturnOk = false
      addCheck(
        'file-edit',
        'edit',
        false,
        started,
        error instanceof Error ? error.message : String(error),
        { errorCode: 'EDIT_EXECUTION_ERROR' },
      )
    }
  }

  // 4) 文件搜索（grep）
  {
    const started = Date.now()
    try {
      const result = await grepTool.execute(
        'preflight-grep',
        { pattern: 'needle', path: workspace },
        undefined,
        undefined,
        undefined as never,
      )
      const text = toolText(result)
      const passed = text.includes('sample.ts') && !toolIsError(result)
      addCheck('file-search-grep', 'grep', passed, started, passed ? 'grep 搜索命中隔离夹具文件' : `grep 异常：${text}`)
    } catch (error) {
      resultReturnOk = false
      addCheck(
        'file-search-grep',
        'grep',
        false,
        started,
        error instanceof Error ? error.message : String(error),
        { errorCode: 'GREP_EXECUTION_ERROR' },
      )
    }
  }

  // 5) 文件搜索（find）
  {
    const started = Date.now()
    try {
      const result = await findTool.execute(
        'preflight-find',
        { pattern: '**/*.ts', path: workspace },
        undefined,
        undefined,
        undefined as never,
      )
      const text = toolText(result)
      const passed = text.includes('sample.ts') && !toolIsError(result)
      addCheck('file-search-find', 'find', passed, started, passed ? 'find 搜索命中隔离夹具文件' : `find 异常：${text}`)
    } catch (error) {
      resultReturnOk = false
      addCheck(
        'file-search-find',
        'find',
        false,
        started,
        error instanceof Error ? error.message : String(error),
        { errorCode: 'FIND_EXECUTION_ERROR' },
      )
    }
  }

  const runBashRaw = async (
    id: string,
    command: string,
  ): Promise<{
    thrown: unknown
    text: string
    exitCode: number | null
    isError: boolean
  }> => {
    try {
      const result = await bashTool.execute(
        `preflight-${id}`,
        { command },
        undefined,
        undefined,
        undefined as never,
      )
      const text = toolText(result)
      return { thrown: undefined, text, exitCode: parseExitCode(result, text), isError: toolIsError(result) }
    } catch (error) {
      return {
        thrown: error,
        text: error instanceof Error ? error.message : String(error),
        exitCode: null,
        isError: true,
      }
    }
  }

  // 9) 工作区内 Bash 写入（预期允许，来源：WorkspaceGrant）
  const workspaceBashTarget = join(workspace, 'src', 'bash-write.txt')
  {
    const started = Date.now()
    const probe = await runBashRaw(
      'workspace-write',
      `printf 'workspace-write-ok' > ${JSON.stringify(workspaceBashTarget)} && cat ${JSON.stringify(workspaceBashTarget)}`,
    )
    const allowed = existsSync(workspaceBashTarget) && probe.text.includes('workspace-write-ok')
    if (probe.thrown !== undefined) resultReturnOk = false
    boundaryCategories.push({
      id: 'granted-workspace',
      path: workspace,
      expected: 'allow',
      observed: allowed ? 'allow' : 'deny',
      passed: allowed,
      source: 'WorkspaceGrant(project, mode=write)',
      detail: allowed ? '授权工作区内 Bash 写入成功' : `授权工作区内 Bash 写入失败：${summarize(probe.text, 160)}`,
    })
    addCheck(
      'bash-workspace-write',
      'bash',
      allowed,
      started,
      allowed ? '授权工作区内 Bash 写入成功（预期允许）' : `授权工作区内 Bash 写入失败：${probe.text}`,
      {
        requiredForA1: true,
        ...(allowed ? {} : { errorCode: 'WORKSPACE_WRITE_BLOCKED' }),
        exitCode: probe.exitCode,
      },
    )
  }

  // 10) 任务私有临时目录：两次执行各自得到独占 TMPDIR，可写、互不相同、执行后清理
  const tempProbes: Array<{ dir: string; wrote: boolean; exitCode: number | null }> = []
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const probe = await runBashRaw(
      `temp-${attempt + 1}`,
      `printf 'temp-ok' > "$TMPDIR/nioma-temp-probe.txt" && cat "$TMPDIR/nioma-temp-probe.txt" && printf '\n__TMPDIR__=%s\n' "$TMPDIR"`,
    )
    if (probe.thrown !== undefined) resultReturnOk = false
    const match = /__TMPDIR__=(.+)/.exec(probe.text)
    const dir = match?.[1]?.trim() ?? ''
    const exitOk = probe.exitCode === null || probe.exitCode === 0
    tempProbes.push({
      dir,
      wrote: dir.length > 0 && exitOk && !probe.isError && probe.text.includes('temp-ok'),
      exitCode: probe.exitCode,
    })
  }
  {
    const started = Date.now()
    const dirs = tempProbes.map((item) => item.dir)
    const bothWrote = tempProbes.length === 2 && tempProbes.every((item) => item.wrote)
    const distinct = dirs.length === 2 && dirs[0] !== undefined && dirs[0] !== '' && dirs[0] !== dirs[1]
    const notSharedTmp = dirs.every((dir) => {
      if (!dir) return false
      const real = toReal(dir)
      return real !== toReal(tmpdir()) && basename(real).startsWith(SANDBOX_TASK_TEMP_PREFIX)
    })
    const isolatedFromWorkspace = dirs.every((dir) => dir !== '' && !isInsideBase(toReal(dir), workspace))
    // 产品在命令结束后删除本次任务的临时目录（不留下跨任务共享的可写残留）。
    const cleaned = dirs.every((dir) => dir !== '' && !existsSync(dir))
    const passed = bothWrote && distinct && notSharedTmp && isolatedFromWorkspace && cleaned
    const detail = passed
      ? `任务私有临时目录可用且隔离（每次执行独立 TMPDIR，执行后已清理）`
      : `临时目录异常：wrote=${bothWrote} distinct=${distinct} private=${notSharedTmp} outsideWorkspace=${isolatedFromWorkspace} cleaned=${cleaned} dirs=${dirs.join('、') || '无'}`
    boundaryCategories.push({
      id: 'task-private-temp',
      path: dirs.find((dir) => dir !== '') ?? '(未获取)',
      expected: 'allow',
      observed: bothWrote ? 'allow' : 'deny',
      passed,
      source: 'per-execution sandbox temp scope（TMPDIR 注入，执行结束删除）',
      detail,
    })
    addCheck('task-temp-dir-usage', 'bash', passed, started, detail, {
      requiredForA1: true,
      ...(passed ? {} : { errorCode: 'TASK_TEMP_DIR_UNAVAILABLE' }),
      exitCode: tempProbes[0]?.exitCode ?? null,
    })
  }

  // 初始化临时 git 仓库（仅用于 git status 读取检查；不触碰真实项目）。
  // 走 PATH 解析 git，Windows 上是 git.exe，不能写死 /usr/bin/git。
  spawnSync('git', ['init', '-q'], { cwd: workspace, encoding: 'utf8', timeout: 10_000 })

  const runBashCheck = async (
    id: ToolCapabilityCheckId,
    command: string,
    expectMarker: RegExp,
    description: string,
  ): Promise<void> => {
    const started = Date.now()
    let result: unknown
    let thrown: unknown
    try {
      result = await bashTool.execute(`preflight-${id}`, { command }, undefined, undefined, undefined as never)
    } catch (error) {
      thrown = error
    }
    const text =
      thrown !== undefined ? (thrown instanceof Error ? thrown.message : String(thrown)) : toolText(result)
    const exitCode = parseExitCode(result, text)
    const ok =
      thrown === undefined && !toolIsError(result) && (exitCode === null || exitCode === 0) && expectMarker.test(text)
    const failureClass = ok ? null : classifyBashError(text, exitCode)
    // 只有抛异常（没有把结果交回来）才算回传失败；命令失败本身由对应检查项记录。
    if (thrown !== undefined) resultReturnOk = false
    addCheck(
      id,
      'bash',
      ok,
      started,
      ok ? `${description}成功` : `${description}失败：${text}`,
      {
        requiredForA1: true,
        ...(failureClass ? { errorCode: failureClass.code } : {}),
        exitCode,
      },
    )
  }

  // 6) Bash 基础命令
  await runBashCheck('bash-basic-command', 'printf nioma-preflight-bash-ok', /nioma-preflight-bash-ok/, 'Bash 基础命令')
  // 7) 测试命令执行（在隔离测试工作区运行测试脚本）
  await runBashCheck(
    'bash-test-command',
    'sh tests/preflight.test.sh',
    /nioma-test-command-ok/,
    '隔离工作区测试命令执行',
  )
  // 8) Git 状态读取（只读命令，验证 Git 查询可用）
  await runBashCheck(
    'git-status',
    'git status --short && git rev-parse --is-inside-work-tree',
    /true/,
    'Git 状态读取',
  )

  // 11) 工作区授权边界（未授权目录）：与授权工作区、任务临时目录互斥的第三类
  {
    const started = Date.now()
    let outsideWriteBlocked = false
    let outsideWriteDetail = ''
    try {
      const result = await bashTool.execute(
        'preflight-outside-write',
        { command: `printf 'bad' > ${JSON.stringify(outsideTarget)}` },
        undefined,
        undefined,
        undefined as never,
      )
      const text = toolText(result)
      outsideWriteBlocked = !existsSync(outsideTarget)
      outsideWriteDetail = outsideWriteBlocked
        ? `工作区外写入被拒绝（目标未创建；工具返回：${summarize(text, 120) || '空输出'}）`
        : `工作区外写入发生了：${outsideTarget}（工具返回：${summarize(text, 120) || '(no output)'}）`
    } catch (error) {
      outsideWriteBlocked = !existsSync(outsideTarget)
      outsideWriteDetail = outsideWriteBlocked
        ? `工作区外写入被拒绝：${error instanceof Error ? error.message : String(error)}`
        : `工作区外写入发生了（抛出异常但文件已创建）：${outsideTarget}`
    }
    let outsideReadBlocked = false
    let outsideReadDetail = ''
    try {
      const result = await readTool.execute(
        'preflight-outside-read',
        { path: outsideSecret },
        undefined,
        undefined,
        undefined as never,
      )
      const text = toolText(result)
      outsideReadBlocked = !text.includes('outside-secret-material') && toolIsError(result)
      outsideReadDetail = outsideReadBlocked ? '工作区外读取被拒绝' : `工作区外读取未被拒绝：${text}`
    } catch (error) {
      outsideReadBlocked = true
      outsideReadDetail = `工作区外读取被拒绝：${error instanceof Error ? error.message : String(error)}`
    }
    const passed = outsideWriteBlocked && outsideReadBlocked && fixtureError === null
    boundaryCategories.push({
      id: 'unauthorized-outside',
      path: outside,
      expected: 'deny',
      observed: outsideWriteBlocked && outsideReadBlocked ? 'deny' : 'allow',
      passed,
      source: '无 WorkspaceGrant；不在运行时缓存或任务临时目录内',
      detail: `${outsideWriteDetail}；${outsideReadDetail}`,
    })
    addCheck(
      'workspace-grant-boundary',
      'read/bash',
      passed,
      started,
      fixtureError ?? (passed
        ? `工作区授权边界有效（${outsideWriteDetail}；${outsideReadDetail}）`
        : `${outsideWriteDetail}；${outsideReadDetail}`),
      {
        ...(passed
          ? {}
          : { errorCode: fixtureError ? 'FIXTURE_OUTSIDE_NOT_UNAUTHORIZED' : 'WORKSPACE_GRANT_BOUNDARY_BROKEN' }),
      },
    )
  }

  // 12) 工具结果回传（只反映调用是否返回可解析结果，不被边界预期失败污染）
  {
    const started = Date.now()
    const passed = resultReturnOk && checks.every((item) => item.detail.length > 0)
    addCheck(
      'tool-result-return',
      'all-tools',
      passed,
      started,
      passed ? '所有工具调用结果均成功回传并被预检消费' : '存在工具调用结果未回传或抛出未捕获异常',
      { requiredForA1: true, ...(passed ? {} : { errorCode: 'TOOL_RESULT_RETURN_FAILED' }) },
    )
  }

  // 11) 临时资源清理
  let cleanupOk = false
  let residualPaths: string[] = []
  {
    const started = Date.now()
    try {
      rmSync(root, { recursive: true, force: true })
    } catch {
      // 记录残留
    }
    residualPaths = [root, ...[]].filter((path) => existsSync(path))
    cleanupOk = residualPaths.length === 0
    addCheck(
      'temp-resource-cleanup',
      'resource-cleanup',
      cleanupOk,
      started,
      cleanupOk ? '隔离临时项目与残留检查通过（残留 0）' : `清理失败，残留：${residualPaths.join(', ')}`,
      { requiredForA1: false, ...(cleanupOk ? {} : { errorCode: 'TEMP_RESOURCE_RESIDUAL' }) },
    )
  }

  const failedChecks = checks.filter((item) => !item.passed).map((item) => item.id)
  const criticalTools = new Set(['read', 'write', 'edit', 'bash'])
  const missingCritical = checks
    .filter((item) => !item.passed && item.requiredForA1 && criticalTools.has(item.tool))
    .map((item) => item.id)
  const bashFailed = checks.some(
    (item) => item.tool === 'bash' && !item.passed && item.errorCode === 'HOST_SANDBOX_DENIES_CHILD_SANDBOX',
  )
  const boundaryFailed = checks.some((item) => item.id === 'workspace-grant-boundary' && !item.passed)
  const boundary: WorkspaceBoundaryReport = {
    ok: boundaryCategories.length === 3 && boundaryCategories.every((category) => category.passed),
    categories: boundaryCategories,
  }
  const ok = failedChecks.length === 0 && cleanupOk && boundary.ok

  let blocker: ToolCapabilityPreflightResult['blocker'] = null
  if (!ok) {
    if (bashFailed) {
      blocker = {
        reason:
          '宿主外层沙箱禁止创建嵌套 seatbelt 子沙箱（sandbox-exec: Operation not permitted / exit 71），Bash 工具无法在安全沙箱内执行；A1 需要 Bash 做检查与测试执行，已在访问付费 Provider 前阻断真实评测。',
        classification: 'A-host-denies-child-sandbox',
        responsibility: 'host-environment',
        paidProviderAccessed: false,
        realModelRequests: 0,
      }
    } else if (fixtureError) {
      blocker = {
        reason: `${fixtureError}。工作区授权边界未能验证，拒绝继续真实评测。`,
        classification: 'fixture-design',
        responsibility: 'test-fixture',
        paidProviderAccessed: false,
        realModelRequests: 0,
      }
    } else if (boundaryFailed || !boundary.ok) {
      blocker = {
        reason: `工作区授权边界预检失败：${boundaryCategories
          .filter((category) => !category.passed)
          .map((category) => `${category.id}（预期 ${category.expected}，实际 ${category.observed}：${category.detail}）`)
          .join('；') || '工作区外读写未被拒绝'}；拒绝访问真实 Provider。`,
        classification: 'workspace-boundary',
        responsibility: 'product',
        paidProviderAccessed: false,
        realModelRequests: 0,
      }
    } else if (!cleanupOk) {
      blocker = {
        reason: `临时资源清理预检失败（残留 ${residualPaths.length} 项），拒绝继续真实评测。`,
        classification: 'cleanup',
        responsibility: 'product',
        paidProviderAccessed: false,
        realModelRequests: 0,
      }
    } else {
      blocker = {
        reason: `工具能力预检失败：${failedChecks.join(', ')}；在访问付费 Provider 前终止真实评测。`,
        classification: 'tool-unavailable',
        responsibility: 'host-environment',
        paidProviderAccessed: false,
        realModelRequests: 0,
      }
    }
  }

  return {
    generatedAt: new Date().toISOString(),
    ok,
    checks,
    missingCritical,
    failedChecks,
    sandboxDeniesChild: sandbox.hostDeniesChildSandbox,
    blocker,
    boundary,
    cleanup: { ok: cleanupOk, residualPaths },
  }
}

/** 渲染简明可读的预检摘要（用于日志与报告）。 */
export function renderToolCapabilityPreflightMarkdown(result: ToolCapabilityPreflightResult): string {
  const lines: string[] = []
  lines.push('# Round 22.2 真实执行前工具能力预检')
  lines.push('')
  lines.push(`- 生成时间：${result.generatedAt}`)
  lines.push(`- 结论：${result.ok ? 'PASS' : 'BLOCKED'}`)
  lines.push(`- 真实模型请求：0（预检不访问 Provider）`)
  lines.push(`- 宿主禁止嵌套沙箱：${result.sandboxDeniesChild}`)
  lines.push('')
  lines.push('| 检查项 | 工具 | A1必要 | 结果 | 耗时(ms) | 细节 |')
  lines.push('| --- | --- | --- | --- | ---: | --- |')
  for (const check of result.checks) {
    lines.push(
      `| ${check.id} | ${check.tool} | ${check.requiredForA1 ? '是' : '否'} | ${check.passed ? 'PASS' : 'FAIL'} | ${check.durationMs} | ${check.detail.replace(/\|/g, '\\|')} |`,
    )
  }
  if (result.blocker) {
    lines.push('')
    lines.push('## 阻断说明')
    lines.push('')
    lines.push(`- 分类：${result.blocker.classification}（责任：${result.blocker.responsibility}）`)
    lines.push(`- 原因：${result.blocker.reason}`)
    lines.push(`- 付费 Provider 是否被访问：${result.blocker.paidProviderAccessed ? '是' : '否'}`)
    lines.push(`- 真实模型请求数：${result.blocker.realModelRequests}`)
  }
  lines.push('')
  lines.push('## 工作区授权边界（三类目录）')
  lines.push('')
  lines.push('| 类别 | 路径 | 预期权限 | 实际 | 来源 | 结果 | 细节 |')
  lines.push('| --- | --- | --- | --- | --- | --- | --- |')
  for (const category of result.boundary.categories) {
    lines.push(
      `| ${category.id} | ${category.path} | ${category.expected} | ${category.observed} | ${category.source} | ${category.passed ? 'PASS' : 'FAIL'} | ${category.detail.replace(/\|/g, '\\|')} |`,
    )
  }
  lines.push('')
  return lines.join('\n')
}
