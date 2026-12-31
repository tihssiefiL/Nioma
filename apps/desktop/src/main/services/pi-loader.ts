import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { getConfigDir } from '../config-paths'
import { dependencies } from '../../../package.json'

export const builtin = dependencies['@earendil-works/pi-coding-agent']
export const sdkRoot = () => join(getConfigDir(), 'runtime', 'pi')
export function stable(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})$/.test(value)
}

// Main pins the release once, before spawning any agent. Pending changes never
// affect an existing process, even when a new session starts after installation.
export function currentSdk(): string {
  const version = process.env.NIOMA_ACTIVE_PI
  return stable(version) ? version : builtin
}

export function sdkEntry(dir: string, name: string): string {
  return pathToFileURL(join(dir, 'node_modules', '@earendil-works', name, 'dist', 'index.js')).href
}

function load<T>(name: string, fallback: () => Promise<T>): Promise<T> {
  const version = currentSdk()
  if (version === builtin) return fallback()
  return import(/* @vite-ignore */ sdkEntry(join(sdkRoot(), version), name))
}
export const loadPi = () => load('pi-coding-agent', () => import('@earendil-works/pi-coding-agent'))
export const loadAi = () => load('pi-ai', () => import('@earendil-works/pi-ai'))
export const loadPiMcp = () => load('pi-mcp', () => import('@earendil-works/pi-mcp'))
