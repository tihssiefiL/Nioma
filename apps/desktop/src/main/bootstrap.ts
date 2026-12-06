import { join } from 'node:path'
import { app } from 'electron'

// Must run before any other module touches app paths or safeStorage.
app.setName('Nioma')
app.setPath('userData', join(app.getPath('appData'), 'Nioma'))

// The unpackaged dev binary keeps Electron's own bundle icon in the dock, in
// Cmd+Tab and in the standard About panel. Replacing the icns inside the
// bundle is handled by scripts/patch-dev-electron-identity.ts; this call is the
// runtime half of the same identity fix. It is deferred to ready so it lands
// on a dock that already exists, instead of racing browser-process boot.
// Packaged builds get their icon from Info.plist.
if (!app.isPackaged) {
  app.whenReady().then(() => {
    app.dock?.setIcon(join(__dirname, '../../build/icon.png'))
  })
}
