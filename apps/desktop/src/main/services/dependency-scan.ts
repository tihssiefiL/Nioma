import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import type { DependencyPackageEvidence, DependencyScanRepo } from '@nioma/protocol'
import { describeError } from '@nioma/protocol'

export interface DependencyScanDeps {
  /** 只读读取文件（UTF-8）；读不到/超限返回 null。调用方会注入带授权校验的实现。 */
  readFile: (absolutePath: string) => string | null
  /** 列出目录项（仅用于发现工作区子包）；缺省用 node:fs。 */
  readDir?: (absolutePath: string) => string[] | null
  maxFileBytes?: number
}

interface Declaration {
  name: string
  range: string
  kind: DependencyPackageEvidence['kind']
  workspace?: string
  evidence: string
}

interface ParsedManifest {
  evidence: string
  workspace?: string
  name?: string
  version?: string
  packageManager?: string
  workspacePatterns?: string[]
  decls: Declaration[]
}

interface DeclarationSource {
  workspaceKey: string
  decls: Declaration[]
}

interface LockNode {
  key: string
  name: string
  version?: string
  deps: string[]
  /** package-lock：查询子依赖时的目录基准（链接包指向被链接的工作区目录）。 */
  dir?: string
}

interface LockModel {
  file: string
  resolveDirect: (workspaceKey: string, depName: string) => LockNode | null
  resolveEdge: (node: LockNode, depName: string) => LockNode | null
}

type ParsedLockResult =
  | { ok: true; model: LockModel; extraSources: DeclarationSource[]; workspacePaths: string[] }
  | { ok: false; status: 'failed' | 'unsupported'; detail: string }

const MAX_CHAIN_DEPTH = 6
const MISSING_VERSION_NOTE = '只有声明范围，无法确定实际版本'
const REPORT_FILENAME = /^[A-Za-z0-9._-]+$/
const DEFAULT_REPORT_FILENAME = 'dependency-report.md'

const DEP_SECTIONS: ReadonlyArray<{ field: string; kind: DependencyPackageEvidence['kind'] }> = [
  { field: 'dependencies', kind: 'prod' },
  { field: 'devDependencies', kind: 'dev' },
  { field: 'optionalDependencies', kind: 'optional' },
  { field: 'peerDependencies', kind: 'peer' },
]

const SUPPORTED_LOCK_PRIORITY = ['bun.lock', 'package-lock.json'] as const
const UNSUPPORTED_LOCK_FILES = ['yarn.lock', 'pnpm-lock.yaml', 'bun.lockb'] as const

export function scanRepository(rootInput: string, deps: DependencyScanDeps): DependencyScanRepo {
  if (typeof rootInput !== 'string' || rootInput.trim() === '') {
    throw new Error(describeError('SCAN_INVALID_INPUT', '仓库根路径不能为空'))
  }
  const root = resolve(rootInput)
  const repo: DependencyScanRepo = {
    name: basename(root) || root,
    root,
    status: 'unreadable',
    files: [],
    packages: [],
  }
  const notes: string[] = []

  const readDirFn = deps.readDir ?? defaultReadDir
  const listDir = (absolutePath: string): string[] | null => {
    try {
      const entries = readDirFn(absolutePath)
      return Array.isArray(entries) ? entries.filter((entry): entry is string => typeof entry === 'string') : null
    } catch {
      return null
    }
  }

  const maxBytes =
    typeof deps.maxFileBytes === 'number' && Number.isFinite(deps.maxFileBytes) && deps.maxFileBytes >= 0
      ? deps.maxFileBytes
      : undefined
  const fileCache = new Map<string, string | null>()
  const readRel = (relPath: string): string | null => {
    const absolutePath = join(root, ...relPath.split('/'))
    if (fileCache.has(absolutePath)) return fileCache.get(absolutePath) ?? null
    let text: string | null = null
    try {
      const content = deps.readFile(absolutePath)
      if (typeof content === 'string') {
        if (maxBytes !== undefined && Buffer.byteLength(content, 'utf8') > maxBytes) {
          notes.push(`文件超过大小上限（${maxBytes} 字节），已跳过：${relPath}`)
        } else {
          text = content
        }
      }
    } catch {
      text = null
    }
    fileCache.set(absolutePath, text)
    return text
  }

  const rootEntries = listDir(root)
  if (rootEntries === null) {
    repo.error = describeError('SCAN_REPO_UNREADABLE', '无法读取仓库目录')
    return finishScan(repo, notes)
  }
  const rootEntrySet = new Set(rootEntries)

  const rootPackageText = readRel('package.json')
  if (rootPackageText === null) {
    repo.status = 'failed'
    repo.error = describeError(
      'SCAN_REPO_UNREADABLE',
      rootEntrySet.has('package.json') ? 'package.json 无法读取' : '未找到 package.json',
    )
    return finishScan(repo, notes)
  }
  const rootJson = parseJsonText(rootPackageText)
  if (!rootJson.ok) {
    repo.status = 'failed'
    repo.error = describeError('SCAN_REPO_UNREADABLE', `package.json JSON 解析失败：${rootJson.message}`)
    return finishScan(repo, notes)
  }
  const rootManifest = parseManifestObject(rootJson.value, 'package.json', undefined, notes)
  if (!rootManifest) {
    repo.status = 'failed'
    repo.error = describeError('SCAN_REPO_UNREADABLE', 'package.json 顶层必须是对象')
    return finishScan(repo, notes)
  }

  const workspaceManifests = collectWorkspaceManifests(
    root,
    rootManifest.workspacePatterns ?? [],
    listDir,
    readRel,
    notes,
  )
  const workspaceEvidenceFiles = workspaceManifests.map((manifest) => manifest.evidence)
  const scannedWorkspaces = new Set<string>([''])
  for (const manifest of workspaceManifests) {
    if (manifest.workspace) scannedWorkspaces.add(manifest.workspace)
  }

  const baseSources: DeclarationSource[] = [
    { workspaceKey: '', decls: rootManifest.decls },
    ...workspaceManifests.map((manifest) => ({
      workspaceKey: manifest.workspace ?? '',
      decls: manifest.decls,
    })),
  ]

  const assignScannedWorkspaces = (extraPaths: readonly string[]): void => {
    const all = new Set<string>()
    for (const manifest of workspaceManifests) {
      if (manifest.workspace) all.add(manifest.workspace)
    }
    for (const path of extraPaths) {
      if (path) all.add(path)
    }
    const sorted = [...all].sort(compareStrings)
    if (sorted.length > 0) repo.workspaces = sorted
  }

  const fallbackToDeclarations = (
    status: DependencyScanRepo['status'],
    detail: string | null,
  ): DependencyScanRepo => {
    repo.status = status
    repo.files = ['package.json', ...workspaceEvidenceFiles]
    if (detail !== null) repo.error = describeError('SCAN_REPO_UNREADABLE', detail)
    repo.packages = buildDeclarationOnlyPackages(baseSources)
    return finishScan(repo, notes)
  }

  const presentSupported = pickLockCandidates(rootEntrySet, rootManifest.packageManager)
  const lockName = presentSupported.at(0) ?? null

  if (lockName === null) {
    assignScannedWorkspaces([])
    const unsupported = UNSUPPORTED_LOCK_FILES.filter((name) => rootEntrySet.has(name))
    if (unsupported.length > 0) {
      notes.push(MISSING_VERSION_NOTE)
      return fallbackToDeclarations('unsupported', `不支持的锁文件格式：${unsupported.join('、')}`)
    }
    notes.push(`${MISSING_VERSION_NOTE}（未找到 bun.lock 或 package-lock.json）`)
    return fallbackToDeclarations('missing-lockfile', null)
  }

  if (presentSupported.length > 1) {
    notes.push(`同时存在多个锁文件，已使用 ${lockName}`)
  }

  const lockText = readRel(lockName)
  if (lockText === null) {
    assignScannedWorkspaces([])
    notes.push(MISSING_VERSION_NOTE)
    return fallbackToDeclarations('failed', `${lockName} 无法读取`)
  }

  let parsedLock: ParsedLockResult
  if (lockName === 'bun.lock') {
    const manifestVersions = new Map<string, string>()
    if (rootManifest.version) manifestVersions.set('', rootManifest.version)
    for (const manifest of workspaceManifests) {
      if (manifest.workspace && manifest.version) manifestVersions.set(manifest.workspace, manifest.version)
    }
    parsedLock = parseBunLock(lockText, lockName, manifestVersions, scannedWorkspaces, notes)
  } else {
    parsedLock = parsePackageLock(lockText, lockName, notes)
  }

  if (!parsedLock.ok) {
    assignScannedWorkspaces([])
    notes.push(MISSING_VERSION_NOTE)
    return fallbackToDeclarations(parsedLock.status, parsedLock.detail)
  }

  assignScannedWorkspaces(parsedLock.workspacePaths)
  repo.status = 'ok'
  repo.files = ['package.json', lockName, ...workspaceEvidenceFiles]
  const allSources: DeclarationSource[] = [...baseSources, ...parsedLock.extraSources]
  repo.packages = buildLockedPackages(allSources, parsedLock.model, notes)
  return finishScan(repo, notes)
}

export function writeDependencyReport(
  workspaceRoot: string,
  markdown: string,
  filename?: string,
): { relativePath: string; absolutePath: string } {
  if (typeof workspaceRoot !== 'string' || workspaceRoot.trim() === '') {
    throw new Error(describeError('SCAN_INVALID_INPUT', '工作目录不能为空'))
  }
  const name = filename ?? DEFAULT_REPORT_FILENAME
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name === '.' ||
    name.includes('..') ||
    !REPORT_FILENAME.test(name)
  ) {
    throw new Error(describeError('SCAN_INVALID_INPUT', `报告文件名不合法：${JSON.stringify(name)}`))
  }
  const reportsDir = join(resolve(workspaceRoot), 'reports')
  mkdirSync(reportsDir, { recursive: true })
  const absolutePath = join(reportsDir, name)
  writeFileSync(absolutePath, typeof markdown === 'string' ? markdown : String(markdown), 'utf8')
  return { relativePath: `reports/${name}`, absolutePath }
}

function defaultReadDir(absolutePath: string): string[] | null {
  try {
    return readdirSync(absolutePath)
  } catch {
    return null
  }
}

function finishScan(repo: DependencyScanRepo, notes: string[]): DependencyScanRepo {
  const unique = [...new Set(notes.filter((note) => note.trim() !== ''))]
  if (unique.length > 0) repo.notes = unique
  return repo
}

function compareStrings(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonText(text: string): { ok: true; value: unknown } | { ok: false; message: string } {
  try {
    const cleaned = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
    return { ok: true, value: JSON.parse(cleaned) }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}

function parseManifestObject(
  value: unknown,
  evidence: string,
  workspace: string | undefined,
  notes: string[],
): ParsedManifest | null {
  if (!isRecord(value)) return null
  const manifest: ParsedManifest = {
    evidence,
    decls: collectDeclarations(value, evidence, workspace, notes),
  }
  if (workspace !== undefined) manifest.workspace = workspace
  if (typeof value.name === 'string') manifest.name = value.name
  if (typeof value.version === 'string') manifest.version = value.version
  if (typeof value.packageManager === 'string') manifest.packageManager = value.packageManager
  const patterns = parseWorkspacePatterns(value.workspaces, evidence, notes)
  if (patterns !== undefined) manifest.workspacePatterns = patterns
  return manifest
}

function parseWorkspacePatterns(value: unknown, evidence: string, notes: string[]): string[] | undefined {
  if (value === undefined) return undefined
  let raw: unknown = value
  if (isRecord(value)) {
    raw = value.packages
  }
  if (!Array.isArray(raw)) {
    notes.push(`忽略无法解析的 workspaces 字段：${evidence}`)
    return undefined
  }
  return raw.filter((item): item is string => typeof item === 'string')
}

function collectDeclarations(
  source: Record<string, unknown>,
  evidence: string,
  workspace: string | undefined,
  notes: string[],
): Declaration[] {
  const decls: Declaration[] = []
  for (const { field, kind } of DEP_SECTIONS) {
    const section = source[field]
    if (section === undefined) continue
    if (!isRecord(section)) {
      notes.push(`忽略无法解析的 ${field} 字段：${evidence}`)
      continue
    }
    for (const [name, range] of Object.entries(section)) {
      if (!name || typeof range !== 'string') continue
      const decl: Declaration = { name, range, kind, evidence }
      if (workspace !== undefined) decl.workspace = workspace
      decls.push(decl)
    }
  }
  return decls
}

function normalizeRelPath(input: string): string | null {
  const unified = input.trim().replace(/\\/g, '/')
  if (!unified) return ''
  if (unified.startsWith('/') || /^[A-Za-z]:\//.test(unified)) return null
  const parts = unified.split('/')
  const output: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') return null
    output.push(part)
  }
  return output.join('/')
}

function collectWorkspaceManifests(
  root: string,
  patterns: readonly string[],
  listDir: (absolutePath: string) => string[] | null,
  readRel: (relPath: string) => string | null,
  notes: string[],
): ParsedManifest[] {
  const manifests: ParsedManifest[] = []
  const seen = new Set<string>()

  const addCandidate = (rel: string, noteMissing: boolean): void => {
    const normalized = normalizeRelPath(rel)
    if (normalized === null) {
      notes.push(`跳过不安全的工作区路径：${rel}`)
      return
    }
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    const evidence = `${normalized}/package.json`
    const text = readRel(evidence)
    if (text === null) {
      if (noteMissing) notes.push(`工作区目录未找到可读的 package.json：${normalized}`)
      return
    }
    const parsed = parseJsonText(text)
    if (!parsed.ok) {
      notes.push(`工作区 package.json 解析失败（${evidence}）：${parsed.message}`)
      return
    }
    const manifest = parseManifestObject(parsed.value, evidence, normalized, notes)
    if (!manifest) {
      notes.push(`工作区 package.json 顶层必须是对象：${evidence}`)
      return
    }
    manifests.push(manifest)
  }

  for (const rawPattern of patterns) {
    const trimmed = rawPattern.trim().replace(/\\/g, '/')
    if (!trimmed) continue
    if (trimmed.startsWith('/') || /^[A-Za-z]:\//.test(trimmed) || trimmed.includes('..')) {
      notes.push(`跳过不安全的工作区模式：${rawPattern}`)
      continue
    }
    const pattern = trimmed.replace(/^\.\//, '').replace(/\/+$/, '')
    if (!pattern || pattern === '.') continue
    if (!/[*?[\]{}!]/.test(pattern)) {
      addCandidate(pattern, true)
      continue
    }
    const simple = /^(?:([^*?[\]{}!]+)\/)?\*$/.exec(pattern)
    if (!simple) {
      notes.push(`跳过复杂工作区模式：${rawPattern}`)
      continue
    }
    const base = normalizeRelPath(simple[1] ?? '') ?? ''
    const absoluteBase = base ? join(root, ...base.split('/')) : root
    const entries = listDir(absoluteBase)
    if (entries === null) {
      notes.push(`无法读取工作区目录：${base || '.'}`)
      continue
    }
    for (const entry of [...entries].sort(compareStrings)) {
      if (!entry || entry.startsWith('.') || entry === 'node_modules') continue
      addCandidate(base ? `${base}/${entry}` : entry, false)
    }
  }

  return manifests.sort((a, b) => compareStrings(a.workspace ?? '', b.workspace ?? ''))
}

function pickLockCandidates(entrySet: ReadonlySet<string>, packageManager: string | undefined): string[] {
  const ordered = packageManager?.startsWith('npm')
    ? ['package-lock.json', 'bun.lock']
    : [...SUPPORTED_LOCK_PRIORITY]
  return ordered.filter((name) => entrySet.has(name))
}

function createCollector(): {
  packages: DependencyPackageEvidence[]
  add: (evidence: DependencyPackageEvidence) => void
} {
  const packages: DependencyPackageEvidence[] = []
  const index = new Map<string, DependencyPackageEvidence>()
  return {
    packages,
    add(evidence) {
      const key = `${evidence.name}\u0000${evidence.version ?? ''}\u0000${evidence.workspace ?? ''}`
      const existing = index.get(key)
      if (!existing) {
        index.set(key, evidence)
        packages.push(evidence)
        return
      }
      if (existing.range === undefined && evidence.range !== undefined) existing.range = evidence.range
      if (existing.kind === 'transitive' && evidence.kind !== 'transitive') {
        existing.kind = evidence.kind
        delete existing.chain
      }
    },
  }
}

function declarationEvidence(decl: Declaration): DependencyPackageEvidence {
  const evidence: DependencyPackageEvidence = {
    name: decl.name,
    range: decl.range,
    kind: decl.kind,
    evidence: decl.evidence,
  }
  if (decl.workspace !== undefined) evidence.workspace = decl.workspace
  return evidence
}

function buildDeclarationOnlyPackages(sources: readonly DeclarationSource[]): DependencyPackageEvidence[] {
  const collector = createCollector()
  for (const source of sources) {
    for (const decl of source.decls) {
      collector.add(declarationEvidence(decl))
    }
  }
  return collector.packages
}

function buildLockedPackages(
  sources: readonly DeclarationSource[],
  model: LockModel,
  notes: string[],
): DependencyPackageEvidence[] {
  const collector = createCollector()
  const queue: Array<{ node: LockNode; ancestors: string[]; depth: number; workspace?: string }> = []
  const visited = new Set<string>()
  const unresolved = new Set<string>()
  const workspaceId = (workspace?: string): string => workspace ?? ''

  for (const source of sources) {
    for (const decl of source.decls) {
      const node = model.resolveDirect(source.workspaceKey, decl.name)
      if (node && node.version) {
        const evidence: DependencyPackageEvidence = {
          name: decl.name,
          version: node.version,
          range: decl.range,
          kind: decl.kind,
          evidence: model.file,
        }
        if (decl.workspace !== undefined) evidence.workspace = decl.workspace
        collector.add(evidence)
        const visitId = `${workspaceId(source.workspaceKey)}\u0000${node.key}`
        if (!visited.has(visitId)) {
          visited.add(visitId)
          const seeded: { node: LockNode; ancestors: string[]; depth: number; workspace?: string } = {
            node,
            ancestors: [],
            depth: 0,
          }
          if (decl.workspace !== undefined) seeded.workspace = decl.workspace
          queue.push(seeded)
        }
      } else {
        collector.add(declarationEvidence(decl))
        const unresolvedId = `${source.workspaceKey}\u0000${decl.name}`
        if (!unresolved.has(unresolvedId)) {
          unresolved.add(unresolvedId)
          notes.push(
            `锁文件未解析直接依赖 ${decl.name}${decl.workspace ? `（${decl.workspace}）` : ''}，仅保留声明范围`,
          )
        }
      }
    }
  }

  let truncated = false
  let cursor = 0
  while (cursor < queue.length) {
    const current = queue[cursor]
    cursor += 1
    if (!current) continue
    const node = current.node
    const nodeVersion = node.version
    if (!nodeVersion) continue
    if (node.deps.length > 0 && current.depth >= MAX_CHAIN_DEPTH) {
      truncated = true
      continue
    }
    for (const depName of node.deps) {
      const target = model.resolveEdge(node, depName)
      if (!target || !target.version) continue
      const visitId = `${workspaceId(current.workspace)}\u0000${target.key}`
      if (visited.has(visitId)) continue
      const ancestors = [...current.ancestors, `${node.name}@${nodeVersion}`]
      if (ancestors.length > MAX_CHAIN_DEPTH) {
        truncated = true
        continue
      }
      visited.add(visitId)
      const evidence: DependencyPackageEvidence = {
        name: target.name || depName,
        version: target.version,
        kind: 'transitive',
        chain: ancestors,
        evidence: model.file,
      }
      if (current.workspace !== undefined) evidence.workspace = current.workspace
      collector.add(evidence)
      const next: { node: LockNode; ancestors: string[]; depth: number; workspace?: string } = {
        node: target,
        ancestors,
        depth: current.depth + 1,
      }
      if (current.workspace !== undefined) next.workspace = current.workspace
      queue.push(next)
    }
  }
  if (truncated) {
    notes.push(`依赖链超过 ${MAX_CHAIN_DEPTH} 层，已截断后续传递依赖`)
  }
  return collector.packages
}

function normalizeLockPath(input: string): string | null {
  let value = input.trim().replace(/\\/g, '/')
  if (value === '') return ''
  while (value.startsWith('./')) value = value.slice(2)
  value = value.replace(/^\/+|\/+$/g, '')
  if (value === '') return ''
  if (value.split('/').includes('..')) return null
  return value
}

function parentNpmDir(dir: string): string {
  if (!dir) return ''
  const marker = '/node_modules/'
  const index = dir.lastIndexOf(marker)
  if (index >= 0) return dir.slice(0, index)
  if (dir.startsWith('node_modules/')) return ''
  return ''
}

function resolveNpmPath(
  has: (key: string) => boolean,
  fromDir: string,
  depName: string,
): string | null {
  let dir = fromDir
  for (let guard = 0; guard < 1000; guard += 1) {
    const candidate = dir ? `${dir}/node_modules/${depName}` : `node_modules/${depName}`
    if (has(candidate)) return candidate
    if (dir === '') return null
    dir = parentNpmDir(dir)
  }
  return null
}

function npmPackageNameFromKey(key: string): string {
  const marker = 'node_modules/'
  const index = key.lastIndexOf(marker)
  if (index >= 0) return key.slice(index + marker.length)
  return key
}

/** 只跟随会被安装的依赖边；peerDependencies 由声明方单独记录，不作为传递边。 */
function collectDependencyNames(entry: Record<string, unknown>): string[] {
  const names = new Set<string>()
  for (const field of ['dependencies', 'optionalDependencies']) {
    const section = entry[field]
    if (!isRecord(section)) continue
    for (const name of Object.keys(section)) {
      if (name) names.add(name)
    }
  }
  return [...names]
}

function parsePackageLock(text: string, file: string, notes: string[]): ParsedLockResult {
  const parsedJson = parseJsonText(text)
  if (!parsedJson.ok) {
    return { ok: false, status: 'failed', detail: `${file} JSON 解析失败：${parsedJson.message}` }
  }
  if (!isRecord(parsedJson.value)) {
    return { ok: false, status: 'failed', detail: `${file} 顶层必须是对象` }
  }
  const lock = parsedJson.value
  const lockfileVersion = lock.lockfileVersion
  if (lockfileVersion === 1) {
    return parsePackageLockV1(lock, file, notes)
  }
  if (lockfileVersion === 2 || lockfileVersion === 3) {
    if (!isRecord(lock.packages)) {
      if (isRecord(lock.dependencies)) return parsePackageLockV1(lock, file, notes)
      return { ok: false, status: 'failed', detail: `${file} 缺少 packages 映射` }
    }
    return parsePackageLockPackages(lock.packages, file, notes)
  }
  if (lockfileVersion === undefined) {
    return { ok: false, status: 'unsupported', detail: `${file} 缺少 lockfileVersion` }
  }
  return {
    ok: false,
    status: 'unsupported',
    detail: `${file} 不支持的 lockfileVersion：${String(lockfileVersion)}`,
  }
}

function parsePackageLockPackages(
  packagesRaw: Record<string, unknown>,
  file: string,
  notes: string[],
): ParsedLockResult {
  const map = new Map<string, Record<string, unknown>>()
  let skipped = 0
  for (const [rawKey, rawEntry] of Object.entries(packagesRaw)) {
    if (!isRecord(rawEntry)) {
      skipped += 1
      continue
    }
    const key = normalizeLockPath(rawKey)
    if (key === null) {
      skipped += 1
      continue
    }
    map.set(key, rawEntry)
  }
  if (skipped > 0) notes.push(`${file} 中有 ${skipped} 条无法解析的包记录，已跳过`)

  const makeNode = (key: string, entry: Record<string, unknown>, fallbackName: string): LockNode => {
    let metadata = entry
    let resolutionDir = key
    if (entry.link === true && typeof entry.resolved === 'string') {
      const targetKey = normalizeLockPath(entry.resolved)
      if (targetKey !== null) {
        const target = map.get(targetKey)
        if (target) {
          metadata = target
          resolutionDir = targetKey
        }
      }
    }
    const metadataName =
      typeof metadata.name === 'string' && metadata.name ? metadata.name : undefined
    const node: LockNode = {
      key,
      name: metadataName ?? (npmPackageNameFromKey(key) || fallbackName),
      deps: collectDependencyNames(metadata),
      dir: resolutionDir,
    }
    if (typeof metadata.version === 'string' && metadata.version) node.version = metadata.version
    return node
  }

  const lookup = (
    fromDir: string,
    depName: string,
  ): { key: string; entry: Record<string, unknown> } | null => {
    const key = resolveNpmPath((candidate) => map.has(candidate), fromDir, depName)
    if (key === null) return null
    const entry = map.get(key)
    return entry ? { key, entry } : null
  }

  const model: LockModel = {
    file,
    resolveDirect(workspaceKey, depName) {
      const found = lookup(workspaceKey, depName)
      if (!found) return null
      return makeNode(found.key, found.entry, depName)
    },
    resolveEdge(node, depName) {
      const found = lookup(node.dir ?? node.key, depName)
      if (!found) return null
      return makeNode(found.key, found.entry, depName)
    },
  }

  return { ok: true, model, extraSources: [], workspacePaths: [] }
}

function parsePackageLockV1(
  lock: Record<string, unknown>,
  file: string,
  notes: string[],
): ParsedLockResult {
  const rawDependencies = lock.dependencies
  if (rawDependencies !== undefined && !isRecord(rawDependencies)) {
    return { ok: false, status: 'failed', detail: `${file} dependencies 字段格式无效` }
  }
  const nodes = new Map<string, LockNode>()
  let skipped = 0

  const walk = (parentKey: string, depsObject: Record<string, unknown>, depth: number): void => {
    if (depth > 100) return
    for (const [name, rawEntry] of Object.entries(depsObject)) {
      if (!name || !isRecord(rawEntry)) {
        skipped += 1
        continue
      }
      const key = parentKey ? `${parentKey}/node_modules/${name}` : `node_modules/${name}`
      const depNames = new Set<string>()
      if (isRecord(rawEntry.requires)) {
        for (const depName of Object.keys(rawEntry.requires)) {
          if (depName) depNames.add(depName)
        }
      }
      if (isRecord(rawEntry.dependencies)) {
        for (const depName of Object.keys(rawEntry.dependencies)) {
          if (depName) depNames.add(depName)
        }
      }
      const node: LockNode = { key, name, deps: [...depNames] }
      if (typeof rawEntry.version === 'string' && rawEntry.version) node.version = rawEntry.version
      nodes.set(key, node)
      if (isRecord(rawEntry.dependencies)) walk(key, rawEntry.dependencies, depth + 1)
    }
  }
  if (isRecord(rawDependencies)) walk('', rawDependencies, 0)
  if (skipped > 0) notes.push(`${file} 中有 ${skipped} 条无法解析的包记录，已跳过`)

  const resolve = (fromDir: string, depName: string): LockNode | null => {
    const key = resolveNpmPath((candidate) => nodes.has(candidate), fromDir, depName)
    if (key === null) return null
    return nodes.get(key) ?? null
  }

  const model: LockModel = {
    file,
    resolveDirect: (workspaceKey, depName) => resolve(workspaceKey, depName),
    resolveEdge: (node, depName) => resolve(node.key, depName),
  }
  return { ok: true, model, extraSources: [], workspacePaths: [] }
}

function stripTrailingCommas(text: string): string {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
  let output = ''
  let inString = false
  let escaped = false
  for (let index = 0; index < source.length; index += 1) {
    const ch = source[index] ?? ''
    if (inString) {
      output += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      output += ch
      continue
    }
    if (ch === ',') {
      let nextIndex = index + 1
      while (nextIndex < source.length) {
        const next = source[nextIndex] ?? ''
        if (next === ' ' || next === '\t' || next === '\n' || next === '\r') nextIndex += 1
        else break
      }
      const nextChar = source[nextIndex]
      if (nextChar === '}' || nextChar === ']') continue
    }
    output += ch
  }
  return output
}

function normalizeBunKey(rawKey: string): string {
  let key = rawKey.trim().replace(/\\/g, '/')
  while (key.startsWith('./')) key = key.slice(2)
  return key.replace(/\/+$/, '')
}

/** bun.lock 的键是包名链（`name` 或 `parent/name`），作用域包名本身含 `/`。 */
function parseBunKey(key: string): string[] {
  if (!key) return []
  const parts = key.split('/')
  const segments: string[] = []
  let index = 0
  while (index < parts.length) {
    const part = parts[index] ?? ''
    if (!part) {
      index += 1
      continue
    }
    if (part.startsWith('@')) {
      const next = parts[index + 1]
      if (next === undefined) {
        segments.push(part)
        index += 1
        continue
      }
      segments.push(`${part}/${next}`)
      index += 2
    } else {
      segments.push(part)
      index += 1
    }
  }
  return segments
}

function splitBunPackageValue(value: string): { name: string; version: string } | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const at = trimmed.lastIndexOf('@')
  if (at <= 0) return null
  const name = trimmed.slice(0, at)
  const version = trimmed.slice(at + 1)
  if (!name || !version) return null
  return { name, version }
}

function parseBunLock(
  text: string,
  file: string,
  manifestVersions: ReadonlyMap<string, string>,
  scannedWorkspaces: ReadonlySet<string>,
  notes: string[],
): ParsedLockResult {
  const parsedJson = parseJsonText(stripTrailingCommas(text))
  if (!parsedJson.ok) {
    return { ok: false, status: 'failed', detail: `${file} JSON 解析失败：${parsedJson.message}` }
  }
  if (!isRecord(parsedJson.value)) {
    return { ok: false, status: 'failed', detail: `${file} 顶层必须是对象` }
  }
  const lock = parsedJson.value
  const knownShape = 'lockfileVersion' in lock || 'packages' in lock || 'workspaces' in lock
  if (!knownShape) {
    return { ok: false, status: 'unsupported', detail: `${file} 无法识别的内容结构` }
  }
  if (lock.lockfileVersion !== undefined && typeof lock.lockfileVersion !== 'number') {
    return { ok: false, status: 'failed', detail: `${file} lockfileVersion 字段格式无效` }
  }
  if (lock.packages !== undefined && !isRecord(lock.packages)) {
    return { ok: false, status: 'failed', detail: `${file} packages 字段格式无效` }
  }
  if (lock.workspaces !== undefined && !isRecord(lock.workspaces)) {
    return { ok: false, status: 'failed', detail: `${file} workspaces 字段格式无效` }
  }
  if (!isRecord(lock.packages)) {
    return { ok: false, status: 'failed', detail: `${file} 缺少 packages 映射` }
  }
  const packagesRecord = lock.packages
  const workspacesRecord = isRecord(lock.workspaces) ? lock.workspaces : {}

  const workspaceVersions = new Map<string, string>()
  for (const [workspace, version] of manifestVersions) {
    if (version) workspaceVersions.set(workspace, version)
  }
  for (const [rawWorkspace, rawEntry] of Object.entries(workspacesRecord)) {
    const workspace = normalizeLockPath(rawWorkspace)
    if (workspace === null) continue
    if (!isRecord(rawEntry)) continue
    if (!workspaceVersions.has(workspace) && typeof rawEntry.version === 'string' && rawEntry.version) {
      workspaceVersions.set(workspace, rawEntry.version)
    }
  }
  const resolveWorkspaceVersion = (rawTarget: string): string | undefined => {
    const target = normalizeLockPath(rawTarget.trim().replace(/^\.\//, ''))
    if (target === null) return undefined
    return workspaceVersions.get(target)
  }

  const nodes = new Map<string, LockNode>()
  let skipped = 0
  for (const [rawKey, rawValue] of Object.entries(packagesRecord)) {
    const key = normalizeBunKey(rawKey)
    const segments = parseBunKey(key)
    if (
      !key ||
      segments.length === 0 ||
      segments.some((segment) => !segment || segment === '..') ||
      !Array.isArray(rawValue) ||
      typeof rawValue[0] !== 'string'
    ) {
      skipped += 1
      continue
    }
    const parsedValue = splitBunPackageValue(rawValue[0])
    const keyName = segments[segments.length - 1] ?? ''
    const name = parsedValue?.name || keyName
    if (!name) {
      skipped += 1
      continue
    }
    let version = parsedValue?.version
    if (version) {
      const parenIndex = version.indexOf('(')
      if (parenIndex >= 0) version = version.slice(0, parenIndex)
    }
    if (version && version.startsWith('workspace:')) {
      version = resolveWorkspaceVersion(version.slice('workspace:'.length))
    }
    const metadata = rawValue.length > 2 && isRecord(rawValue[2]) ? rawValue[2] : undefined
    const node: LockNode = {
      key,
      name,
      deps: metadata ? collectDependencyNames(metadata) : [],
    }
    if (version) node.version = version
    nodes.set(key, node)
  }
  if (skipped > 0) notes.push(`${file} 中有 ${skipped} 条无法解析的包记录，已跳过`)

  const lookupDirect = (workspaceKey: string, depName: string): LockNode | null => {
    if (workspaceKey) {
      const prefixed = nodes.get(`${workspaceKey}/${depName}`)
      if (prefixed) return prefixed
    }
    return nodes.get(depName) ?? null
  }
  const lookupEdge = (node: LockNode, depName: string): LockNode | null => {
    const segments = parseBunKey(node.key)
    for (let length = segments.length; length >= 0; length -= 1) {
      const candidate = [...segments.slice(0, length), depName].join('/')
      const found = nodes.get(candidate)
      if (found) return found
    }
    return null
  }

  const extraSources: DeclarationSource[] = []
  const workspacePaths: string[] = []
  for (const [rawWorkspace, rawEntry] of Object.entries(workspacesRecord)) {
    const workspace = normalizeLockPath(rawWorkspace)
    if (workspace === null || workspace === '') continue
    workspacePaths.push(workspace)
    if (scannedWorkspaces.has(workspace) || !isRecord(rawEntry)) continue
    const decls = collectDeclarations(rawEntry, file, workspace, notes)
    if (decls.length > 0) extraSources.push({ workspaceKey: workspace, decls })
  }

  const model: LockModel = {
    file,
    resolveDirect: (workspaceKey, depName) => lookupDirect(workspaceKey, depName),
    resolveEdge: (node, depName) => lookupEdge(node, depName),
  }
  return { ok: true, model, extraSources, workspacePaths }
}
