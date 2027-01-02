/**
 * 三模式性能对照共用夹具：相同数据规模、相同项目内容、相同会话日志格式。
 * 只写派生/测试数据目录（隔离临时 home），不触碰任何真实用户数据。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface PerfFixtureOptions {
  homeDir: string
  projectRoot: string
  /** 会话数量（含默认会话）。 */
  sessions: number
  /** 每个会话的往返轮数。 */
  turnsPerSession: number
  projectId?: string
}

export interface PerfFixture {
  homeDir: string
  projectRoot: string
  projectId: string
  sessionIds: string[]
  turnCount: number
  totalLogBytes: number
}

const SESSION_FORMAT_VERSION = 1

function turnText(index: number, session: number): string {
  return `perf-fixture 会话 ${session} 第 ${index} 轮：这里是一段用于测量历史恢复与索引开销的固定长度回复文本。` +
    '本地优先的桌面 Agent 需要稳定地加载会话历史、渲染末轮摘要并支持分页。'.repeat(2)
}

/** 写入与真实产品一致的 projects.json / sessions/<id>/events.jsonl / 项目文件。 */
export function writePerfFixture(options: PerfFixtureOptions): PerfFixture {
  const projectId = options.projectId ?? 'perf-project'
  const now = Date.now()
  const home = options.homeDir
  const project = options.projectRoot
  mkdirSync(home, { recursive: true })
  mkdirSync(join(home, 'sessions'), { recursive: true })
  mkdirSync(join(project, 'src'), { recursive: true })

  writeFileSync(
    join(project, 'hello.txt'),
    'PERF_FIXTURE_FILE_CONTENT\n',
    'utf8',
  )
  writeFileSync(
    join(project, 'src', 'index.ts'),
    `export function greet(name: string): string {\n  return \`hello \${name}\`\n}\n`,
    'utf8',
  )
  writeFileSync(join(project, 'README.md'), '# Perf Fixture\n\n用于 Rust Core 与 Node/Electron 对照测量的固定夹具。\n', 'utf8')

  // 占位渠道：跳过首次引导，不访问真实网络。
  writeFileSync(
    join(home, 'channels.json'),
    JSON.stringify([
      {
        id: 'perf-placeholder-channel',
        provider: 'openai',
        label: '占位渠道',
        baseUrl: 'https://example.invalid/v1',
        models: ['placeholder-model'],
        createdAt: now,
        updatedAt: now,
      },
    ]),
    'utf8',
  )

  const sessionIds: string[] = []
  const sessionEntries: Array<Record<string, unknown>> = []
  let totalLogBytes = 0
  for (let index = 0; index < options.sessions; index += 1) {
    const sessionId = index === 0 ? 'perf-session-0' : `perf-session-${index}`
    sessionIds.push(sessionId)
    sessionEntries.push({
      id: sessionId,
      projectId,
      mode: index % 5 === 0 ? 'agent' : 'chat',
      title: `性能夹具会话 ${index}`,
      channelId: '',
      modelId: '',
      status: 'idle',
      createdAt: now - (options.sessions - index) * 1000,
      updatedAt: now - index * 500,
    })
    const dir = join(home, 'sessions', sessionId)
    mkdirSync(dir, { recursive: true })
    const lines: string[] = [
      JSON.stringify({ type: 'session/header', formatVersion: SESSION_FORMAT_VERSION, createdAt: now - 1000 }),
    ]
    for (let turn = 0; turn < options.turnsPerSession; turn += 1) {
      const turnId = `turn-${index}-${turn}`
      const startedAt = now - (options.turnsPerSession - turn) * 1000
      lines.push(
        JSON.stringify({
          type: 'turn/start',
          turnId,
          input: `perf-fixture 会话 ${index} 第 ${turn} 轮提问`,
          modelId: 'mock-model',
          at: startedAt,
        }),
      )
      lines.push(
        JSON.stringify({
          type: 'turn/end',
          turnId,
          text: turnText(turn, index),
          status: 'done',
          changes: [],
          steps: [],
          startedAt,
          durationMs: 120,
        }),
      )
    }
    const content = `${lines.join('\n')}\n`
    writeFileSync(join(dir, 'events.jsonl'), content, 'utf8')
    totalLogBytes += Buffer.byteLength(content)
  }

  writeFileSync(
    join(home, 'projects.json'),
    JSON.stringify({
      version: 1,
      projects: [{ id: projectId, name: '性能夹具项目', root: project, createdAt: now, updatedAt: now }],
      sessions: sessionEntries,
    }),
    'utf8',
  )
  writeFileSync(
    join(home, 'ui.json'),
    JSON.stringify({
      theme: 'dark',
      selection: { mode: 'agent', projectId, sessionId: sessionIds[0] },
    }),
    'utf8',
  )

  return {
    homeDir: home,
    projectRoot: project,
    projectId,
    sessionIds,
    turnCount: options.sessions * options.turnsPerSession,
    totalLogBytes,
  }
}
