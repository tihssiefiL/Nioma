/**
 * 基准脚本输出目录参数解析（第七轮修复）。
 *
 * 规则：
 * - 支持 `--out=<dir>` 与 `--out <dir>`；
 * - 显式传入的目录覆盖默认目录；多次出现时取最后一次（兼容脚本/包装器先注入默认值）；
 * - 路径中的空格、中文原样保留；
 * - 未传时使用调用方给的本轮默认目录。
 */
import { resolve } from 'node:path'

export interface ParsedOutDir {
  /** 是否显式指定。 */
  explicit: boolean
  /** 解析后的绝对路径。 */
  outDir: string
  /** 原始用户输入值（未 resolve），未指定时为 null。 */
  raw: string | null
}

export function parseOutDir(argv: readonly string[], defaultDir: string): ParsedOutDir {
  let raw: string | null = null
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--out') {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error('--out 缺少目录参数（用法：--out <dir> 或 --out=<dir>）')
      }
      raw = next
      index += 1
      continue
    }
    if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length)
      if (!value) {
        throw new Error('--out= 缺少目录参数（用法：--out <dir> 或 --out=<dir>）')
      }
      raw = value
    }
  }
  return {
    explicit: raw !== null,
    outDir: resolve(raw ?? defaultDir),
    raw,
  }
}
