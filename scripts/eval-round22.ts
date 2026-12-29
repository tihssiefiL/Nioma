/**
 * 第二十二轮 Agent 综合能力评测 CLI 入口（Round 22.2 第三阶段）。
 *
 * 入口只做两件事：先校验/切换到兼容运行时（Bun >= 1.4.5，避免 Bun 1.2.9 的
 * Electron inspector WebSocket 握手失败），再动态加载真实 CLI 实现。
 * 具体模式见 `scripts/lib/agent-eval/round22/eval-cli.ts`。
 */
const { ensureCompatibleRuntime } = await import('./lib/agent-eval/round22/runtime-env.ts')

try {
  ensureCompatibleRuntime(process.argv)
} catch (error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`[round22] 运行时校验失败：${message}`)
  const diagnostics = (error as { diagnostics?: unknown } | null)?.diagnostics
  if (diagnostics) {
    console.error(JSON.stringify(diagnostics, null, 2))
  }
  process.exit(2)
}

const { runEvalCli } = await import('./lib/agent-eval/round22/eval-cli.ts')
await runEvalCli(process.argv.slice(2))
