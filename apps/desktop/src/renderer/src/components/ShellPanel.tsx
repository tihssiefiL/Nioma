import { useEffect, useRef, useState } from 'react'
import { useAtomValue } from 'jotai'
import { SHELL_TRANSCRIPT_LIMIT } from '@nioma/protocol'
import { activeSessionIdAtom } from '../atoms/session-atoms'

/** 本地也按同一上限截断，防止一个长跑会话把渲染层内存拖穿。 */
function clampTranscript(text: string): string {
  return text.length <= SHELL_TRANSCRIPT_LIMIT
    ? text
    : text.slice(text.length - SHELL_TRANSCRIPT_LIMIT)
}

/**
 * Shell 面板：把当前会话那条持久 shell 的输出摊开给人看。
 *
 * 这是只读视图。shell 跑在 Agent 的 utilityProcess 里，命令只能由模型通过
 * `shell_run` 发起；面板不回写输入，也不改变命令语义，所以它不是终端，只是
 * 终端旁边的观察窗。输出按行实时推送，打开面板时再补一次已累计的历史。
 */
export function ShellPanel(): React.JSX.Element {
  const sessionId = useAtomValue(activeSessionIdAtom)
  const [output, setOutput] = useState('')
  const [truncated, setTruncated] = useState(false)
  const [copied, setCopied] = useState(false)
  const preRef = useRef<HTMLPreElement | null>(null)
  /** 订阅先于取历史：两者之间的片段先攒在这里，取回历史后接在末尾。 */
  const bufferedRef = useRef<string[]>([])
  const readyRef = useRef(false)
  const stickToBottomRef = useRef(true)

  useEffect(() => {
    bufferedRef.current = []
    readyRef.current = false
    stickToBottomRef.current = true
    setOutput('')
    setTruncated(false)
    if (!sessionId) return

    let cancelled = false
    const off = window.nioma.shell.onOutput((push) => {
      if (push.sessionId !== sessionId) return
      if (!readyRef.current) {
        bufferedRef.current.push(push.chunk)
        return
      }
      setOutput((prev) => clampTranscript(prev + push.chunk))
    })

    void window.nioma.shell
      .transcript(sessionId)
      .then((snapshot) => {
        if (cancelled) return
        const buffered = bufferedRef.current.join('')
        bufferedRef.current = []
        readyRef.current = true
        setTruncated(snapshot.truncated)
        setOutput(clampTranscript(snapshot.output + buffered))
      })
      .catch(() => {
        readyRef.current = true
      })

    return () => {
      cancelled = true
      off()
    }
  }, [sessionId])

  // 只在新内容到达时跟随到底部；用户往上翻了就别抢他的滚动位置。
  useEffect(() => {
    const pre = preRef.current
    if (!pre || !stickToBottomRef.current) return
    pre.scrollTop = pre.scrollHeight
  }, [output])

  function onScroll(): void {
    const pre = preRef.current
    if (!pre) return
    stickToBottomRef.current = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 40
  }

  async function copy(): Promise<void> {
    if (!output) return
    await window.nioma.clipboard.write(output)
    setCopied(true)
    setTimeout(() => setCopied(false), 1200)
  }

  if (!sessionId) {
    return (
      <div className="shell-view">
        <p className="muted shell-empty">先在左侧选一个会话。</p>
      </div>
    )
  }

  return (
    <div className="shell-view">
      <div className="shell-toolbar">
        <span className="muted shell-meta">
          {output ? `${output.length.toLocaleString()} 字符` : '还没有输出'}
        </span>
        <button type="button" className="shell-copy" onClick={copy} disabled={!output}>
          {copied ? '已复制' : '复制'}
        </button>
      </div>
      {truncated ? (
        <p className="muted shell-note">更早的输出已超出保留上限，这里只显示最近的这一段。</p>
      ) : null}
      {output ? (
        <pre className="shell-output" ref={preRef} onScroll={onScroll}>
          {output}
        </pre>
      ) : (
        <p className="muted shell-empty">
          这个会话还没有跑过命令。Agent 用 <code>bash</code>、<code>shell_run</code> 或后台作业执行时，
          命令与输出会实时出现在这里。
        </p>
      )}
      <p className="muted shell-note">
        只读视图：命令由 Agent 发起，面板不接受输入。它不是 TTY，全屏交互程序不可用。
      </p>
    </div>
  )
}
