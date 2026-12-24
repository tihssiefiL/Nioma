import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  describeError,
  type DependencyScanRepo,
  type DependencyScanRequest,
  type DependencyScanResult,
} from '@nioma/protocol'
import { scanRepository, writeDependencyReport } from './dependency-scan'
import { ensureGeneralWorkspace } from './general-workspace'
import type { SessionDirGrantService } from './session-dir-grants'
import { toReal } from './workspace'

/** 单个清单 / 锁文件的大小上限（超过按不可读处理）。 */
const MAX_MANIFEST_BYTES = 8 * 1024 * 1024

export interface DependencyScanHostDeps {
  grants: SessionDirGrantService
  /**
   * 写入前复核（B1.1）：报告需要写入本会话工作目录；若该目录已被登记为项目，
   * 写入必须被拒绝而不是静默落盘。缺省不拦（旧调用方 / 测试）。
   */
  assertReportWritable?: (paths: readonly string[]) => void
}

/**
 * 依赖扫描的宿主侧封装（C2）。
 *
 * 只读：读取入口注入 `grants.allowsPath` 校验，所以「只授权清单文件」时读不到
 * 源码或凭据；未授权的仓库返回 unreadable 而不是静默跳过。报告写到通用会话
 * 自己的工作目录 `reports/` 下。
 */
export function runDependencyScan(
  input: DependencyScanRequest & { sessionId: string; runId: string },
  deps: DependencyScanHostDeps,
): DependencyScanResult {
  const { sessionId } = input
  if (input.action === 'report') {
    const markdown = typeof input.markdown === 'string' ? input.markdown : ''
    if (!markdown.trim()) {
      return { ok: false, error: describeError('SCAN_INVALID_INPUT', '报告正文为空') }
    }
    try {
      const workspaceRoot = ensureGeneralWorkspace(sessionId)
      const reportDir = dependencyReportDir(workspaceRoot)
      deps.assertReportWritable?.([reportDir])
      const written = writeDependencyReport(workspaceRoot, markdown, input.filename)
      return {
        ok: true,
        reportRelativePath: written.relativePath,
        reportPath: written.absolutePath,
      }
    } catch (error) {
      return {
        ok: false,
        error: describeError(
          'SCAN_INVALID_INPUT',
          error instanceof Error ? error.message : String(error),
        ),
      }
    }
  }

  // packages：解析依赖。roots 省略时用本会话里带限定文件集合的授权根。
  const requestedRoots = Array.isArray(input.roots)
    ? input.roots.filter((item): item is string => typeof item === 'string' && item.length > 0)
    : []
  const roots =
    requestedRoots.length > 0
      ? requestedRoots.map((root) => toReal(root))
      : deps.grants
          .active(sessionId)
          .filter((grant) => (grant.files?.length ?? 0) > 0)
          .map((grant) => grant.root)

  if (roots.length === 0) {
    return {
      ok: false,
      error: describeError(
        'SCAN_INVALID_INPUT',
        '没有可扫描的仓库：先用 request_directory_access 申请依赖清单文件的只读授权',
      ),
    }
  }

  const repos: DependencyScanRepo[] = []
  for (const root of roots) {
    const name = root.split(/[\\/]/).filter(Boolean).pop() ?? root
    const grant = deps.grants.findActiveByRoot(sessionId, root)
    if (!grant) {
      repos.push({
        name,
        root,
        status: 'unreadable',
        files: [],
        packages: [],
        notes: ['该目录没有有效的临时授权，未读取任何文件'],
      })
      continue
    }
    try {
      const repo = scanRepository(root, {
        readFile: (absolutePath) => {
          // 每次读取都过授权校验：限定文件集合时，清单之外的文件读不到。
          if (!deps.grants.allowsPath(sessionId, absolutePath)) return null
          try {
            const stat = statSync(absolutePath)
            if (!stat.isFile() || stat.size > MAX_MANIFEST_BYTES) return null
            return readFileSync(absolutePath, 'utf8')
          } catch {
            return null
          }
        },
        readDir: (absolutePath) => {
          try {
            return readdirSync(absolutePath)
          } catch {
            return null
          }
        },
      })
      repos.push(repo)
    } catch (error) {
      repos.push({
        name,
        root,
        status: 'failed',
        files: [],
        packages: [],
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return { ok: true, repos }
}

/** 供测试与调试：拼出报告目录（不创建）。 */
export function dependencyReportDir(workspaceRoot: string): string {
  return join(workspaceRoot, 'reports')
}
