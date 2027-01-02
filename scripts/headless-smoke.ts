/** 无 Electron Headless 冒烟：启动 out/main/headless.js 并通过 HTTP 完成基础链路。 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { request as httpRequest } from 'node:http'

const entry = process.env.NIOMA_HEADLESS_ENTRY ? resolve(process.env.NIOMA_HEADLESS_ENTRY) : resolve('apps/desktop/out/main/headless.js')
const home = mkdtempSync(join(tmpdir(), 'nioma-headless-smoke-'))
const projectRoot = mkdtempSync(join(tmpdir(), 'nioma-headless-project-'))

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function main(): Promise<void> {
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  writeFileSync(join(projectRoot, 'hello.txt'), 'hello headless\n')
  execFileSync('git', ['init', '-q'], { cwd: projectRoot })
  execFileSync('git', ['config', 'user.email', 'headless@example.com'], { cwd: projectRoot })
  execFileSync('git', ['config', 'user.name', 'Headless'], { cwd: projectRoot })
  execFileSync('git', ['add', '.'], { cwd: projectRoot })
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: projectRoot })

  const node = process.env.NIOMA_HEADLESS_NODE || process.execPath
  const token = 'headless-smoke-token'
  const child = spawn(node, [entry], {
    env: { ...process.env, NIOMA_HOME: home, NIOMA_HEADLESS_PORT: '0', NIOMA_HEADLESS_TOKEN: token },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let socketChild: ReturnType<typeof spawn> | null = null
  const socketPath = resolve(`.headless-smoke-${process.pid}.sock`)
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk)
  })
  try {
    const line = await new Promise<string>((resolveLine, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error(`headless 启动超时：${stderr}`)), 10_000)
      child.stdout.on('data', (chunk) => {
        buffer += String(chunk)
        const newline = buffer.indexOf('\n')
        if (newline >= 0) {
          clearTimeout(timer)
          resolveLine(buffer.slice(0, newline))
        }
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`headless 提前退出 code=${code} ${stderr}`))
      })
    })
    const started = JSON.parse(line) as { headless?: boolean; url?: string; port?: number }
    assert(started.headless === true && started.url, 'headless 启动输出无效')
    const base = started.url
    const unauthorized = await fetch(`${base}/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ method: 'projects.list' }),
    })
    assert(unauthorized.status === 401, `未带 token 应返回 401，实际 ${unauthorized.status}`)

    const rpc = async (method: string, params?: unknown): Promise<any> => {
      const response = await fetch(`${base}/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ method, params }),
      })
      const body = (await response.json()) as { ok?: boolean; result?: unknown; error?: { message?: string } }
      assert(response.status === 200 && body.ok, `${method} 失败：${JSON.stringify(body)}`)
      return body.result
    }

    const health = (await (await fetch(`${base}/health`)).json()) as { ok?: boolean; mode?: string }
    assert(health.ok === true && health.mode === 'headless', 'health 异常')
    const webUi = await fetch(`${base}/`)
    assert(webUi.status === 200, `Web 控制台不可用：${webUi.status}`)
    const webHtml = await webUi.text()
    assert(webHtml.includes('Nioma Headless 控制台') && webHtml.includes('EventSource'), 'Web 控制台页面内容异常')

    const project = (await rpc('projects.add', { name: 'Headless Smoke', root: projectRoot })) as { id: string }
    const session = (await rpc('sessions.create', { projectId: project.id, title: 'headless 会话' })) as { id: string }
    const sessions = (await rpc('sessions.list', { projectId: project.id })) as Array<{ id: string }>
    assert(sessions.some((item) => item.id === session.id), 'sessions.list 缺少新会话')
    const history = (await rpc('sessions.history', { sessionId: session.id, limit: 10 })) as { turns: unknown[] }
    assert(history.turns.length === 0, 'sessions.history 异常')
    // SSE 事件流冒烟：带 token 连接，变更后收到 core 事件。
    const sseController = new AbortController()
    const sseResponse = await fetch(`${base}/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: sseController.signal,
    })
    assert(sseResponse.status === 200, `SSE 连接失败：${sseResponse.status}`)
    const sseReader = sseResponse.body!.getReader()
    const sseDecoder = new TextDecoder()
    let sseText = ''
    const sseEvent = (async () => {
      while (!sseText.includes('memory.add')) {
        const chunk = await sseReader.read()
        if (chunk.done) break
        sseText += sseDecoder.decode(chunk.value, { stream: true })
      }
      return sseText
    })()
    await rpc('memory.add', { text: 'smoke memory event' })
    const eventText = await sseEvent
    assert(eventText.includes('event: core') && eventText.includes('memory.add'), 'SSE 事件推送异常')
    sseController.abort()

    const exportedMd = (await rpc('sessions.export', { sessionId: session.id, format: 'markdown' })) as { format?: string; content?: string }
    assert(exportedMd.format === 'markdown' && exportedMd.content?.includes('headless 会话'), 'sessions.export markdown 异常')
    const exportedJson = (await rpc('sessions.export', { sessionId: session.id, format: 'json' })) as { format?: string; content?: string }
    assert(exportedJson.format === 'json' && exportedJson.content, 'sessions.export json 异常')
    JSON.parse(exportedJson.content!)
    const search = (await rpc('sessions.search', { query: 'headless' })) as { scanned: number }
    assert(search.scanned >= 1, 'sessions.search 未扫描')
    const tree = JSON.stringify(await rpc('files.tree', { projectId: project.id }))
    assert(tree.includes('hello.txt'), 'files.tree 缺少 hello.txt')
    const reading = (await rpc('files.read', { projectId: project.id, path: 'hello.txt' })) as { content?: string }
    assert(reading.content === 'hello headless\n', 'files.read 内容不一致')
    const status = (await rpc('git.status', { projectId: project.id })) as { clean?: boolean }
    assert(status.clean === true, 'git.status 应为 clean')
    const gitLog = (await rpc('git.log', { projectId: project.id, limit: 5 })) as unknown[]
    assert(Array.isArray(gitLog) && gitLog.length >= 1, 'git.log 异常')
    const gitBranches = JSON.stringify(await rpc('git.branches', { projectId: project.id }))
    assert(gitBranches.includes('current'), 'git.branches 异常')
    const written = (await rpc('files.write', { projectId: project.id, path: 'hello.txt', content: 'hello changed\n' })) as { content?: string }
    assert(written.content === 'hello changed\n', 'files.write 失败')
    const diff = JSON.stringify(await rpc('git.diff', { projectId: project.id, path: 'hello.txt' }))
    assert(diff.includes('+hello changed'), 'git.diff 缺少变更')
    // stdio 传输（无端口）冒烟：health + projects.list。
    const stdioChild = spawn(node, [entry, '--stdio'], {
      env: { ...process.env, NIOMA_HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdioOut = ''
    stdioChild.stdout.on('data', (chunk) => {
      stdioOut += String(chunk)
    })
    stdioChild.stdin.write(`${JSON.stringify({ id: 1, method: 'health' })}\n`)
    stdioChild.stdin.write(`${JSON.stringify({ id: 2, method: 'projects.list' })}\n`)
    stdioChild.stdin.end()
    await new Promise<void>((resolveExit, reject) => {
      const timer = setTimeout(() => reject(new Error('stdio headless 超时')), 5000)
      stdioChild.once('exit', () => {
        clearTimeout(timer)
        resolveExit()
      })
    })
    const stdioLines = stdioOut.trim().split('\n').map((item) => JSON.parse(item) as { ok?: boolean; id?: number })
    assert(stdioLines.length >= 2 && stdioLines[0]?.ok === true && stdioLines[0]?.id === 1, 'stdio health 失败')
    assert(stdioLines[1]?.ok === true && stdioLines[1]?.id === 2, 'stdio projects.list 失败')

    // Unix domain socket 传输冒烟：权限 0600、health + 带 token 的 projects.list、关闭清理。
    socketChild = spawn(node, [entry, `--socket=${socketPath}`], {
      env: { ...process.env, NIOMA_HOME: home, NIOMA_HEADLESS_TOKEN: token },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let socketStderr = ''
    socketChild.stderr?.on('data', (chunk) => { socketStderr += String(chunk) })
    const socketLine = await new Promise<string>((resolveLine, reject) => {
      let buffer = ''
      const timer = setTimeout(() => reject(new Error(`UDS headless 启动超时：${socketStderr}`)), 10_000)
      socketChild!.stdout?.on('data', (chunk) => {
        buffer += String(chunk)
        const newline = buffer.indexOf('\n')
        if (newline >= 0) {
          clearTimeout(timer)
          resolveLine(buffer.slice(0, newline))
        }
      })
      socketChild!.once('exit', (code) => {
        clearTimeout(timer)
        reject(new Error(`UDS headless 提前退出 code=${code} ${socketStderr}`))
      })
    })
    const socketStarted = JSON.parse(socketLine) as { transport?: string; socket?: string }
    assert(socketStarted.transport === 'uds' && socketStarted.socket === socketPath, 'UDS 启动输出无效')
    const socketRequest = (path: string, body?: unknown, withToken = true): Promise<{ status: number; body: any }> =>
      new Promise((resolveReq, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body)
        const req = httpRequest(
          {
            socketPath,
            path,
            method: body === undefined ? 'GET' : 'POST',
            headers: {
              ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
              ...(withToken ? { authorization: `Bearer ${token}` } : {}),
            },
          },
          (res) => {
            let text = ''
            res.on('data', (chunk) => { text += String(chunk) })
            res.on('end', () => {
              try {
                resolveReq({ status: res.statusCode ?? 0, body: JSON.parse(text) })
              } catch (error) {
                reject(error)
              }
            })
          },
        )
        req.once('error', reject)
        if (payload) req.write(payload)
        req.end()
      })
    const udsHealth = await socketRequest('/health')
    assert(udsHealth.status === 200 && udsHealth.body.ok === true, 'UDS health 异常')
    const udsUnauthorized = await socketRequest('/rpc', { method: 'projects.list' }, false)
    assert(udsUnauthorized.status === 401, 'UDS 未带 token 应返回 401')
    const udsProjects = await socketRequest('/rpc', { method: 'projects.list' })
    assert(udsProjects.status === 200 && udsProjects.body.ok === true, 'UDS projects.list 失败')
    assert(Array.isArray(udsProjects.body.result) && udsProjects.body.result.length >= 1, 'UDS projects.list 结果异常')
    socketChild.kill('SIGTERM')
    await new Promise<void>((resolveExit) => {
      if (socketChild!.exitCode !== null) return resolveExit()
      socketChild!.once('exit', () => resolveExit())
      setTimeout(resolveExit, 2000)
    })
    assert(!existsSync(socketPath), 'UDS 关闭后未清理 socket 文件')

    console.log('headless smoke: ok')
  } finally {
    for (const proc of [child, socketChild]) {
      if (!proc || proc.exitCode !== null) continue
      proc.kill('SIGTERM')
      await new Promise((resolveExit) => {
        proc.once('exit', resolveExit)
        setTimeout(resolveExit, 1000)
      })
    }
    if (existsSync(socketPath)) rmSync(socketPath, { force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(projectRoot, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
