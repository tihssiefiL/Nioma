import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

const protocol = resolve('../../packages/protocol/src')

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ['@nioma/protocol'] })],
    resolve: {
      alias: { '@nioma/protocol': protocol },
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/main/index.ts'),
          'agent-runtime': resolve('src/runtime/agent.ts'),
          'terminal-runtime': resolve('src/runtime/terminal.ts'),
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin({ exclude: ['@nioma/protocol'] })],
    resolve: {
      alias: { '@nioma/protocol': protocol },
    },
  },
  renderer: {
    plugins: [react()],
    resolve: {
      alias: { '@nioma/protocol': protocol },
    },
    // 避开 Vite 默认的 5173：它是最容易被其他前端项目占用的端口。开发期
    // 端口被占时 Vite 会自行顺延，并把实际端口回写给配置，所以没有 strictPort
    // 也不会把窗口指向错误的地址；固定一个不常用的号只是让两边的日志更好认。
    //
    // 显式绑 IPv4：Windows 上 localhost 常先解析到 ::1，而 Electron 加载走
    // 127.0.0.1，只监听 IPv6 回环会让渲染进程 ERR_CONNECTION_REFUSED 白屏。
    server: {
      host: '127.0.0.1',
      port: 5273,
    },
  },
})
