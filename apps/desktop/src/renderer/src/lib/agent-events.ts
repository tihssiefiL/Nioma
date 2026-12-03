import type { RuntimeEvent } from '@nioma/protocol'

type Listener = (event: RuntimeEvent) => void

const listeners = new Set<Listener>()
let timer: ReturnType<typeof setInterval> | null = null

export function subscribeAgentEvents(listener: Listener): () => void {
  listeners.add(listener)

  if (!timer) {
    timer = setInterval(() => {
      void window.nioma.agent
        .poll()
        .then((events) => {
          for (const event of events) {
            for (const item of [...listeners]) item(event)
          }
        })
        .catch(() => {})
    }, 150)
  }

  return () => {
    listeners.delete(listener)
    if (listeners.size === 0 && timer) {
      clearInterval(timer)
      timer = null
    }
  }
}
