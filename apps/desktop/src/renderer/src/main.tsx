import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { flushDrafts } from './lib/composer-drafts'
import { initTerminalManager } from './lib/terminal-manager'
import './index.css'
import './ui/ui.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element')

// 草稿是防抖写的：关窗前把还没落盘的那一笔刷出去，否则刚打完就关会丢掉。
window.addEventListener('pagehide', () => flushDrafts())

// 每个窗口创建一次终端管理器并安装一次事件订阅（覆盖设置、Chat 与引导分支）。
initTerminalManager()

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
