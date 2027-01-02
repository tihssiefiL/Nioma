import { join } from 'node:path'
import { AgentRuntimeClient } from '../main/runtime/agent-runtime-client'
import { createNodeAgentTransport } from '../main/runtime/node-agent-transport'
import { runHeadlessStdio, startHeadlessServer } from './server'

function createAgentRuntime(): AgentRuntimeClient {
  return new AgentRuntimeClient({
    transport: createNodeAgentTransport(),
    entry: process.env.NIOMA_AGENT_RUNTIME_ENTRY ?? join(__dirname, 'agent-runtime.js'),
    args: [],
  })
}

const useStdio = process.argv.includes('--stdio') || process.env.NIOMA_HEADLESS_TRANSPORT === 'stdio'
const socketArg = process.argv.find((arg) => arg.startsWith('--socket='))?.slice('--socket='.length)
const socketPath = socketArg || process.env.NIOMA_HEADLESS_SOCKET

if (useStdio) {
  void runHeadlessStdio(process.stdin, process.stdout, {
    agentRuntime: createAgentRuntime(),
    emitEvents: process.env.NIOMA_HEADLESS_STDIO_EVENTS === '1',
  }).then(
    () => process.exit(0),
    (error: unknown) => {
      console.error(error)
      process.exit(1)
    },
  )
} else {
  void startHeadlessServer({
    port: process.env.NIOMA_HEADLESS_PORT ? Number(process.env.NIOMA_HEADLESS_PORT) : 0,
    host: process.env.NIOMA_HEADLESS_HOST || '127.0.0.1',
    ...(socketPath ? { socketPath } : {}),
    agentRuntime: createAgentRuntime(),
  }).then((server) => {
    process.stdout.write(
      `${JSON.stringify({
        headless: true,
        transport: server.socketPath ? 'uds' : 'http',
        ...(server.socketPath ? { socket: server.socketPath } : { url: server.url, port: server.port }),
        pid: process.pid,
      })}\n`,
    )
    const shutdown = (): void => {
      void server.close().then(() => process.exit(0))
    }
    process.on('SIGTERM', shutdown)
    process.on('SIGINT', shutdown)
  })
}
