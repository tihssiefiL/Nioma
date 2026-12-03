import {
  createRuntimeResponse,
  isRuntimeRequest,
  type RuntimeRequest,
  type RuntimeResponse,
} from '@nioma/protocol'

interface BootstrapMessage {
  type: 'bootstrap'
  bootId: string
}

let port: Electron.MessagePortMain | null = null

function respond(response: RuntimeResponse): void {
  port?.postMessage(response)
}

function fail(request: RuntimeRequest, code: string, message: string): void {
  respond(createRuntimeResponse(request.id, false, undefined, { code, message }))
}

function handleRequest(request: RuntimeRequest): void {
  switch (request.method) {
    case 'handshake':
      respond(
        createRuntimeResponse(request.id, true, {
          protocolVersion: 1,
          pid: process.pid,
        }),
      )
      break

    case 'getState':
      respond(
        createRuntimeResponse(request.id, true, {
          status: 'idle',
          pid: process.pid,
        }),
      )
      break

    case 'startRun':
      fail(request, 'NOT_IMPLEMENTED', 'startRun is not wired to Pi yet')
      break

    case 'cancelRun':
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      break

    case 'respondTool':
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      break

    case 'shutdown':
      respond(createRuntimeResponse(request.id, true, { ok: true }))
      setTimeout(() => process.exit(0), 10)
      break
  }
}

process.parentPort.on('message', (event: Electron.MessageEvent) => {
  const data = event.data as BootstrapMessage | undefined
  if (data?.type !== 'bootstrap') return

  const nextPort = event.ports[0]
  if (!nextPort) return

  port = nextPort
  nextPort.on('message', (messageEvent: Electron.MessageEvent) => {
    const value: unknown = messageEvent.data
    if (isRuntimeRequest(value)) handleRequest(value)
  })
  nextPort.start()

  nextPort.postMessage({
    kind: 'event',
    type: 'runtime.ready',
    runId: 'runtime',
  })
})
