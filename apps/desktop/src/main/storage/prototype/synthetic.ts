import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

/**
 * 隔离测试与评测共用的合成存储夹具（M9 第一阶段）。
 *
 * 所有内容都是确定性生成的合成数据（固定种子），包含中文、特殊字符、代码、
 * Markdown、工具输入输出与二进制附件，用于数据完整性对比、迁移/备份演练和
 * 性能评测；不读取任何真实用户数据。
 */

export interface SyntheticStorageSpec {
  sessions: number
  messagesPerSession: number
  /** 额外生成的工具记录数（分散到各会话）。 */
  toolRecordsPerSession?: number
  /** 数据量大的 Markdown/代码片段（每 N 条消息注入一块）。 */
  richEvery?: number
  seed?: number
}

export interface StorageSummary {
  fileCount: number
  totalBytes: number
  damagedLines: number
  projects: number
  sessions: number
  messages: number
  messageOrderHash: string
  toolRecords: number
  taskLinks: string[]
  memoryEntries: number
  usageRecords: number
  usageInput: number
  usageOutput: number
  fileRefs: number
  libraryTemplates: number
  schedules: number
  hasCjkText: boolean
  binaryAttachmentSha: string
}

export interface LegacyFileMap {
  [relativePath: string]: Buffer
}

function prng(seed: number): () => number {
  let state = (seed >>> 0) || 1
  return () => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return ((state >>> 0) % 1_000_000) / 1_000_000
  }
}

const RICH_SAMPLE = [
  '# 设计说明',
  '',
  '这是一个包含中文与特殊字符（<>&"\'）的合成消息。',
  '```ts',
  'export function compute(value: number): number {',
  '  return value * 2 // 合成代码块',
  '}',
  '```',
  '',
  '| 列一 | 列二 |',
  '| --- | --- |',
  '| 中文 | data |',
].join('\n')

function specialText(index: number): string {
  return `中文消息 ${index} · 特殊字符 <>&"' \`code\` / 路径 a/b/c — 换行\n第二行`
}

/** 生成合成明文存储目录（模拟现有非加密数据布局）。 */
export function writeSyntheticLegacyStorage(
  dir: string,
  spec: SyntheticStorageSpec,
): StorageSummary {
  const random = prng(spec.seed ?? 42)
  const richEvery = spec.richEvery ?? 0
  const toolPerSession = spec.toolRecordsPerSession ?? 2
  const projects: Array<{ id: string; name: string; root: string }> = []
  const sessions: Array<{ id: string; projectId: string; title: string; createdAt: number }> = []
  const projectsCount = Math.max(1, Math.min(4, Math.ceil(spec.sessions / 25)))
  for (let p = 0; p < projectsCount; p += 1) {
    projects.push({ id: `p${p + 1}`, name: `合成项目${p + 1}`, root: `/tmp/synthetic/project-${p + 1}` })
  }
  const memoryEntries: Array<{ id: string; scope: string; projectId?: string; text: string }> = []
  for (let i = 0; i < Math.max(4, Math.ceil(spec.sessions / 10)); i += 1) {
    memoryEntries.push({
      id: `m${i + 1}`,
      scope: i % 2 === 0 ? 'global' : 'project',
      ...(i % 2 === 0 ? {} : { projectId: projects[i % projects.length]!.id }),
      text: `长期记忆条目 ${i + 1}：用户偏好与项目事实（合成）`,
    })
  }
  const todos = {
    version: 1,
    items: [{ id: 'td1', text: '合成待办：整理迁移清单', done: false }],
  }
  const usageLines: string[] = []
  const templates = {
    version: 1,
    templates: [{ id: 'tpl1', name: '周报模板', content: '## 本周完成\n- ' }],
  }
  const schedules = { version: 1, schedules: [{ id: 'sch1', title: '每日巡检（合成）', prompt: '整理提交' }] }
  const uiPrefs = { version: 1, theme: 'dark', sidePanelTab: 'files' }

  const messageOrder = createHash('sha256')
  let messages = 0
  let toolRecords = 0
  const taskLinks: string[] = []
  let fileRefs = 0
  let binaryAttachmentSha = ''

  mkdirSync(dir, { recursive: true })
  for (let s = 0; s < spec.sessions; s += 1) {
    const sessionId = `s${String(s + 1).padStart(4, '0')}`
    const projectId = projects[s % projects.length]!.id
    sessions.push({
      id: sessionId,
      projectId,
      title: `合成会话 ${s + 1}`,
      createdAt: 1_700_000_000_000 + s * 1000,
    })
    const sessionDir = join(dir, 'sessions', sessionId)
    mkdirSync(sessionDir, { recursive: true })
    const events: string[] = []
    for (let m = 0; m < spec.messagesPerSession; m += 1) {
      const id = `${sessionId}-m${m}`
      const role = m % 2 === 0 ? 'user' : 'assistant'
      const rich = richEvery > 0 && m > 0 && m % richEvery === 0
      const text = rich ? `${specialText(m)}\n${RICH_SAMPLE}` : specialText(m)
      events.push(
        JSON.stringify({ id, type: 'message', role, text, at: 1_700_000_000_000 + m, seq: m }),
      )
      messageOrder.update(`${sessionId}:${id}:${role}:${text.length}\n`)
      messages += 1
      if (rich) fileRefs += 1
      if (random() < 0.2) fileRefs += 1
    }
    for (let t = 0; t < toolPerSession; t += 1) {
      const id = `${sessionId}-tool${t}`
      const record = {
        id,
        type: 'tool',
        name: t % 2 === 0 ? 'read' : 'bash',
        input: { path: `src/${sessionId}/file-${t}.ts` },
        output: `合成工具输出 ${t}：${'x'.repeat(64)}`,
        toolCallId: `${sessionId}-call-${t}`,
        at: 1_700_000_000_000 + 10_000 + t,
      }
      events.push(JSON.stringify(record))
      toolRecords += 1
      messageOrder.update(`${sessionId}:tool:${id}:${record.toolCallId}\n`)
    }
    writeFileSync(join(sessionDir, 'events.jsonl'), `${events.join('\n')}\n`, 'utf8')
    const tasks = {
      version: 1,
      tasks: [{ id: `${sessionId}-task1`, title: '合成任务', status: 'pending', messageId: `${sessionId}-m0` }],
    }
    writeFileSync(join(sessionDir, 'tasks.json'), `${JSON.stringify(tasks, null, 2)}\n`, 'utf8')
    taskLinks.push(`${sessionId}:${sessionId}-task1`)
    const binary = Buffer.from(Array.from({ length: 64 }, (_, index) => (index * 7 + s) % 256))
    const attachmentPayload = {
      version: 1,
      items: [
        {
          id: `${sessionId}-att1`,
          name: `附件-${s + 1}.bin`,
          mime: 'application/octet-stream',
          size: binary.length,
          dataBase64: binary.toString('base64'),
        },
      ],
    }
    writeFileSync(
      join(sessionDir, 'attachments.json'),
      `${JSON.stringify(attachmentPayload, null, 2)}\n`,
      'utf8',
    )
    if (s === 0) {
      binaryAttachmentSha = createHash('sha256').update(binary).digest('hex')
    }
    usageLines.push(
      JSON.stringify({
        id: `${sessionId}-u1`,
        sessionId,
        projectId,
        input: 1000 + s,
        output: 200 + s,
        at: 1_700_000_000_000 + s,
      }),
    )
  }
  writeFileSync(
    join(dir, 'projects.json'),
    `${JSON.stringify({ version: 1, projects, sessions }, null, 2)}\n`,
    'utf8',
  )
  writeFileSync(
    join(dir, 'memory.json'),
    `${JSON.stringify({ version: 1, entries: memoryEntries }, null, 2)}\n`,
    'utf8',
  )
  writeFileSync(join(dir, 'todos.json'), `${JSON.stringify(todos, null, 2)}\n`, 'utf8')
  writeFileSync(join(dir, 'usage-ledger.jsonl'), `${usageLines.join('\n')}\n`, 'utf8')
  writeFileSync(join(dir, 'library-templates.json'), `${JSON.stringify(templates, null, 2)}\n`, 'utf8')
  writeFileSync(join(dir, 'schedules.json'), `${JSON.stringify(schedules, null, 2)}\n`, 'utf8')
  writeFileSync(join(dir, 'ui.json'), `${JSON.stringify(uiPrefs, null, 2)}\n`, 'utf8')

  return summarizeFileMap(readFilesRecursive(dir))
}

/** 写出合成凭据/敏感配置（备份演练用于验证它们不会被默认打包）。 */
export function writeSyntheticSecrets(dir: string): Record<string, string> {
  const files: Record<string, string> = {
    'channels.json': JSON.stringify({ channels: [{ id: 'ch-1', apiKey: 'SENSITIVE-CHANNEL-KEY' }] }),
    'secret-keys.json': JSON.stringify({ version: 1, keys: {} }),
    'secrets.v2.json': JSON.stringify({ envelope: 'SENSITIVE-ENCRYPTED' }),
    'secrets.state.json': JSON.stringify({ version: 2 }),
    'remote-config.json': JSON.stringify({ enabled: false, pairing: 'SENSITIVE-PAIRING' }),
    'remote-identity.json': JSON.stringify({ identity: 'SENSITIVE-IDENTITY' }),
    'mcp.json': JSON.stringify({ mcpServers: { demo: { env: { TOKEN: 'SENSITIVE-MCP' } } } }),
    'worker-config.json': JSON.stringify({ token: 'SENSITIVE-WORKER' }),
  }
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), `${content}\n`, 'utf8')
  }
  return files
}

export function readFilesRecursive(root: string): LegacyFileMap {
  const files: LegacyFileMap = {}
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) files[relative(root, full).split('\\').join('/')] = readFileSync(full)
    }
  }
  walk(root)
  return files
}

export function writeFileMap(root: string, files: LegacyFileMap): void {
  for (const [rel, data] of Object.entries(files)) {
    const full = join(root, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, data)
  }
}

/**
 * 从「相对路径 → 明文字节」映射计算语义摘要：用于迁移/备份恢复前后逐项比对
 * （项目、会话、消息、顺序哈希、工具记录、任务关联、记忆、费用、文件引用、
 * 中文标记、二进制附件摘要）。只输出计数与哈希，不含用户内容。
 */
export function summarizeFileMap(files: LegacyFileMap): StorageSummary {
  const summary: StorageSummary = {
    fileCount: Object.keys(files).length,
    totalBytes: 0,
    damagedLines: 0,
    projects: 0,
    sessions: 0,
    messages: 0,
    messageOrderHash: '',
    toolRecords: 0,
    taskLinks: [],
    memoryEntries: 0,
    usageRecords: 0,
    usageInput: 0,
    usageOutput: 0,
    fileRefs: 0,
    libraryTemplates: 0,
    schedules: 0,
    hasCjkText: false,
    binaryAttachmentSha: '',
  }
  const order = createHash('sha256')
  const sessionIds = new Set<string>()
  let binary = Buffer.alloc(0)
  for (const [rel, data] of Object.entries(files).sort(([a], [b]) => a.localeCompare(b))) {
    summary.totalBytes += data.length
    if (data.includes(Buffer.from('中文消息', 'utf8'))) summary.hasCjkText = true
    if (rel === 'projects.json') {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as {
          projects?: unknown[]
          sessions?: Array<{ id: string }>
        }
        summary.projects = parsed.projects?.length ?? 0
        for (const session of parsed.sessions ?? []) sessionIds.add(session.id)
      } catch {
        summary.damagedLines += 1
      }
    } else if (rel.startsWith('sessions/') && rel.endsWith('/events.jsonl')) {
      const sid = rel.split('/')[1] ?? ''
      const lines = data.toString('utf8').split('\n').filter((line) => line.trim() !== '')
      for (const line of lines) {
        let event: {
          id?: string
          type?: string
          role?: string
          text?: string
          toolCallId?: string
        }
        try {
          event = JSON.parse(line) as typeof event
        } catch {
          summary.damagedLines += 1
          continue
        }
        if (event.type === 'message') {
          summary.messages += 1
          order.update(`${sid}:${event.id}:${event.role}:${(event.text ?? '').length}\n`)
          if ((event.text ?? '').includes('中文消息')) summary.hasCjkText = true
        } else if (event.type === 'tool') {
          summary.toolRecords += 1
          order.update(`${sid}:tool:${event.id}:${event.toolCallId ?? ''}\n`)
        }
      }
    } else if (rel.startsWith('sessions/') && rel.endsWith('/tasks.json')) {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as { tasks?: Array<{ id: string }> }
        const sid = rel.split('/')[1] ?? ''
        for (const task of parsed.tasks ?? []) summary.taskLinks.push(`${sid}:${task.id}`)
      } catch {
        summary.damagedLines += 1
      }
    } else if (rel.startsWith('sessions/') && rel.endsWith('/attachments.json')) {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as {
          items?: Array<{ size?: number; dataBase64?: string }>
        }
        const first = parsed.items?.[0]
        if (first?.dataBase64) {
          binary = Buffer.from(first.dataBase64, 'base64')
          summary.fileRefs += parsed.items!.length
        }
      } catch {
        summary.damagedLines += 1
      }
    } else if (rel === 'memory.json') {
      try {
        const parsed = JSON.parse(data.toString('utf8')) as { entries?: unknown[] }
        summary.memoryEntries = parsed.entries?.length ?? 0
      } catch {
        summary.damagedLines += 1
      }
    } else if (rel === 'usage-ledger.jsonl') {
      const lines = data.toString('utf8').split('\n').filter((line) => line.trim() !== '')
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as { input?: number; output?: number }
          summary.usageRecords += 1
          summary.usageInput += entry.input ?? 0
          summary.usageOutput += entry.output ?? 0
        } catch {
          summary.damagedLines += 1
        }
      }
    } else if (rel === 'library-templates.json') {
      const parsed = JSON.parse(data.toString('utf8')) as { templates?: unknown[] }
      summary.libraryTemplates = parsed.templates?.length ?? 0
    } else if (rel === 'schedules.json') {
      const parsed = JSON.parse(data.toString('utf8')) as { schedules?: unknown[] }
      summary.schedules = parsed.schedules?.length ?? 0
    }
  }
  summary.sessions = sessionIds.size
  summary.taskLinks.sort()
  summary.messageOrderHash = order.digest('hex')
  summary.binaryAttachmentSha = createHash('sha256').update(binary).digest('hex')
  return summary
}

export function summarizeDirectory(root: string): StorageSummary {
  return summarizeFileMap(readFilesRecursive(root))
}

export function totalBytesOf(dir: string): number {
  let total = 0
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) total += statSync(full).size
    }
  }
  walk(dir)
  return total
}
