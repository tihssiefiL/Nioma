import { useEffect, useState } from 'react'

/**
 * 会话生成目录的绝对根路径。
 *
 * 配置目录可被 NIOMA_HOME / 开发模式覆盖，渲染层不能自己拼路径，
 * 一律经 IPC 取主进程 realpath 后的根。没有会话或读取失败时为 null，
 * 改动文件点击随之回退到内联 diff。
 */
export function useGeneratedRoot(sessionId: string | null): string | null {
  const [root, setRoot] = useState<string | null>(null)

  useEffect(() => {
    setRoot(null)
    if (!sessionId) return
    let cancelled = false
    window.nioma.attachments
      .generatedRoot(sessionId)
      .then((value) => {
        if (!cancelled) setRoot(value)
      })
      .catch(() => {
        if (!cancelled) setRoot(null)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId])

  return root
}