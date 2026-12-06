import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

interface PortalProps {
  children: React.ReactNode
  /** Optional CSS selector for a custom host element. */
  container?: HTMLElement | null
}

/**
 * Renders into `<body>` so popovers and dialogs escape any `overflow: hidden`
 * ancestor (the chat shell and side panel both clip). The host element is
 * created lazily on mount to stay SSR/test friendly.
 */
export function Portal({ children, container }: PortalProps): React.JSX.Element | null {
  const [host, setHost] = useState<HTMLElement | null>(container ?? null)

  useEffect(() => {
    if (container) {
      setHost(container)
      return
    }
    const element = document.createElement('div')
    element.className = 'ui-portal'
    document.body.appendChild(element)
    setHost(element)
    return () => {
      element.remove()
    }
  }, [container])

  if (!host) return null
  return createPortal(children, host)
}
