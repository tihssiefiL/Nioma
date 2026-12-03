import { homedir } from 'node:os'
import { join } from 'node:path'

export function getConfigDir(): string {
  const override = process.env.NIOMA_HOME
  if (override) return override

  const dev = process.env.NIOMA_DEV === '1'
  return join(homedir(), dev ? '.nioma-dev' : '.nioma')
}

export function getChannelsPath(): string {
  return join(getConfigDir(), 'channels.json')
}

export function getSecretsPath(): string {
  return join(getConfigDir(), 'secrets.json')
}
