// Opt-in official Tailscale login smoke. Uses only an ephemeral home, no account login.
import assert from 'node:assert/strict'
import { prepareHarness } from './lib/e2e-harness'

const harness = prepareHarness({ prefix: 'mobile-network', noCredentials: true })
for (const key of ['TS_AUTHKEY', 'TS_AUTH_KEY', 'TS_CLIENT_ID', 'TS_CLIENT_SECRET', 'TS_ID_TOKEN', 'TS_AUDIENCE']) {
  delete harness.env[key]
}
try {
  const { app, page } = await harness.launch()
  try {
    const initial = await page.evaluate(() => window.nioma.remote.status())
    assert.equal(initial.tailscale, 'off')
    assert.equal('bridges' in initial, false)
    const started = await page.evaluate(() => window.nioma.remote.saveConfig({ enabled: true }))
    assert.notEqual(started.tailscale, 'error', started.error)
    await page.waitForFunction(async () => {
      const state = await window.nioma.remote.status()
      return state.tailscale === 'login'
    }, undefined, { timeout: 30000 })
    const stopped = await page.evaluate(() => window.nioma.remote.saveConfig({ enabled: false }))
    assert.equal(stopped.tailscale, 'off')
    assert.deepEqual(stopped.endpoints, [])
    console.log('Embedded Tailscale started, requested authorization and stopped.')
  } finally {
    await app.close()
  }
} finally {
  harness.cleanup()
}
