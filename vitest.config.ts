import { resolve } from 'node:path'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    alias: {
      '@nioma/protocol': resolve('packages/protocol/src/index.ts'),
    },
  },
  test: {
    include: ['packages/**/*.test.{ts,tsx}', 'apps/**/*.test.{ts,tsx}', 'scripts/**/*.test.ts'],
    // 加密/恢复/并发快照/Electron 夹具测试在并行负载下可能超过默认 5s；
    // 放宽超时不降低断言标准，仍可捕获真实挂起。
    // 限制并发的磁盘密集型测试，避免迁移与多进程压力测试互相挤占 I/O。
    maxWorkers: 4,
    // Windows 共享 runner 磁盘与进程启动较慢，重存储用例在并行负载下可能超过 20s。
    testTimeout: process.platform === 'win32' ? 40_000 : 20_000,
    hookTimeout: process.platform === 'win32' ? 40_000 : 20_000,
  },
})
