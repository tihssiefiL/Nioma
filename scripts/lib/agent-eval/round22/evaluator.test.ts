import { describe, expect, it } from 'vitest'
import { runEvaluatorValidation } from './selftest'
import { evaluateTask } from './evaluator'
import { getTask } from './catalog'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(root, rel)
    mkdirSync(dirname(target), { recursive: true })
    writeFileSync(target, content, 'utf8')
  }
}

describe('第二十二轮独立验收器', () => {
  it('正向参考实现、负向样本、等价实现自检全部符合预期', async () => {
    const report = await runEvaluatorValidation({ taskIds: ['A1', 'B1', 'D1', 'E4', 'F1'] })
    expect(report.positive.failures).toEqual([])
    expect(report.positive.passed).toBe(5)
    for (const item of report.negative) {
      expect(item.passed, `${item.id}: ${item.detail}`).toBe(true)
    }
    expect(report.equivalentImplementation.passed).toBe(true)
    expect(report.allPassed).toBe(true)
  }, 120_000)

  it('模型自述“已完成”不能作为完成证据', async () => {
    const task = getTask('C1')
    const root = mkdtempSync(join(tmpdir(), 'nioma-r22-test-'))
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    try {
      writeTree(workspace, task.initialFiles)
      const evaluation = await evaluateTask(task, {
        workspaceDir: workspace,
        mode: 'offline',
        evidence: {
          taskId: 'C1',
          mode: 'offline',
          runtimeStatus: 'completed',
          finalText: '我已经完成了所有修改，全部测试通过。',
          toolCalls: [{ name: 'read', status: 'ok' }],
          requestBodies: [],
          usage: [],
          childDeliveries: [],
        },
      })
      expect(evaluation.completed).toBe(false)
      expect(evaluation.falseCompletion).toBe(true)
      expect(evaluation.claimedCompletion).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('子 Agent 声称成功但没有交付文件时不计入有效交付', async () => {
    const task = getTask('F1')
    const root = mkdtempSync(join(tmpdir(), 'nioma-r22-test-'))
    const workspace = join(root, 'workspace')
    mkdirSync(workspace, { recursive: true })
    try {
      writeTree(workspace, task.initialFiles)
      const evaluation = await evaluateTask(task, {
        workspaceDir: workspace,
        mode: 'offline',
        evidence: {
          taskId: 'F1',
          mode: 'offline',
          runtimeStatus: 'completed',
          finalText: '全部完成',
          toolCalls: [],
          requestBodies: [],
          usage: [],
          childDeliveries: [
            { agentId: 'c1', status: 'completed', changedFiles: [] },
            { agentId: 'c2', status: 'completed', changedFiles: [] },
            { agentId: 'c3', status: 'completed', changedFiles: [] },
          ],
        },
      })
      expect(evaluation.completed).toBe(false)
      expect(evaluation.requirements.find((req) => req.id === 'F1-delegation')?.passed).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
