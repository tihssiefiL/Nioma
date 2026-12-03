import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron } from 'playwright'

const entry = resolve('apps/desktop/out/main/index.js')
const home = mkdtempSync(join(tmpdir(), 'nioma-smoke-'))

const env: Record<string, string> = {}
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) env[key] = value
}
env.NIOMA_HOME = home

const app = await electron.launch({ args: [entry], env })

try {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')

  const title = await page.title()
  const pong = await page.evaluate('window.nioma.ping()')
  const runtime = (await page.evaluate('window.nioma.runtimeState()')) as { status?: string }

  await page.getByRole('button', { name: '设置' }).click()
  await page.getByRole('heading', { name: '模型配置' }).waitFor()
  await page.getByRole('button', { name: '添加渠道' }).click()
  await page.getByLabel('显示名称').fill('Smoke Channel')
  await page.getByLabel('Base URL').fill('https://api.deepseek.com/v1')
  await page.getByLabel('模型 ID').fill('deepseek-chat')
  await page.getByRole('button', { name: '保存' }).click()
  await page.getByText('Smoke Channel').waitFor()

  const missingKey = await page.getByText('未配置 Key').count()

  console.log(
    JSON.stringify({
      title,
      pong,
      runtime: runtime.status,
      channel: 'Smoke Channel',
      missingKey,
    }),
  )

  if (title !== 'Nioma') throw new Error(`unexpected title: ${title}`)
  if (pong !== 'pong') throw new Error(`unexpected ping result: ${String(pong)}`)
  if (runtime.status !== 'idle') throw new Error(`unexpected runtime state: ${String(runtime.status)}`)
  if (missingKey < 1) throw new Error('channel was saved without key state')

  console.log('smoke: ok')
} finally {
  await app.close()
  rmSync(home, { recursive: true, force: true })
}
