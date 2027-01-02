/**
 * H2-2b Headless Agent 冒烟：启动构建后的 headless.js（Node Agent 传输），
 * 用本地 Mock OpenAI Provider 完成一轮无工具 Chat，并校验 SSE、历史与会话状态。
 */
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const entry = process.env.NIOMA_HEADLESS_ENTRY ? resolve(process.env.NIOMA_HEADLESS_ENTRY) : resolve('apps/desktop/out/main/headless.js')
const home = mkdtempSync(join(tmpdir(), 'nioma-headless-agent-smoke-'))
const projectRoot = mkdtempSync(join(tmpdir(), 'nioma-headless-agent-project-'))

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message)
}

async function main(): Promise<void> {
  mkdirSync(join(projectRoot, 'src'), { recursive: true })
  writeFileSync(join(projectRoot, 'hello.txt'), 'HEADLESS_TOOL_FILE_CONTENT\n')
  execFileSync('git', ['init', '-q'], { cwd: projectRoot })

  const providerRequests: string[] = []
  const provider = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      providerRequests.push(raw)
      const chunk = (delta: Record<string, unknown>, finish: string | null): string =>
        'data: ' +
        JSON.stringify({
          id: 'chatcmpl-headless-agent',
          object: 'chat.completion.chunk',
          model: 'mock-model',
          created: 1,
          choices: [{ index: 0, delta, finish_reason: finish }],
        }) +
        '\n\n'
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      // 工具模式冒烟：用户要求读取 hello.txt 时，第一轮返回 read 工具调用，带工具结果后返回最终文本。
      if (raw.includes('读一下 hello.txt')) {
        const hasToolResult = raw.includes('"role":"tool"') || raw.includes('"role": "tool"')
        if (!hasToolResult) {
          res.end(
            chunk(
              {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_read_hello',
                    type: 'function',
                    function: { name: 'read', arguments: JSON.stringify({ path: 'hello.txt' }) },
                  },
                ],
              },
              'tool_calls',
            ) + 'data: [DONE]\n\n',
          )
          return
        }
        res.end(
          chunk({ role: 'assistant', content: 'TOOL_READ_REPLY 已读取 hello.txt' }, null) +
            chunk({}, 'stop') +
            'data: [DONE]\n\n',
        )
        return
      }
      // 取消冒烟：请求保持挂起，等待 agent.stop 取消。
      if (raw.includes('请挂起等待取消')) {
        res.write(': waiting-for-cancel\n\n')
        const timer = setTimeout(() => {
          try { res.end('data: [DONE]\n\n') } catch { /* ignore */ }
        }, 15_000)
        timer.unref?.()
        req.on('close', () => clearTimeout(timer))
        return
      }

      // 写入审批冒烟：模型先 propose_plan，获批后 write，最后文本总结。
      if (raw.includes('请写入 approved.txt')) {
        let toolMessages = 0
        try {
          const parsed = JSON.parse(raw) as { messages?: Array<{ role?: string }> }
          toolMessages = (parsed.messages ?? []).filter((message) => message.role === 'tool').length
        } catch {
          toolMessages = 0
        }
        const toolCall = (id: string, name: string, args: unknown): string =>
          chunk(
            {
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id,
                  type: 'function',
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            },
            'tool_calls',
          ) + 'data: [DONE]\n\n'
        if (toolMessages === 0) {
          res.end(toolCall('call_plan', 'propose_plan', {
            goal: '写入 approved.txt',
            steps: ['创建 approved.txt 并写入标记内容'],
            scope: ['approved.txt'],
            verification: ['读取文件内容'],
          }))
          return
        }
        if (toolMessages === 1) {
          res.end(toolCall('call_write', 'write', {
            path: 'approved.txt',
            content: 'APPROVED_WRITE_OK\n',
          }))
          return
        }
        res.end(
          chunk({ role: 'assistant', content: 'WRITE_APPROVED_DONE' }, null) +
            chunk({}, 'stop') +
            'data: [DONE]\n\n',
        )
        return
      }
      const reply = 'MOCK_HEADLESS_AGENT_REPLY 来自本地 Mock Provider'
      res.end(chunk({ role: 'assistant', content: reply }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n')
    })
  })
  const providerPort = await new Promise<number>((resolvePort, reject) => {
    provider.once('error', reject)
    provider.listen(0, '127.0.0.1', () => {
      const address = provider.address()
      resolvePort(typeof address === 'object' && address ? address.port : 0)
    })
  })

  const node = process.env.NIOMA_HEADLESS_NODE || process.execPath
  const token = 'headless-agent-smoke-token'
  const child = spawn(node, [entry], {
    env: { ...process.env, NIOMA_HOME: home, PI_CODING_AGENT_DIR: join(home, 'pi'), NIOMA_HEADLESS_PORT: '0', NIOMA_HEADLESS_TOKEN: token, NIOMA_AGENT_IDLE_TIMEOUT_MS: '800' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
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
    const started = JSON.parse(line) as { headless?: boolean; url?: string }
    assert(started.headless === true && started.url, 'headless 启动输出无效')
    const base = started.url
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

    const project = (await rpc('projects.add', { name: 'Agent Smoke', root: projectRoot })) as { id: string }
    const session = (await rpc('sessions.create', {
      projectId: project.id,
      title: 'headless agent 会话',
      mode: 'chat',
    })) as { id: string }
    assert((await rpc('agent.status', {})).enabled === true, 'agent 运行时未启用')

    // 先建立 SSE 连接，再触发一轮无工具 Chat。
    const sseController = new AbortController()
    const sseResponse = await fetch(`${base}/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: sseController.signal,
    })
    assert(sseResponse.status === 200, `SSE 连接失败：${sseResponse.status}`)
    const reader = sseResponse.body!.getReader()
    const decoder = new TextDecoder()
    let sseText = ''
    const agentFinished = (async () => {
      const deadline = Date.now() + 30_000
      while (!sseText.includes('agent.finished')) {
        if (Date.now() > deadline) throw new Error(`等待 agent.finished 超时：${sseText.slice(-500)}\n${stderr}`)
        const chunk = await reader.read()
        if (chunk.done) break
        sseText += decoder.decode(chunk.value, { stream: true })
      }
      return sseText
    })()

    const sent = (await rpc('agent.send', {
      sessionId: session.id,
      input: '你好，Headless Agent',
      channel: {
        provider: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        modelId: 'mock-model',
        apiKey: 'test-key',
      },
    })) as { runId?: string }
    assert(sent.runId, 'agent.send 未返回 runId')
    const eventsText = await agentFinished
    assert(eventsText.includes('agent.finished') && eventsText.includes('MOCK_HEADLESS_AGENT_REPLY'), `SSE 未收到完成事件：${eventsText.slice(-1200)}`)
    sseController.abort()

    const history = (await rpc('sessions.history', { sessionId: session.id, limit: 10 })) as {
      turns: Array<{ text?: string; status?: string }>
    }
    assert(history.turns.length === 1, '会话历史未记录本轮')
    assert(history.turns[0]?.status === 'done', '回合状态不是 done')
    assert(history.turns[0]?.text?.includes('MOCK_HEADLESS_AGENT_REPLY'), '会话历史缺少模型回复')
    assert(providerRequests.some((body) => body.includes('Headless Agent')), 'Mock Provider 未收到请求')
    const afterFirst = (await rpc('agent.status', {})) as { runs: unknown[]; runtimePid?: number }
    assert(afterFirst.runs.length === 0, '完成后仍有活跃 run')
    assert(typeof afterFirst.runtimePid === 'number', '第一轮后运行时进程未运行')
    const firstPid = afterFirst.runtimePid

    // O8/H2-3：无任务空闲后 Node Agent 进程按需退出，再次发送会冷启动新进程并保持多轮上下文。
    const idleDeadline = Date.now() + 8000
    let idleStatus: { runtimePid?: number } = afterFirst
    while (typeof idleStatus.runtimePid === 'number' && Date.now() < idleDeadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 200))
      idleStatus = (await rpc('agent.status', {})) as { runtimePid?: number }
    }
    assert(typeof idleStatus.runtimePid !== 'number', `空闲后运行时未退出：${JSON.stringify(idleStatus)}`)

    const sentSecond = (await rpc('agent.send', {
      sessionId: session.id,
      input: '第二轮继续',
      channel: {
        provider: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        modelId: 'mock-model',
        apiKey: 'test-key',
      },
    })) as { runId?: string }
    assert(sentSecond.runId, '第二轮 agent.send 未返回 runId')
    const secondDeadline = Date.now() + 30_000
    let secondHistory: { turns: Array<{ text?: string; status?: string }> } = { turns: [] }
    while (Date.now() < secondDeadline) {
      secondHistory = (await rpc('sessions.history', { sessionId: session.id, limit: 10 })) as typeof secondHistory
      if (secondHistory.turns.length >= 2 && secondHistory.turns[1]?.status === 'done') break
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    assert(secondHistory.turns.length === 2, '第二轮未写入会话历史')
    assert(secondHistory.turns[1]?.status === 'done', '第二轮状态不是 done')
    assert(secondHistory.turns[1]?.text?.includes('MOCK_HEADLESS_AGENT_REPLY'), '第二轮缺少模型回复')
    const afterSecond = (await rpc('agent.status', {})) as { runs: unknown[]; runtimePid?: number }
    assert(afterSecond.runs.length === 0, '第二轮后仍有活跃 run')
    assert(typeof afterSecond.runtimePid === 'number' && afterSecond.runtimePid !== firstPid, '冷启动后运行时 PID 未变化')
    assert(providerRequests.length >= 2, 'Mock Provider 未收到第二轮请求')
    assert(providerRequests.some((body) => body.includes('MOCK_HEADLESS_AGENT_REPLY')), '第二轮请求未携带上一轮上下文')

    // 工具模式：显式 tools:'auto' 为项目 Agent 会话传入工作区 grants，模型调用 read 工具读取项目文件。
    const toolSession = (await rpc('sessions.create', {
      projectId: project.id,
      title: 'headless tool 会话',
      mode: 'agent',
    })) as { id: string }
    const toolRun = (await rpc('agent.send', {
      sessionId: toolSession.id,
      input: '读一下 hello.txt',
      tools: 'auto',
      channel: {
        provider: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        modelId: 'mock-model',
        apiKey: 'test-key',
      },
    })) as { runId?: string }
    assert(toolRun.runId, '工具模式 agent.send 未返回 runId')
    const toolDeadline = Date.now() + 30_000
    let toolHistory: { turns: Array<{ text?: string; status?: string; steps?: Array<{ name?: string; status?: string }> }> } = { turns: [] }
    while (Date.now() < toolDeadline) {
      toolHistory = (await rpc('sessions.history', { sessionId: toolSession.id, limit: 10 })) as typeof toolHistory
      if (toolHistory.turns.length >= 1 && toolHistory.turns[0]?.status === 'done') break
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    assert(toolHistory.turns.length === 1 && toolHistory.turns[0]?.status === 'done', `工具模式回合未完成：${JSON.stringify(toolHistory)}`)
    assert(toolHistory.turns[0]?.text?.includes('TOOL_READ_REPLY'), '工具模式缺少最终回复')
    assert(
      providerRequests.some((body) => body.includes('HEADLESS_TOOL_FILE_CONTENT')),
      '工具 read 未读取到项目文件内容（grants/cwd 未生效）',
    )
    assert(
      toolHistory.turns[0]?.steps?.some((step) => step.name === 'read' && step.status === 'ok') ?? false,
      '工具执行步骤未记录 read/ok',
    )

    // 写入 + 方案审批冒烟：SSE 收到 plan 交互请求后通过 agent.activate / agent.respond 批准。
    const approvalController = new AbortController()
    const approvalSse = await fetch(`${base}/events`, {
      headers: { authorization: `Bearer ${token}` },
      signal: approvalController.signal,
    })
    assert(approvalSse.status === 200, '审批 SSE 连接失败')
    const approvalReader = approvalSse.body!.getReader()
    const approvalDecoder = new TextDecoder()
    const handledInteractions = new Set<string>()
    let approvalBuffer = ''
    let approvalWatcherDone = false
    const approvalWatcher = (async () => {
      try {
        while (!approvalWatcherDone) {
          const read = await approvalReader.read()
          if (read.done) break
          approvalBuffer += approvalDecoder.decode(read.value, { stream: true })
          let cut = approvalBuffer.indexOf('\n\n')
          while (cut >= 0) {
            const block = approvalBuffer.slice(0, cut)
            approvalBuffer = approvalBuffer.slice(cut + 2)
            for (const line of block.split('\n')) {
              if (!line.startsWith('data: ')) continue
              const parsed = JSON.parse(line.slice(6)) as {
                method?: string
                params?: { type?: string; interaction?: { interactionId?: string; kind?: string } }
              }
              if (
                parsed.method === 'agent.event' &&
                parsed.params?.type === 'interaction.requested' &&
                parsed.params.interaction?.kind === 'plan' &&
                parsed.params.interaction.interactionId
              ) {
                const interactionId = parsed.params.interaction.interactionId
                if (!handledInteractions.has(interactionId)) {
                  handledInteractions.add(interactionId)
                  await rpc('agent.activate', { interactionId })
                  await rpc('agent.respond', { interactionId, payload: { decision: 'approve' } })
                  approvalWatcherDone = true
                }
              }
            }
            cut = approvalBuffer.indexOf('\n\n')
          }
        }
      } catch {
        // abort 关闭连接时忽略。
      }
    })()

    const writeSession = (await rpc('sessions.create', {
      projectId: project.id,
      title: 'headless 写入审批会话',
      mode: 'agent',
    })) as { id: string }
    const writeRun = (await rpc('agent.send', {
      sessionId: writeSession.id,
      input: '请写入 approved.txt',
      tools: 'auto',
      channel: {
        provider: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        modelId: 'mock-model',
        apiKey: 'test-key',
      },
    })) as { runId?: string }
    assert(writeRun.runId, '写入审批 agent.send 未返回 runId')
    const writeDeadline = Date.now() + 30_000
    let writeHistory: { turns: Array<{ text?: string; status?: string }> } = { turns: [] }
    while (Date.now() < writeDeadline) {
      writeHistory = (await rpc('sessions.history', { sessionId: writeSession.id, limit: 10 })) as typeof writeHistory
      if (writeHistory.turns.length >= 1 && writeHistory.turns[0]?.status === 'done') break
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    approvalWatcherDone = true
    approvalController.abort()
    await approvalWatcher
    assert(handledInteractions.size >= 1, '未收到 planApproval 交互请求')
    assert(writeHistory.turns[0]?.status === 'done', `写入审批回合未完成：${JSON.stringify(writeHistory)}`)
    assert(writeHistory.turns[0]?.text?.includes('WRITE_APPROVED_DONE'), '写入审批回合缺少最终回复')
    assert(existsSync(join(projectRoot, 'approved.txt')), '批准后未写出 approved.txt')
    assert(readFileSync(join(projectRoot, 'approved.txt'), 'utf8') === 'APPROVED_WRITE_OK\n', 'approved.txt 内容不一致')

    // 取消冒烟：挂起请求 → agent.stop → 回合以 stopped 收尾且不再有活跃 run。
    const cancelRun = (await rpc('agent.send', {
      sessionId: session.id,
      input: '请挂起等待取消',
      channel: {
        provider: 'openai-compatible',
        baseUrl: `http://127.0.0.1:${providerPort}/v1`,
        modelId: 'mock-model',
        apiKey: 'test-key',
      },
    })) as { runId?: string }
    assert(cancelRun.runId, '取消冒烟 agent.send 未返回 runId')
    await new Promise((resolveWait) => setTimeout(resolveWait, 300))
    const stopped = (await rpc('agent.stop', { sessionId: session.id })) as { stopped?: boolean }
    assert(stopped.stopped === true, 'agent.stop 未停止运行')
    const cancelDeadline = Date.now() + 10_000
    let cancelHistory: { turns: Array<{ id?: string; status?: string }> } = { turns: [] }
    while (Date.now() < cancelDeadline) {
      cancelHistory = (await rpc('sessions.history', { sessionId: session.id, limit: 10 })) as typeof cancelHistory
      const target = cancelHistory.turns.find((turn) => turn.id === cancelRun.runId)
      if (target && target.status === 'stopped') break
      await new Promise((resolveWait) => setTimeout(resolveWait, 100))
    }
    const cancelledTurn = cancelHistory.turns.find((turn) => turn.id === cancelRun.runId)
    assert(cancelledTurn?.status === 'stopped', `取消回合状态异常：${JSON.stringify(cancelHistory)}`)
    assert(((await rpc('agent.status', {})) as { runs: unknown[] }).runs.length === 0, '取消后仍有活跃 run')
    console.log('headless agent smoke: ok')
  } finally {
    if (child.exitCode === null) {
      child.kill('SIGTERM')
      await new Promise<void>((resolveExit) => {
        child.once('exit', () => resolveExit())
        setTimeout(resolveExit, 2000)
      })
    }
    provider.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(projectRoot, { recursive: true, force: true })
  }
}

void main().catch((error) => {
  console.error(error)
  process.exit(1)
})
