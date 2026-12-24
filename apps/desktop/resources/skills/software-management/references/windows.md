# Windows 平台参考（WinGet）

只读参考。先调用 `system_operation({ action: 'capabilities' })` 确认 `platform` 为 `win32`、`managers` 里 `winget` 是否可用，再按本文件执行。

**Windows 只用 WinGet，不尝试 brew。** Scoop、Chocolatey 也未适配，只在需要时说明「留待后续适配」，不调用。

## 管理器探测

- 管理器 id：`winget`，展示名 WinGet。
- `capabilities` 里 `available: false` 时，按 `note` 说明原因（未安装 WinGet / 探测失败 / 被策略禁止）；给出手动安装建议并标明**未执行**。
- 不要假设 WinGet 可用，也不要自行寻找或下载安装程序。

## 支持的动作

| `action` | 用途 | 约束 |
| --- | --- | --- |
| `capabilities` | 查平台与可用管理器 | 只读，任何流程都可以先调 |
| `installed` | 查某个包是否已安装 | 返回 `installed` 与 `version` |
| `install` | 安装单个**用户级**软件包 | 必须给精确 `packageId`；可传 `source` |
| `service-start` | **不支持** | Windows 服务管理未适配：如实说明，并给出用户可自行执行的手动建议（标明未执行） |

## 包标识与来源

- `packageId` 必须是 WinGet 的**精确包 ID**（形如 `Git.Git`、`OpenJS.NodeJS.LTS`、`Microsoft.VisualStudioCode`、`7zip.7zip`、`Python.Python.3.12`）。
- 用户只给显示名（「装 Git」）时，先确认是否就是 `Git.Git`；**不要照印象编 ID**，也不要用模糊匹配让工具替你猜。
- `source` 缺省用默认来源；确实需要显式指定时只用用户确认过的来源（如 `winget`）。不指定 `msstore`，不传 URL、本地路径或安装包文件。
- 多个包名候选时先澄清再调用。

## 服务

- `service-start` 在 Windows 首批未适配：返回 `unsupported` / `unavailable` 时如实告知「Windows 暂不支持自动启动服务」。
- 可给出手动查看/启动服务的建议（如 `Get-Service`、`services.msc`、`Start-Service <服务名>`），并注明**未执行**；需要管理员权限的步骤让用户自己决定处理，**不主动提权、不索取密码**。

## 权限与边界

- 首批只支持**用户级**安装；需要管理员权限（机器级安装）的包会被拒绝（`INSTALL_UNAVAILABLE` / `INSTALL_FAILED`）：说明原因并建议用户自行决定是否手动安装，不要替用户提权。
- 不尝试 `brew`；也不去试 Chocolatey / Scoop（未适配，留待后续）。
- 审批弹层由宿主弹出，**你不能声称已获授权**；用户拒绝后不得换管理器或换来源重试。
- 不得用 `bash` / PowerShell 脚本绕过 `system_operation`。

## 常见示例

| 用户说法 | 动作 |
| --- | --- |
| 「帮我安装 Git」 | `system_operation({ action: 'installed', manager: 'winget', packageId: 'Git.Git' })` → 未装才 `system_operation({ action: 'install', manager: 'winget', packageId: 'Git.Git' })` → 再 `installed` 复查 |
| 「看看 Node 装了没」 | 先确认是 LTS 还是 Current（`OpenJS.NodeJS.LTS` / `OpenJS.NodeJS`），再只调 `installed` |
| 「把 Redis 启起来」 | 说明 Windows 暂不支持自动启动服务，给手动查看命令并标明未执行 |
| 「帮我装 xx（需要管理员权限的包）」 | 如实说明需要管理员权限、首批不支持自动安装，建议用户自行在终端处理 |
