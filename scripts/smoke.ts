import { resolve } from 'node:path'
import { _electron as electron } from 'playwright'

const entry = resolve('apps/desktop/out/main/index.js')
const app = await electron.launch({ args: [entry] })

try {
  const page = await app.firstWindow()
  await page.waitForLoadState('domcontentloaded')

  const title = await page.title()
  const pong = await page.evaluate('window.nioma.ping()')

  console.log(JSON.stringify({ title, pong }))

  if (title !== 'Nioma') throw new Error(`unexpected title: ${title}`)
  if (pong !== 'pong') throw new Error(`unexpected ping result: ${String(pong)}`)

  console.log('smoke: ok')
} finally {
  await app.close()
}
