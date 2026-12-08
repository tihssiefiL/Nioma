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
    server: { port: 5273 },
  },
})
