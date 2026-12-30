import { useState } from 'react'
import {
  ERROR_CODES,
  WORKER_ACCESS_LOG_LIMIT,
  type WorkerAccessEntry,
  type WorkerConfigSnapshot,
} from '@nioma/protocol'
import { Button, Drawer } from '../ui'

const ERRORS = {
  missing_token: '缺少 Bearer Token，请检查 Authorization 和环境变量',
  invalid_token: 'Token 无效或已撤销，请核对客户端配置',
  invalid_request: '无法解析 JSON-RPC 请求',
  unknown_method: '不支持此 MCP 方法',
  read_failed: '请求读取失败或超过大小限制',
  unknown_tool: '未注册的工具',
  tool_failed: '工具执行失败，请查看客户端返回的错误',
  WORKER_INVALID_INPUT: ERROR_CODES.WORKER_INVALID_INPUT,
  WORKER_TASK_NOT_FOUND: ERROR_CODES.WORKER_TASK_NOT_FOUND,
  WORKER_PROJECT_NOT_ALLOWED: ERROR_CODES.WORKER_PROJECT_NOT_ALLOWED,
  WORKER_DISABLED: ERROR_CODES.WORKER_DISABLED,
  WORKER_BUSY: ERROR_CODES.WORKER_BUSY,
  WORKER_PERMISSION_DENIED: ERROR_CODES.WORKER_PERMISSION_DENIED,
  WORKER_FORBIDDEN: ERROR_CODES.WORKER_FORBIDDEN,
  WORKER_INTERACTION_INVALID: ERROR_CODES.WORKER_INTERACTION_INVALID,
  WORKER_CONFLICT: ERROR_CODES.WORKER_CONFLICT,
  WORKER_TOOL_DISABLED: ERROR_CODES.WORKER_TOOL_DISABLED,
}

function describeAccess(entry: WorkerAccessEntry): string {
  switch (entry.kind) {
    case 'auth': return '认证失败'
    case 'request': return '请求失败'
    case 'initialize': return '握手成功'
    case 'tools/list': return `已返回 ${entry.count} 个工具`
    case 'tools/call': return `${entry.tool ?? '工具'} 调用${entry.error ? '失败' : '成功'}`
  }
}

const time = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

export function WorkerAccessPanel({ snapshot }: { snapshot: WorkerConfigSnapshot }): React.JSX.Element {
  const [open, setOpen] = useState(false)
  const { running, accessLog, clients } = snapshot
  const latest = accessLog[0]
  function source(entry: WorkerAccessEntry): string {
    if (entry.kind === 'auth') return '未认证客户端'
    return clients.find((client) => client.id === entry.clientId)?.name ?? '已撤销客户端'
  }

  return (
    <div className="worker-kv-row">
      <span className="worker-kv-label">最近接入</span>
      <div className="worker-kv-value">
        {!running ? <span className="muted">服务未运行</span> : latest ? (
          <>
            <span className={`worker-status ${latest.kind === 'auth' ? 'is-error' : 'is-on'}`}>
              {latest.kind === 'auth' ? '认证失败' : '认证成功'}
            </span>
            <span className="muted">
              {latest.kind !== 'auth' ? `${source(latest)} · ${describeAccess(latest)} · ` : ''}
              {time.format(latest.at)}
            </span>
          </>
        ) : <span className="muted">等待客户端接入</span>}
        <Button variant="ghost" aria-haspopup="dialog" onClick={() => setOpen(true)}>接入日志</Button>
        {running && latest && 'error' in latest && latest.error ? (
          <span className="worker-access-error">{ERRORS[latest.error]}</span>
        ) : null}
      </div>
      <Drawer
        open={open}
        title="接入日志"
        size={460}
        onClose={() => setOpen(false)}
        description={`仅在内存中保留本次服务启动以来最近 ${WORKER_ACCESS_LOG_LIMIT} 条记录。不会记录 Token、请求参数或返回内容。`}
      >
        {accessLog.length === 0 ? (
          <p className="muted">
            {running
              ? '还没有收到 MCP 请求。若 Codex 显示没有工具，请检查服务地址和认证设置。环境变量未设置时，请求可能还没发出。'
              : '启用外部接管后，在客户端重新连接。'}
          </p>
        ) : (
          <ol className="worker-access-log" aria-label="MCP 接入事件">
            {accessLog.map((entry) => {
              const error = 'error' in entry ? entry.error : undefined
              return (
                <li key={entry.id}>
                  <div className="worker-access-line">
                    <span className={`worker-status ${error ? 'is-error' : 'is-on'}`}>{describeAccess(entry)}</span>
                    <time>{time.format(entry.at)}</time>
                  </div>
                  <div className="muted">{source(entry)} · <code>{entry.kind}</code></div>
                  {error ? <div className="worker-access-error">{ERRORS[error]}</div> : null}
                </li>
              )
            })}
          </ol>
        )}
      </Drawer>
    </div>
  )
}
