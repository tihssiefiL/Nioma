# macOS 平台参考（Homebrew）

只读参考。先调用 `system_operation({ action: 'capabilities' })` 拿到这一台机器真实的
`managers`（含 `available`、`path`、`version`、`actions`）与 `platform`，再按本文件决定怎么问、怎么调。

## 管理器探测

- 管理器 id：`brew`，展示名 Homebrew。
- 常见可信安装路径：Apple Silicon `/opt/homebrew/bin/brew`，Intel `/usr/local/bin/brew`；**以 `capabilities` 返回的 `path` 为准**，不要自己拼路径，也不要在 PATH 里找同名程序。
- `capabilities` 里 `available: false` 时，按 `note` 告知原因（未安装 Homebrew / 探测失败 / 被策略禁止），不要假设它可用；可以给出手动安装建议并注明**未执行**。

## 支持的动作（以 `capabilities` 的 `managers[].actions` 为准）

| `action` | 用途 | 约束 |
| --- | --- | --- |
| `capabilities` | 查平台与可用管理器 | 不改系统，任何流程都可以先调 |
| `installed` | 查某个包是否已安装 | 返回 `installed` 与 `version`；只查不改 |
| `install` | 安装单个 formula | 必须给精确 formula 名；不装 cask、不用第三方 tap、不传额外参数 |
| `service-start` | 启动已支持的服务 | 仅对适配器支持的服务有效；不在范围内时如实说「不支持」 |

## 包标识（formula 名）

- 只用**小写、精确的 formula 名**：`git`、`redis`、`node`、`jq`、`nginx`、`mysql`、`postgresql@16` 等。
- 显示名与 formula 名不一致是常态：用户说「装 Python」可能是 `python@3.12`，说「装 Postgres」可能是 `postgresql@16`。**版本或名称不唯一时先问用户**，不要挑一个最像的。
- 需要版本化 formula（带 `@`）时让用户明确版本号再调。
- 不接受带路径、URL、参数或 tap 前缀的输入；如用户给的是第三方 tap（`user/tap/formula`），说明未适配第三方 tap，不要尝试。

## 服务

- 只有用户明确说「启动 / 启起来」时才调用 `service-start`；安装完成后不要自动接着启动。
- 服务不在适配器支持范围内（`unsupported` / `unavailable`）时如实转述，并给出用户可自行执行的手动命令（如 `brew services start <formula>`），明确标注**未执行**。
- 服务是否在跑只能依据工具返回，或建议用户自己运行 `brew services list` 查看；不要声称「应该已经跑起来了」。

## 权限与边界

- Homebrew 安装在用户可写目录（`/opt/homebrew` 或 `/usr/local`），通常**不需要 sudo**。遇到权限不足的提示，让用户在终端自行处理，**不索取密码、不主动提权**。
- 只执行上面声明的动作；`brew update`、`brew upgrade`、`brew uninstall`、`brew tap`、安装 cask 等都不在范围内。
- 不得用 `bash` 绕过审批直接调用 `brew`；所有动作必须走 `system_operation`。
- 每次安装 / 启动都由宿主审批弹层确认，**你不能声称已获授权**；用户拒绝后不得换别的办法重试。

## 常见示例

| 用户说法 | 动作 |
| --- | --- |
| 「帮我安装 Git」 | `system_operation({ action: 'installed', manager: 'brew', packageId: 'git' })` → 未装才 `system_operation({ action: 'install', manager: 'brew', packageId: 'git' })` → 再 `installed` 复查 |
| 「看看 Redis 安装了吗」 | 只调 `system_operation({ action: 'installed', manager: 'brew', packageId: 'redis' })`，不安装 |
| 「把 Redis 启起来」 | 先 `installed` 确认已装 → 用户明确要求才 `system_operation({ action: 'service-start', manager: 'brew', packageId: 'redis' })` |
| 「帮我装 Postgres」 | 先问版本（`postgresql@16` 还是其他）→ 确认后再查再装 |
| 「Homebrew 是什么」 | 只解释概念，不调用任何动作 |
