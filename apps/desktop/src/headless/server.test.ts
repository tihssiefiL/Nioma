import { execFileSync } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Readable, Writable } from 'node:stream'
import { runHeadlessStdio, startHeadlessServer, type HeadlessServer } from './server'

let servers: HeadlessServer[] = []
let tempDirs: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function rpc(
  baseUrl: string,
  method: string,
  params?: unknown,
  token?: string,
): Promise<{ status: number; body: { ok?: boolean; result?: unknown; error?: { message?: string } } }> {
  const response = await fetch(`${baseUrl}/rpc`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ method, params }),
  })
  return { status: response.status, body: (await response.json()) as { ok?: boolean; result?: unknown; error?: { message?: string } } }
}

afterEach(async () => {
  for (const server of servers) await server.close()
  servers = []
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true })
  tempDirs = []
})

describe('headless server（H1 最小 Node Core）', () => {
  it('无 Electron 启动并完成项目/会话/文件/Git/搜索基础链路与 token 校验', async () => {
    const configDir = tempDir('nioma-headless-config-')
    const projectRoot = tempDir('nioma-headless-project-')
    mkdirSync(join(projectRoot, 'src'), { recursive: true })
    writeFileSync(join(projectRoot, 'hello.txt'), 'hello headless\n')
    execFileSync('git', ['init', '-q'], { cwd: projectRoot })
    execFileSync('git', ['config', 'user.email', 'headless@example.com'], { cwd: projectRoot })
    execFileSync('git', ['config', 'user.name', 'Headless'], { cwd: projectRoot })
    execFileSync('git', ['add', '.'], { cwd: projectRoot })
    execFileSync('git', ['commit', '-qm', 'init'], { cwd: projectRoot })

    const server = await startHeadlessServer({ configDir, port: 0, token: 'secret-token', version: 'test' })
    servers.push(server)

    const health = await fetch(`${server.url}/health`)
    expect(health.status).toBe(200)
    expect(await health.json()).toMatchObject({ ok: true, mode: 'headless', version: 'test' })

    const webUi = await fetch(`${server.url}/`)
    expect(webUi.status).toBe(200)
    expect(webUi.headers.get('content-type')).toContain('text/html')
    const webHtml = await webUi.text()
    expect(webHtml).toContain('Nioma Headless 控制台')
    expect(webHtml).toContain('EventSource')
    expect(webHtml).toContain('agent.send')
    expect(webHtml).toContain('agent.respond')

    // 未授权请求被拒绝。
    expect((await rpc(server.url, 'projects.list')).status).toBe(401)

    const added = await rpc(server.url, 'projects.add', { name: 'Headless Demo', root: projectRoot }, 'secret-token')
    expect(added.status).toBe(200)
    const project = added.body.result as { id: string; name: string }
    expect(project.name).toBe('Headless Demo')

    const created = await rpc(server.url, 'sessions.create', { projectId: project.id, title: '无界面会话' }, 'secret-token')
    const session = created.body.result as { id: string; title: string }
    expect(session.title).toBe('无界面会话')

    const list = await rpc(server.url, 'sessions.list', { projectId: project.id }, 'secret-token')
    expect((list.body.result as Array<{ id: string }>).map((s) => s.id)).toContain(session.id)

    const tree = await rpc(server.url, 'files.tree', { projectId: project.id }, 'secret-token')
    expect(JSON.stringify(tree.body.result)).toContain('hello.txt')
    const read = await rpc(server.url, 'files.read', { projectId: project.id, path: 'hello.txt' }, 'secret-token')
    expect(read.body.result).toMatchObject({ content: 'hello headless\n', truncated: false })

    // 路径穿越被拒绝。
    const escaped = await rpc(server.url, 'files.read', { projectId: project.id, path: '../outside.txt' }, 'secret-token')
    expect(escaped.status).toBe(400)

    const status = await rpc(server.url, 'git.status', { projectId: project.id }, 'secret-token')
    expect(status.status).toBe(200)
    expect(status.body.result).toMatchObject({ clean: true })
    const gitInspect = await rpc(server.url, 'git.inspect', { projectId: project.id }, 'secret-token')
    expect(JSON.stringify(gitInspect.body.result)).toContain('isRepo')
    const gitLog = await rpc(server.url, 'git.log', { projectId: project.id, limit: 5 }, 'secret-token')
    expect(Array.isArray(gitLog.body.result) && (gitLog.body.result as unknown[]).length >= 1).toBe(true)
    const firstCommitHash = (gitLog.body.result as Array<{ hash?: string }>)[0]?.hash
    expect(firstCommitHash).toBeTruthy()
    const gitCommitDetail = await rpc(server.url, 'git.commitDetail', { projectId: project.id, hash: firstCommitHash }, 'secret-token')
    expect(JSON.stringify(gitCommitDetail.body.result)).toContain('init')
    const gitBranches = await rpc(server.url, 'git.branches', { projectId: project.id }, 'secret-token')
    expect(JSON.stringify(gitBranches.body.result)).toContain('current')
    const gitRemotes = await rpc(server.url, 'git.remotes', { projectId: project.id }, 'secret-token')
    expect(Array.isArray(gitRemotes.body.result)).toBe(true)

    writeFileSync(join(projectRoot, 'hello.txt'), 'hello changed\n')
    const diff = await rpc(server.url, 'git.diff', { projectId: project.id, path: 'hello.txt' }, 'secret-token')
    expect(JSON.stringify(diff.body.result)).toContain('+hello changed')

    const history = await rpc(server.url, 'sessions.history', { sessionId: session.id, limit: 10 }, 'secret-token')
    expect(history.body.result).toMatchObject({ turns: [], hasMore: false, damagedLines: 0 })

    const search = await rpc(server.url, 'sessions.search', { query: 'headless' }, 'secret-token')
    expect(search.body.result).toMatchObject({ hits: [], scanned: 1, skipped: 0, truncated: false })

    // Core 事件流（SSE）：需鉴权，实时推送变更事件（含 replay 游标）。
    expect((await fetch(`${server.url}/events`)).status).toBe(401)
    const controller = new AbortController()
    const sse = await fetch(`${server.url}/events?token=secret-token&since=0`, { signal: controller.signal })
    expect(sse.status).toBe(200)
    const sseReader = sse.body!.getReader()
    const decoder = new TextDecoder()
    let sseText = ''
    const liveEvent = (async () => {
      while (!sseText.includes('memory.add')) {
        const chunk = await sseReader.read()
        if (chunk.done) break
        sseText += decoder.decode(chunk.value, { stream: true })
      }
      return sseText
    })()

    // 长期记忆端点（本地 Core 组合根内）。
    const memoryAdded = await rpc(server.url, 'memory.add', { text: '记住主色是深色' }, 'secret-token')
    const memoryId = (memoryAdded.body.result as { id: string }).id
    const eventText = await liveEvent
    expect(eventText).toContain('event: core')
    expect(eventText).toContain('memory.add')
    const lastEventId = [...eventText.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])).pop()
    expect(typeof lastEventId).toBe('number')
    controller.abort()
    expect(JSON.stringify(await rpc(server.url, 'memory.list', {}, 'secret-token').then((r) => r.body.result))).toContain('记住主色是深色')

    // 游标重连：断开期间发生的事件在带 Last-Event-ID 重连时补发。
    const offlineAdded = await rpc(server.url, 'memory.add', { text: '离线期间的事件' }, 'secret-token')
    const offlineId = (offlineAdded.body.result as { id: string }).id
    const reconnectController = new AbortController()
    const reconnectTimer = setTimeout(() => reconnectController.abort(), 5000)
    try {
      const reconnect = await fetch(`${server.url}/events`, {
        headers: {
          authorization: 'Bearer secret-token',
          'last-event-id': String(lastEventId),
        },
        signal: reconnectController.signal,
      })
      expect(reconnect.status).toBe(200)
      const reader = reconnect.body!.getReader()
      const decoder = new TextDecoder()
      let replayText = ''
      while (!replayText.includes('离线期间的事件')) {
        const chunk = await reader.read()
        if (chunk.done) break
        replayText += decoder.decode(chunk.value, { stream: true })
      }
      expect(replayText).toContain('memory.add')
      expect(replayText).toContain('离线期间的事件')
    } finally {
      clearTimeout(reconnectTimer)
      reconnectController.abort()
    }
    expect((await rpc(server.url, 'memory.remove', { id: memoryId }, 'secret-token')).body.result).toEqual({ removed: memoryId })
    expect((await rpc(server.url, 'memory.remove', { id: offlineId }, 'secret-token')).body.result).toEqual({ removed: offlineId })

    // 定时任务 CRUD 端点（仅索引配置，不触发运行）。
    const schedule = await rpc(
      server.url,
      'schedules.create',
      {
        input: {
          title: 'Headless 定时',
          mode: 'agent',
          output: 'session',
          projectId: project.id,
          prompt: 'echo',
          kind: 'interval',
          intervalMinutes: 60,
        },
      },
      'secret-token',
    )
    const scheduleId = (schedule.body.result as { id?: string })?.id
    expect(scheduleId).toBeTruthy()
    const schedules = await rpc(server.url, 'schedules.list', {}, 'secret-token')
    expect((schedules.body.result as Array<{ id: string }>).map((item) => item.id)).toContain(scheduleId)
    const updated = await rpc(server.url, 'schedules.update', { id: scheduleId, patch: { title: '已更新' } }, 'secret-token')
    expect((updated.body.result as { title?: string }).title).toBe('已更新')
    expect((await rpc(server.url, 'schedules.remove', { id: scheduleId }, 'secret-token')).body.result).toEqual({ removed: scheduleId })

    // Agent 运行时未注入时，agent.* 端点明确返回未启用；status 不抛错。
    expect((await rpc(server.url, 'agent.status', {}, 'secret-token')).body.result).toEqual({ enabled: false, runs: [] })
    expect((await rpc(server.url, 'agent.send', { sessionId: session.id, input: 'hi', channel: {} }, 'secret-token')).status).toBe(400)

    // 文件写操作与项目/会话删除端点。
    const createdFile = await rpc(server.url, 'files.create', { projectId: project.id, path: 'new-file.txt' }, 'secret-token')
    expect(createdFile.status).toBe(200)
    const statBefore = await rpc(server.url, 'files.stat', { projectId: project.id, path: 'new-file.txt' }, 'secret-token')
    const beforeHash = (statBefore.body.result as { sha256: string }).sha256
    expect(beforeHash).toMatch(/^[0-9a-f]{64}$/)
    const written = await rpc(server.url, 'files.write', {
      projectId: project.id,
      path: 'new-file.txt',
      content: 'written by headless\n',
      expectedSha256: beforeHash,
    }, 'secret-token')
    expect(written.body.result).toMatchObject({ content: 'written by headless\n', truncated: false })
    const conflict = await rpc(server.url, 'files.write', {
      projectId: project.id,
      path: 'new-file.txt',
      content: 'stale overwrite\n',
      expectedSha256: beforeHash,
    }, 'secret-token')
    expect(conflict.status).toBe(400)
    expect(conflict.body.error?.message).toContain('FILE_WRITE_CONFLICT')
    expect(JSON.stringify(await rpc(server.url, 'files.read', { projectId: project.id, path: 'new-file.txt' }, 'secret-token').then((r) => r.body.result))).toContain('written by headless')
    expect(JSON.stringify(await rpc(server.url, 'files.read', { projectId: project.id, path: 'new-file.txt' }, 'secret-token').then((r) => r.body.result))).toContain('written by headless')
    expect((await rpc(server.url, 'files.write', { projectId: project.id, path: 'missing.txt', content: 'x' }, 'secret-token')).status).toBe(400)
    const moved = await rpc(server.url, 'files.move', { projectId: project.id, from: 'new-file.txt', to: 'moved.txt' }, 'secret-token')
    expect(moved.status).toBe(200)
    expect(JSON.stringify(await rpc(server.url, 'files.tree', { projectId: project.id }, 'secret-token').then((r) => r.body.result))).toContain('moved.txt')
    expect((await rpc(server.url, 'files.delete', { projectId: project.id, path: 'moved.txt' }, 'secret-token')).status).toBe(200)
    expect((await rpc(server.url, 'files.create', { projectId: project.id, path: '../escape.txt' }, 'secret-token')).status).toBe(400)

    // 项目待办与会话任务计划端点。
    const todo = await rpc(server.url, 'todos.add', { projectId: project.id, text: 'Headless 待办' }, 'secret-token')
    const todoId = (todo.body.result as { id: string }).id
    expect(JSON.stringify(await rpc(server.url, 'todos.list', { projectId: project.id }, 'secret-token').then((r) => r.body.result))).toContain('Headless 待办')
    expect((await rpc(server.url, 'todos.toggle', { projectId: project.id, id: todoId }, 'secret-token')).body.result).toMatchObject({ done: true })
    expect((await rpc(server.url, 'todos.remove', { projectId: project.id, id: todoId }, 'secret-token')).body.result).toEqual({ removed: todoId })

    const taskPlan = await rpc(server.url, 'sessions.plan', { sessionId: session.id, steps: ['第一步', '第二步'], goal: 'Headless 计划' }, 'secret-token')
    const taskItems = taskPlan.body.result as Array<{ id: string; status: string }>
    expect(taskItems).toHaveLength(2)
    const doneTask = await rpc(server.url, 'sessions.taskStatus', { sessionId: session.id, taskId: taskItems[0]!.id, status: 'completed' }, 'secret-token')
    expect((doneTask.body.result as { status?: string }).status).toBe('completed')
    expect((await rpc(server.url, 'sessions.tasks', { sessionId: session.id }, 'secret-token')).body.result).toHaveLength(2)
    expect((await rpc(server.url, 'sessions.taskClear', { sessionId: session.id }, 'secret-token')).body.result).toEqual({ removed: 2 })

    // 项目/会话重命名、归档与星标端点。
    const renamedProject = await rpc(server.url, 'projects.rename', { projectId: project.id, name: 'Headless 改名' }, 'secret-token')
    expect((renamedProject.body.result as { name?: string }).name).toBe('Headless 改名')
    const archivedProject = await rpc(server.url, 'projects.setArchived', { projectId: project.id, archived: true }, 'secret-token')
    expect((archivedProject.body.result as { archived?: boolean }).archived).toBe(true)
    const renamedSession = await rpc(server.url, 'sessions.rename', { id: session.id, title: '新标题' }, 'secret-token')
    expect((renamedSession.body.result as { title?: string }).title).toBe('新标题')
    const archivedSession = await rpc(server.url, 'sessions.setArchived', { id: session.id, archived: true }, 'secret-token')
    expect((archivedSession.body.result as { archived?: boolean }).archived).toBe(true)
    const starredSession = await rpc(server.url, 'sessions.setStarred', { id: session.id, starred: true }, 'secret-token')
    expect((starredSession.body.result as { starred?: boolean }).starred).toBe(true)

    const exported = await rpc(server.url, 'sessions.export', { sessionId: session.id, format: 'markdown' }, 'secret-token')
    expect((exported.body.result as { format?: string; content?: string }).format).toBe('markdown')
    expect((exported.body.result as { content?: string }).content).toContain('新标题')
    const exportedJson = await rpc(server.url, 'sessions.export', { sessionId: session.id, format: 'json' }, 'secret-token')
    expect((exportedJson.body.result as { format?: string }).format).toBe('json')
    expect(() => JSON.parse((exportedJson.body.result as { content: string }).content)).not.toThrow()

    const removed = await rpc(server.url, 'sessions.remove', { sessionIds: [session.id] }, 'secret-token')
    expect(removed.body.result).toEqual({ removed: 1 })

    const unknown = await rpc(server.url, 'no.such.method', {}, 'secret-token')
    expect(unknown.status).toBe(400)
    expect(unknown.body.error?.message).toContain('未知方法')
  })
})


describe('headless stdio 传输（H1）', () => {
  it('逐行 JSON 请求/响应：成功、未知方法与非法 JSON 均可继续', async () => {
    const configDir = tempDir('nioma-headless-stdio-')
    const input = Readable.from([
      `${JSON.stringify({ id: 1, method: 'health' })}\n`,
      'not-json\n',
      `${JSON.stringify({ id: 2, method: 'projects.list' })}\n`,
      `${JSON.stringify({ id: 3, method: 'missing' })}\n`,
    ])
    let out = ''
    const output = new Writable({
      write(chunk, _encoding, callback) {
        out += String(chunk)
        callback()
      },
    })
    await runHeadlessStdio(input, output, { configDir, version: 'stdio-test' })
    const responses = out.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(responses).toHaveLength(4)
    expect(responses[0]).toMatchObject({ id: 1, ok: true, result: { mode: 'headless', version: 'stdio-test' } })
    expect(responses[1]).toMatchObject({ id: null, ok: false })
    expect(responses[2]).toEqual({ id: 2, ok: true, result: [] })
    expect(responses[3]).toMatchObject({ id: 3, ok: false, error: { message: '未知方法：missing' } })
  })
})


describe('headless stdio 事件流（R1 兼容扩展）', () => {
  it('emitEvents 时事件以 {"event":{...}} 行写出，且默认关闭保持无事件输出', async () => {
    const configDir = tempDir('nioma-headless-stdio-events-')
    const makeOutput = (): { output: Writable; read: () => string } => {
      let out = ''
      const output = new Writable({
        write(chunk, _encoding, callback) {
          out += String(chunk)
          callback()
        },
      })
      return { output, read: () => out }
    }
    const withEvents = makeOutput()
    const input = Readable.from([
      `${JSON.stringify({ id: 1, method: 'projects.add', params: { name: '事件项目', root: tempDir('nioma-live-root-') } })}\n`,
    ])
    await runHeadlessStdio(input, withEvents.output, { configDir, emitEvents: true })
    const lines = withEvents.read().trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>)
    // 事件行与响应行的先后顺序不保证：分别按形状断言。
    const eventLines = lines.filter((line) => typeof line.event === 'object' && line.event !== null)
    const responseLines = lines.filter((line) => typeof line.id === 'number' || typeof line.id === 'string')
    expect(eventLines.length).toBeGreaterThan(0)
    expect(eventLines[0]).toMatchObject({ event: { method: 'projects.add' } })
    expect(responseLines).toHaveLength(1)
    expect(responseLines[0]).toMatchObject({ id: 1, ok: true })

    const withoutEvents = makeOutput()
    const quietInput = Readable.from([
      `${JSON.stringify({ id: 1, method: 'projects.list' })}\n`,
    ])
    await runHeadlessStdio(quietInput, withoutEvents.output, { configDir })
    const quietLines = withoutEvents.read().trim().split('\n')
    expect(quietLines).toHaveLength(1)
    expect(JSON.parse(quietLines[0]!)).toMatchObject({ id: 1, ok: true })
    expect(withoutEvents.read()).not.toContain('"event"')
  })
})

describe('headless UDS 传输（H1）', () => {
  it('通过 Unix domain socket 提供 /health，权限 0600，关闭后清理 socket 文件', async () => {
    const configDir = tempDir('nioma-headless-uds-')
    const socketPath = join(tempDir('s-'), 's')
    const server = await startHeadlessServer({ configDir, socketPath, version: 'uds-test' })
    servers.push(server)
    expect(server.url).toBe(`unix:${socketPath}`)
    expect(existsSync(socketPath)).toBe(true)
    expect(statSync(socketPath).mode & 0o777).toBe(0o600)

    const body = await new Promise<string>((resolveBody, reject) => {
      const req = httpRequest({ socketPath, path: '/health', method: 'GET' }, (res) => {
        let text = ''
        res.on('data', (chunk) => {
          text += String(chunk)
        })
        res.on('end', () => resolveBody(text))
      })
      req.on('error', reject)
      req.end()
    })
    expect(JSON.parse(body)).toMatchObject({ ok: true, mode: 'headless', version: 'uds-test' })

    await server.close()
    servers = servers.filter((item) => item !== server)
    expect(existsSync(socketPath)).toBe(false)
  })
})
