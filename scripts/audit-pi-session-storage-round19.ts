/**
 * 第十九轮：Pi SDK 1.10 会话持久化公开能力审计（只读/隔离临时目录）。
 * 不修改 node_modules，不依赖私有字段，不读取真实用户数据。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '@earendil-works/pi-coding-agent'

const dir = mkdtempSync(join(tmpdir(), 'nioma-pi-audit-'))
const report: Record<string, unknown> = {
  generatedAt: new Date().toISOString(),
  sdkVersion: (await import('@earendil-works/pi-coding-agent/package.json', { with: { type: 'json' } })).default.version,
  publicApi: {
    SessionManagerInMemory: typeof (SessionManager as unknown as { inMemory?: unknown }).inMemory === 'function',
    SessionManagerCreate: typeof SessionManager.create === 'function',
    SessionManagerOpen: typeof SessionManager.open === 'function',
    SessionManagerForkFrom: typeof (SessionManager as unknown as { forkFrom?: unknown }).forkFrom === 'function',
    SessionManagerList: typeof SessionManager.list === 'function',
    getHeader: typeof SessionManager.prototype.getHeader === 'function',
    getEntries: typeof SessionManager.prototype.getEntries === 'function',
    isPersisted: typeof SessionManager.prototype.isPersisted === 'function',
  },
}

try {
  // 1) 内存 SessionManager：公开构造 + 追加 + 分支 + 压缩条目 + 导出/导入
  const cwd = join(dir, 'project')
  mkdirSync(cwd, { recursive: true })
  const memory = SessionManager.inMemory(cwd, { id: 'audit-memory-session' })
  const userMessage = {
    role: 'user',
    content: [{ type: 'text', text: 'audit synthetic user message' }],
    timestamp: Date.now(),
  } as never
  const assistantMessage = {
    role: 'assistant',
    content: [{ type: 'text', text: 'audit synthetic assistant reply' }],
    api: 'mock',
    provider: 'mock',
    model: 'mock-model',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: Date.now(),
  } as never
  const id1 = memory.appendMessage(userMessage)
  const id2 = memory.appendMessage(assistantMessage)
  const exportedHeader = memory.getHeader()
  const exportedEntries = memory.getEntries()
  const treeBefore = JSON.stringify(memory.getTree())

  // 新对话分支 + 压缩条目（内存模式）
  memory.branch(id1)
  memory.appendMessage({
    ...(userMessage as object),
    content: [{ type: 'text', text: 'audit branch message' }],
  } as never)
  const compactionId = memory.appendCompaction('audit synthetic summary', id2, 100)
  const branchedEntries = memory.getEntries()

  // 重新导入到新的内存管理器（模拟 Nioma 加密持久化后恢复）
  const reconstructed = SessionManager.inMemory(cwd, { id: 'audit-memory-session' }, [
    exportedHeader!,
    ...exportedEntries,
  ])
  const reconstructMatches =
    reconstructed.getEntryCount() === exportedEntries.length &&
    JSON.stringify(reconstructed.getTree()) === treeBefore

  report.inMemory = {
    isPersisted: memory.isPersisted(),
    sessionFile: memory.getSessionFile() ?? null,
    headerExportable: exportedHeader?.type === 'session',
    entriesExported: exportedEntries.length,
    branchAndCompactionSupported: Boolean(compactionId) && branchedEntries.length > exportedEntries.length,
    reconstructFromPublicEntries: reconstructMatches,
    filesWrittenInProject: readdirSync(cwd),
  }

  // 2) 文件 SessionManager：确认默认仍写明文 JSONL（当前生产接入路径）
  const fileDir = join(dir, 'pi-files')
  const fileManager = SessionManager.create(cwd, fileDir)
  fileManager.appendMessage(userMessage)
  fileManager.appendMessage(assistantMessage)
  const file = fileManager.getSessionFile()!
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : ''
  report.fileBacked = {
    isPersisted: fileManager.isPersisted(),
    sessionFileCreated: existsSync(file),
    containsPlaintextMarker: raw.includes('audit synthetic user message'),
    fileBytes: raw.length,
    lineCount: raw.split('\n').filter(Boolean).length,
  }
  report.png = existsSync('/non-existent') // placeholder to keep type simple
  delete (report as { png?: unknown }).png

  // 3) 结论（供文档引用）
  report.conclusion = {
    customStorageInterface: false,
    reasonCustomStorage:
      'SessionManager 构造函数私有；公开工厂只有 create/open/continueRecent/inMemory/forkFrom，没有可注入的持久化存储接口。',
    inMemorySupported: true,
    importExportSupported: true,
    branchCompactionInMemory: true,
    filePathDependencies: [
      'Nioma 现有 resume/fork/rewind/子会话恢复通过 SessionManager.open(file)/createBranchedSession(leaf) 获得并记录文件路径',
      'in-memory 模式下 getSessionFile()=undefined、createBranchedSession() 返回 undefined，需改写所有依赖文件路径的调用链',
      'Pi 自身的压缩/分支/上下文构建可在内存 SessionManager 上运行（appendCompaction/branch/getBranch/buildSessionContext）',
    ],
    otherPlaintextSdkPaths: [
      'agentDir 下的 auth.json / settings.json / trust / crash-log / session-export 等元数据或导出路径（非会话 transcript 主体，未在 Nioma 主链路写入用户对话标记的实测残留中出现）',
      'sessions/<id>/pi/*.jsonl 仍是当前生产链路唯一被扫描到的会话正文明文副本',
    ],
    chosenOption: 'D',
    chosenReason:
      '公开 inMemory + 条目导入导出能力存在，但 Nioma 的恢复/分叉/回退/子会话仍依赖文件路径语义；本轮不改写这些链路，明确标注技术阻塞与后续适配方案，不伪造 transcript 加密完成。',
  }
  report.ok = true
} catch (error) {
  report.ok = false
  report.error = error instanceof Error ? error.stack ?? error.message : String(error)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
