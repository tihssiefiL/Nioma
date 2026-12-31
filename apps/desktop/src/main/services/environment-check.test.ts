import { expect, it } from 'vitest'
import { delimiter, dirname } from 'node:path'
import { checkEnvironment } from './environment-check'

it('checks the selected PATH and exposes only listed variables', async () => {
  const result = await checkEnvironment({ PATH: dirname(process.execPath), ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE } : {}), JAVA_HOME: '/jdk', API_KEY: 'private' })
  const node = result.tools.find(tool => tool.command === 'node')
  expect(node?.version, JSON.stringify(node)).toBe(process.version)
  expect(result.variables).toContainEqual({ name: 'JAVA_HOME', value: '/jdk' })
  expect(JSON.stringify(result)).not.toContain('private')
})

it('ignores relative and empty PATH entries', async () => {
  const result = await checkEnvironment({ PATH: '.' + delimiter })
  expect(result.tools.every(tool => !tool.path && !tool.version)).toBe(true)
})
