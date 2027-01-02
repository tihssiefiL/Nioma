import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import type { Plugin } from 'vite'

const protocol = resolve('../../packages/protocol/src')

/**
 * 冷启动退出守卫入口必须在主包之前作为独立脚本执行。
 *
 * 渲染层 HTML 里有两个 module 入口（boot-quit 和 main），单靠 HTML 多 script
 * 标签打包时会被并进同一个大 chunk；显式声明为独立 input 后，Vite 仍默认只给
 * 主包挂一条指向它的 modulepreload（只预取不执行），所以构建时把它换成真正的
 * 入口 script 标签并排到主包前：启动动画期间主包还没解析完，退出键已经能响应。
 */
function earlyBootQuitPlugin(): Plugin {
  return {
    name: 'nioma-early-boot-quit',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const chunk = Object.values(ctx.bundle ?? {}).find(
          (output) => output.type === 'chunk' && output.name === 'boot-quit',
        )
        if (!chunk || chunk.type !== 'chunk') {
          throw new Error('boot-quit 入口未产出独立 chunk')
        }
        const href = `./${chunk.fileName}`
        const preload = `<link rel="modulepreload" crossorigin href="${href}">`
        const nextHtml = html.split(preload).join('')
        const marker = nextHtml.indexOf('<script type="module"')
        if (marker === -1) throw new Error('未找到主入口脚本标签')
        return `${nextHtml.slice(0, marker)}<script type="module" crossorigin src="${href}"></script>\n    ${nextHtml.slice(marker)}`
      },
    },
  }
}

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
          'resource-worker': resolve('src/main/services/resource-worker.ts'),
          'hang-worker': resolve('src/main/services/hang-worker.ts'),
          'backup-task': resolve('src/runtime/backup-task.ts'),
          // P1 搜索索引 worker：独立入口，worker_threads 能直接加载，主线程不碰数据库驱动。
          'search-index-worker': resolve('src/main/services/search-index/worker.ts'),
          // H1 最小 Node Headless 入口：不依赖 Electron，可直接用 Node 运行。
          headless: resolve('src/headless/entry.ts'),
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
    plugins: [react(), earlyBootQuitPlugin()],
    resolve: {
      alias: { '@nioma/protocol': protocol },
    },
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          'boot-quit': resolve('src/renderer/src/boot-quit.ts'),
        },
      },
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
