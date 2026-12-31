import { join } from 'node:path'
import { app } from 'electron'
import {
  resolveAutomationUserDataDir,
  resolveElectronUserDataDir,
  shouldRestoreRealKeychain,
} from './config-paths'

// Must run before any other module touches app paths or safeStorage.
app.setName('Nioma')

// 测试进程在 ready 前禁止 macOS 激活应用，避免反复启动时切走输入焦点。
export const backgroundTest = !app.isPackaged && process.env.NIOMA_E2E_BACKGROUND === '1'
if (backgroundTest && process.platform === 'darwin') app.setActivationPolicy('prohibited')

// 自动化评测用 Playwright 启动时，Playwright 的 Electron loader 会注入
// `--use-mock-keychain`（以及 `--password-store=basic`），使 Electron safeStorage 改用
// 内存里的 mock 钥匙串，无法解开用系统钥匙串保护的真实凭据（表现为
// 「渠道尚未配置 API Key」）。只有评测夹具在明确需要真实凭据时才会设置下列开关，
// 本开关只是把系统钥匙串恢复回来（不降低任何保护）；正常开发 / 正式运行从不设置。
if (shouldRestoreRealKeychain(process.env, app.isPackaged)) {
  if (app.commandLine.hasSwitch('use-mock-keychain')) app.commandLine.removeSwitch('use-mock-keychain')
  if (app.commandLine.hasSwitch('password-store')) app.commandLine.removeSwitch('password-store')
}

// userData 按业务数据目录隔离：Electron 单实例锁、缓存与渲染层存储都以它
// 为作用域，保证开发/正式/隔离测试目录可以各自独立运行（见 config-paths）。
// 自动化评测夹具可用 NIOMA_E2E_USER_DATA_DIR 显式指定隔离 userData 目录；
// 未设置时完全沿用默认解析，不改变正式/开发用户数据位置。
// 打包正式版忽略该开关，避免普通环境变量误配置改变数据目录与单实例锁身份。
const evalUserDataDir = resolveAutomationUserDataDir(process.env, app.isPackaged)
app.setPath(
  'userData',
  evalUserDataDir || resolveElectronUserDataDir(app.getPath('appData')),
)

// The unpackaged dev binary keeps Electron's own bundle icon in the dock, in
// Cmd+Tab and in the standard About panel. Replacing the icns inside the
// bundle is handled by scripts/patch-dev-electron-identity.ts; this call is the
// runtime half of the same identity fix. It is deferred to ready so it lands
// on a dock that already exists, instead of racing browser-process boot.
// Packaged builds get their icon from Info.plist.
if (!app.isPackaged && !backgroundTest) {
  app.whenReady().then(() => {
    app.dock?.setIcon(join(__dirname, '../../build/icon.png'))
  })
}
