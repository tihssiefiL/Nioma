/**
 * 第十九轮 P0 复现脚本（修复前后通用）。
 *
 * P0-1：加密项目元数据文件丢失后是否被误判为健康空项目。
 * P0-2：会话存在性标记写入失败后，日志目录丢失是否被误判为空会话。
 *
 * 仅在独立临时目录中运行，不读取/修改真实用户数据。
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveEncryptedStorageExperiment } from '../apps/desktop/src/main/storage/encrypted-experiment'

function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

function p0MetadataMissing(): Record<string, unknown> {
  const home = temp('nioma-p0-meta-')
  const key = randomBytes(32).toString('hex')
  const env = {
    NIOMA_ENCRYPTION_EXPERIMENT: '1',
    NIOMA_HOME: home,
    NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
    NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: key,
  }
  try {
    const first = resolveEncryptedStorageExperiment({ env, configDir: home })
    if (!first.enabled || !first.projectStoreFactory) {
      return { error: 'experiment disabled', reason: first.reason }
    }
    const store = first.projectStoreFactory(home)
    store.createProject({ name: 'P0_SYNTH_PROJECT', root: home })
    const reopened = first.projectStoreFactory(home)
    const before = reopened.listProjects().length
    renameSync(join(home, 'encrypted-experiment', 'meta', 'projects.json.enc'), join(home, 'projects.json.enc.moved'))
    const second = resolveEncryptedStorageExperiment({ env, configDir: home })
    if (!second.projectStoreFactory) {
      return { before, after: null, status: { health: 'resolver-disabled', reason: second.reason } }
    }
    const afterStore = second.projectStoreFactory(home)
    return {
      before,
      after: afterStore.listProjects().length,
      storageMode: second.storageMode,
      blocked: second.blocked ?? false,
      status: afterStore.getRecoveryStatus(),
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

function p0MarkerFailure(): Record<string, unknown> {
  const home = temp('nioma-p0-marker-')
  const key = randomBytes(32).toString('hex')
  const env = {
    NIOMA_ENCRYPTION_EXPERIMENT: '1',
    NIOMA_HOME: home,
    NIOMA_ENCRYPTION_EXPERIMENT_MODE: 'isolated-test',
    NIOMA_ENCRYPTION_EXPERIMENT_TEST_KEY: key,
  }
  try {
    const first = resolveEncryptedStorageExperiment({ env, configDir: home })
    if (!first.enabled || !first.storage) {
      return { error: 'experiment disabled', reason: first.reason }
    }
    // 让 .session-generations 目录无法创建：用普通文件占用该路径。
    writeFileSync(join(first.sessionsDir!, '.session-generations'), 'occupied', 'utf8')
    let appendError: string | null = null
    try {
      first.storage.appendEvent('s1', { type: 'message/user', text: 'P0_SYNTH_MARKER_MESSAGE' })
    } catch (error) {
      appendError = error instanceof Error ? error.message : String(error)
    }
    const diagnostics = first.storage.getDiagnostics()
    first.storage.close()
    // 模拟会话目录整体丢失
    rmSync(join(first.sessionsDir!, 's1'), { recursive: true, force: true })
    const second = resolveEncryptedStorageExperiment({ env, configDir: home })
    if (!second.enabled || !second.storage) {
      return { error: 'experiment disabled on reopen', reason: second.reason }
    }
    let readText: unknown
    let readError: string | null = null
    try {
      readText = second.storage.readText('s1')
    } catch (error) {
      readText = 'THREW'
      readError = error instanceof Error ? error.message : String(error)
    }
    const health = second.storage.getSessionHealth('s1')
    second.storage.close()
    return { appendError, diagnostics, readText, readError, health }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const result = {
  capturedAt: new Date().toISOString(),
  p0MetadataMissing: p0MetadataMissing(),
  p0MarkerFailure: p0MarkerFailure(),
}
console.log(JSON.stringify(result, null, 2))
