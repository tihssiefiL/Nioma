/**
 * 依赖清单 / 锁文件的只读解析（P0-B1 + C2 的复用工具）。
 *
 * 解析在主进程完成，只读取授权文件集合里的清单与锁文件（不读源码、不跑项目
 * 脚本、不改仓库），把结构化证据交给模型；模型据此比对安全公告并写报告。
 */

export interface DependencyPackageEvidence {
  name: string
  /** 已解析的精确版本（有锁文件时）。 */
  version?: string
  /** package.json 里声明的范围（只有声明、没有锁文件时只有它）。 */
  range?: string
  /** 依赖类型。 */
  kind: 'prod' | 'dev' | 'optional' | 'peer' | 'transitive'
  /** 依赖链（从根到该包）；为空表示直接依赖。 */
  chain?: string[]
  /** 证据来自哪个文件（相对仓库根的路径，如 package.json / bun.lock）。 */
  evidence: string
  /** 所在工作区子包（相对路径）；根包省略。 */
  workspace?: string
}

export interface DependencyScanRepo {
  /** 仓库展示名（目录名）。 */
  name: string
  /** 真实路径根。 */
  root: string
  status: 'ok' | 'missing-lockfile' | 'unsupported' | 'unreadable' | 'failed'
  /** 发现并解析了的清单 / 锁文件（相对路径）。 */
  files: string[]
  /** 工作区子包相对路径（如 packages/web）。 */
  workspaces?: string[]
  packages: DependencyPackageEvidence[]
  /** 逐仓库的说明（缺锁、未知格式、部分解析失败等）。 */
  notes?: string[]
  error?: string
}

export interface DependencyScanRequest {
  /** packages：解析仓库依赖；report：把 Markdown 报告写进会话工作目录。 */
  action: 'packages' | 'report'
  /** packages：要扫描的仓库根（必须已有文件集合授权）；省略 = 本会话全部依赖类授权。 */
  roots?: string[]
  /** report：Markdown 正文。 */
  markdown?: string
  /** report：文件名（缺省 dependency-report.md）；写入 <会话工作目录>/reports/。 */
  filename?: string
}

export interface DependencyScanResult {
  ok: boolean
  repos?: DependencyScanRepo[]
  /** report：相对会话工作目录的路径（如 reports/dependency-report.md）。 */
  reportRelativePath?: string
  /** report：绝对路径，供预览 / 打开入口使用。 */
  reportPath?: string
  error?: string
}
