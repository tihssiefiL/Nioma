// Round 24.2.3：用于真实子进程并发锁测试的 Node 解析钩子。
// 仅让 `node --import <本文件> <ts 文件>` 能解析 TS 源码里的无扩展名相对导入；
// 不参与任何生产/评测执行路径。
import { registerHooks } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, resolve } from 'node:path'

if (typeof registerHooks === 'function') {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('.') && !/\.[A-Za-z0-9]+$/.test(specifier)) {
        const parent = context.parentURL ? fileURLToPath(context.parentURL) : process.cwd()
        const candidate = resolve(dirname(parent), `${specifier}.ts`)
        if (existsSync(candidate)) {
          return { url: pathToFileURL(candidate).href, shortCircuit: true }
        }
      }
      return nextResolve(specifier, context)
    },
  })
}
