import { useEffect, useState } from 'react'
import type { TerminalConfirmOperation, TerminalConfirmRequest } from '@nioma/protocol'
import { Button, Modal, notify } from '../ui'

const OPERATION_TITLE: Record<TerminalConfirmOperation, string> = {
  'close-window': '关闭窗口前结束终端？',
  quit: '退出前结束终端？',
  reload: '重新加载前结束终端？',
  'remove-project': '移除项目前结束终端？',
}

const OPERATION_OK: Record<TerminalConfirmOperation, string> = {
  'close-window': '结束并关闭窗口',
  quit: '结束并退出',
  reload: '结束并重新加载',
  'remove-project': '结束并移除项目',
}

/**
 * 定向确认请求宿主：渲染在 App 根节点与设置分支，页面失效或超时由主进程
 * 按取消处理（不按同意处理）。渲染层只返回决定，目标集合由主进程持有。
 */
export function TerminalConfirmHost(): React.JSX.Element | null {
  const [request, setRequest] = useState<TerminalConfirmRequest | null>(null)

  useEffect(() => {
    const offRequest = window.nioma.terminal.onConfirmRequest((incoming) => {
      setRequest(incoming)
    })
    const offResult = window.nioma.terminal.onCoordinatorResult((result) => {
      if (result.failed > 0) {
        notify.warn({
          title: '部分终端未能确认结束',
          description: `已结束 ${result.released} 个，仍有 ${result.failed} 个未能确认。请在状态栏或终端标签中重试。`,
        })
      }
    })
    return () => {
      offRequest()
      offResult()
    }
  }, [])

  if (!request) return null

  function reply(confirmed: boolean): void {
    const current = request
    setRequest(null)
    if (!current) return
    void window.nioma.terminal
      .replyConfirm({ requestId: current.requestId, confirmed })
      .catch(() => undefined)
  }

  return (
    <Modal
      open
      onClose={() => reply(false)}
      title={OPERATION_TITLE[request.operation]}
      tone="danger"
      size="sm"
      footer={
        <div className="ui-modal-actions">
          <Button variant="ghost" onClick={() => reply(false)}>
            取消
          </Button>
          <Button variant="danger" onClick={() => reply(true)}>
            {OPERATION_OK[request.operation]}
          </Button>
        </div>
      }
    >
      <p>以下项目仍有运行中的终端任务，继续将结束它们：</p>
      <ul className="terminal-confirm-list">
        {request.projects.map((item) => (
          <li key={item.projectId}>
            <strong>{item.projectName}</strong>
            <span>{item.count} 个终端</span>
          </li>
        ))}
      </ul>
      {request.operation === 'remove-project' ? (
        <p className="terminal-confirm-note">
          项目只是从列表移除；磁盘上的目录和文件不会被删除，之后可以重新添加。其会话也会从列表消失——只想收起侧栏请用归档。
        </p>
      ) : null}
    </Modal>
  )
}
