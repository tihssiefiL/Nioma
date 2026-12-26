import { useEffect, useMemo, useState } from 'react'
import type { PromptInspection } from '@nioma/protocol'
import { Button, Drawer, Select, notify } from '../ui'

type Block = { label: string; text: string }

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pretty(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value, null, 2)
}

function content(value: unknown): string {
  if (!Array.isArray(value)) return pretty(value)
  return value.map(part => record(part) && typeof part.text === 'string' ? part.text : pretty(part)).join('\n\n')
}

const labels: Record<string, string> = {
  system: '系统', developer: '开发者', user: '用户', assistant: '助手', tool: '工具返回', model: '模型',
}

export function promptBlocks(body: unknown): Block[] {
  if (!record(body)) return []
  const blocks: Block[] = []
  const system = body.system ?? body.instructions ?? body.systemInstruction
  if (system) blocks.push({ label: '系统', text: content(record(system) ? system.parts ?? system : system) })
  const messages = body.messages ?? body.input ?? body.contents
  if (typeof messages === 'string') blocks.push({ label: '用户', text: messages })
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (!record(message)) {
        blocks.push({ label: '输入', text: pretty(message) })
        continue
      }
      const role = String(message.role ?? message.type ?? '输入')
      const text = content(message.content ?? message.parts ?? message)
      const calls = message.tool_calls && message.content != null ? '\n' + pretty(message.tool_calls) : ''
      blocks.push({ label: Object.hasOwn(labels, role) ? labels[role]! : role, text: text + calls })
    }
  }
  return blocks
}

export function PromptInspector({ sessionId, runId, close }: {
  sessionId: string
  runId: string
  close: () => void
}) {
  const [snapshot, setSnapshot] = useState<PromptInspection>()
  const [query, setQuery] = useState<{ index?: number }>({})
  const [view, setView] = useState('messages')
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(true)
  useEffect(() => {
    let stale = false
    setBusy(true)
    setFailed(false)
    window.nioma.agent.inspectPrompt!(sessionId, runId, query.index).then(
      result => { if (!stale) setSnapshot(result) },
      () => { if (!stale) setFailed(true) },
    ).finally(() => { if (!stale) setBusy(false) })
    return () => { stale = true }
  }, [sessionId, runId, query])

  const body = useMemo(() => snapshot?.json ? JSON.parse(snapshot.json) as unknown : null, [snapshot])
  const blocks = useMemo(() => promptBlocks(body), [body])
  const tools = useMemo(() => record(body) && Array.isArray(body.tools) ? body.tools : [], [body])
  const json = view === 'json' || (!blocks.length && view === 'messages')
  const shown = useMemo(() => json ? pretty(body) : view === 'tools' ? pretty(tools) :
    blocks.map(block => '【' + block.label + '】\n' + block.text).join('\n\n'), [json, body, view, tools, blocks])

  async function copy() {
    try {
      await window.nioma.clipboard.write(shown)
      notify.success({ title: '已复制当前视图' })
    } catch {
      notify.error({ title: '复制失败' })
    }
  }

  return (
    <Drawer open title="模型请求 · 开发模式" size="min(760px, 92vw)" onClose={close}
      description="发送前的请求体，可能包含项目文件和对话内容。仅在本次运行时内存中保留，未采集请求头。">
      <div className="prompt-inspector-bar">
        <Select aria-label="模型请求序号" disabled={busy || !snapshot?.requests.length}
          placeholder="选择请求" value={snapshot?.selected?.toString()}
          options={(snapshot?.requests ?? []).map(r => ({
            value: String(r.index),
            label: `第 ${r.index} 次 · ${new Date(r.at).toLocaleTimeString('zh-CN')} · ${(r.bytes / 1024).toFixed(1)} KB`,
          }))}
          onChange={index => setQuery({ index: Number(index) })} />
        <Button disabled={busy} onClick={() => setQuery({ index: snapshot?.selected })}>刷新</Button>
        <Button disabled={busy || failed || !snapshot?.json} onClick={() => void copy()}>复制当前视图</Button>
      </div>
      {busy ? <p role="status">正在读取请求…</p> : failed ? <p role="alert">读取失败，请刷新重试。</p> :
        !snapshot?.requests.length ? <p>本轮暂无请求。发送后可刷新查看，重启前或已淘汰的记录无法恢复。</p> :
        !snapshot.json ? <p>此请求超过内存上限，未保存正文。</p> : <>
          <div className="prompt-inspector-bar">
            {([['messages', `消息 · ${blocks.length}`], ['tools', `工具 · ${tools.length}`], ['json', '请求 JSON']] as const).map(([id, label]) =>
              <Button key={id} variant={view === id ? 'primary' : 'ghost'} aria-pressed={view === id}
                onClick={() => setView(id)}>{label}</Button>)}
          </div>
          <p className="muted">已过滤常见凭据字段和大段媒体数据，复制前请检查正文中的敏感内容。</p>
          {view === 'messages' && blocks.length ? blocks.map((block, index) => (
            <section key={index} className="prompt-inspector-block">
              <strong>{index + 1} · {block.label}</strong>
              <pre>{block.text}</pre>
            </section>
          )) : <section className="prompt-inspector-block"><pre>{shown}</pre></section>}
        </>}
    </Drawer>
  )
}
