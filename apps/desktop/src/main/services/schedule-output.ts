import { realpathSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validScheduleFilename, type ScheduleInput } from '@nioma/protocol'
import { assertWriteGrant, type WorkspaceGrant } from './workspace'

/** 主进程只导出最终回复。用户挑选的目录不加入模型的 grants。 */
export function prepareScheduleOutput(input: ScheduleInput, workspace: WorkspaceGrant, now = new Date()) {
  if (!input.output || input.output === 'session') return undefined
  const grant: WorkspaceGrant = input.output === 'workspace' ? workspace : {
    source: 'user-picked', mode: 'write', root: input.directory ?? '', grantedAt: now.getTime(),
  }
  if (!grant.root || realpathSync(grant.root) !== grant.root) throw new Error('保存目录已变更，请重新选择')
  const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'), String(now.getDate()).padStart(2, '0')].join('-')
  const name = input.filename?.replaceAll('{date}', date)
  if (!name || !validScheduleFilename(name)) throw new Error('保存文件名无效')
  return (text: string) => {
    if (!text.trim()) throw new Error('本次没有可保存的回复')
    if (realpathSync(grant.root) !== grant.root) throw new Error('保存目录已变更，请重新选择')
    for (let i = 1; i <= 1000; i++) {
      const path = join(grant.root, i === 1 ? name : name.slice(0, -3) + '-' + i + '.md')
      assertWriteGrant(path, [grant])
      try {
        writeFileSync(path, text, { flag: 'wx', mode: 0o600 })
        return path
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
    throw new Error('同名文件过多，请修改文件名')
  }
}
