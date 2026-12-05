import { join } from 'node:path'
import { app } from 'electron'

// Must run before any other module touches app paths or safeStorage.
app.setName('Nioma')
app.setPath('userData', join(app.getPath('appData'), 'Nioma'))

// The unpackaged dev binary would show up in the dock as bare "Electron";
// give it the real Nioma icon. Packaged builds get theirs from Info.plist.
if (!app.isPackaged) {
  app.dock?.setIcon(join(__dirname, '../../build/icon.png'))
}
