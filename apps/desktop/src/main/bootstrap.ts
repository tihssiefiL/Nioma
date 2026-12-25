import { join } from 'node:path'
import { app } from 'electron'
import { resolveElectronUserDataDir } from './config-paths'

// Must run before any other module touches app paths or safeStorage.
app.setName('Nioma')
// userData 按业务数据目录隔离：Electron 单实例锁、缓存与渲染层存储都以它
// 为作用域，保证开发/正式/隔离测试目录可以各自独立运行（见 config-paths）。
app.setPath('userData', resolveElectronUserDataDir(app.getPath('appData')))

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
