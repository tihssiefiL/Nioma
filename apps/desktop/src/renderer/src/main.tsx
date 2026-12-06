import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { flushDrafts } from './lib/composer-drafts'
import './index.css'
import './ui/ui.css'

const root = document.getElementById('root')
if (!root) throw new Error('Missing #root element')

// 草稿是防抖写的：关窗前把还没落盘的那一笔刷出去，否则刚打完就关会丢掉。
window.addEventListener('pagehide', () => flushDrafts())

createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
