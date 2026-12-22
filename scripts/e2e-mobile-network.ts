// Opt-in smoke: iroh network starts inside Electron main, publishes an endpoint and stops. Uses an ephemeral home.
import assert from 'node:assert/strict'
import { prepareHarness } from './lib/e2e-harness'

const harness = prepareHarness({ prefix: 'mobile-network', noCredentials: true })
try {
  const { app, page } = await harness.launch()
  try {
    const initial = await page.evaluate(() => window.nioma.remote.status())
    assert.equal(initial.network, 'off')
    assert.deepEqual(initial.endpoints, [])
    const started = await page.evaluate(() => window.nioma.remote.saveConfig({ enabled: true }))
    assert.notEqual(started.network, 'error', started.error)
    await page.waitForFunction(async () => {
      const state = await window.nioma.remote.status()
      return state.network === 'online'
    }, undefined, { timeout: 30000 })
    const online = await page.evaluate(() => window.nioma.remote.status())
    assert.equal(online.endpoints[0]?.kind, 'iroh')
    assert.match(online.endpoints[0]?.endpointId ?? '', /^[0-9a-f]{64}$/)
    assert.ok(online.endpoints[0]?.ticket)
    const stopped = await page.evaluate(() => window.nioma.remote.saveConfig({ enabled: false }))
    assert.equal(stopped.network, 'off')
    assert.deepEqual(stopped.endpoints, [])
    console.log('Iroh network started, published endpoint and stopped.')
  } finally {
    await app.close()
  }
} finally {
  harness.cleanup()
}
