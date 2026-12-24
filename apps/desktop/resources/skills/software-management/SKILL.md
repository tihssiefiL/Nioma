---
name: software-management
description: 在本机查某个软件装没装、按用户要求安装一个软件、或把已装软件的服务启动起来。当用户说「帮我安装 Git」「看看 Redis 安装了吗」「把 Redis 启起来」「这个软件我装了吗」时使用；只问「Homebrew 是什么」这类概念或只问软件版本号时不用它。
category: 系统
tags: 软件管理,安装,服务,Homebrew,WinGet
---

# 软件管理（software-management）

在本机查询软件有没有装、按用户要求安装单个软件、把已装软件的服务启动起来。
所有真实动作都通过受控的 `system_operation` 完成，由宿主弹出审批、用户显式同意后才执行——**你不能也不得声称已经获得授权**。

## 何时使用

| 用户说 | 要做什么 |
| --- | --- |
| 「帮我安装 Git」 | 查平台 → 查是否已装 → 未装才 `system_operation({ action: 'install' })` |
| 「看看 Redis 安装了吗」 | 只查状态：`system_operation({ action: 'installed' })`，不安装、不启动 |
| 「把 Redis 启起来」 | 先查是否已装；已装再单独申请 `system_operation({ action: 'service-start' })` |
| 「Homebrew 是什么」 | 只解释概念：不调用系统操作、不申请授权、不安装 |
| 「Node 是什么版本」 | 优先 `env_query`，不必进入安装流程 |

- **一次只做用户明确要的那件事**：查状态就别顺手安装；安装完不要擅自启动服务。
- 不适用：卸载、升级、批量装多个包、装图形应用（cask）、改系统配置。
- 用户只说「装个软件」却没说清是哪个包名/版本时，先问清楚再动手。

## 工具

| 工具 | 用途 |
| --- | --- |
| `env_query` | 只读查本机环境：`os` / `arch` / `node` / `python` / `java` / `git` / `homebrew` |
| `system_operation` | 受控系统操作，参数只有 `action`（`capabilities` \| `installed` \| `install` \| `service-start`）、`manager`（`brew` \| `winget`）、`packageId`、`source` |
| `skill('software-management', 'references/<平台>.md')` | 读平台参考：`references/macos.md`、`references/windows.md`、`references/linux.md` |
| `present` | 有需要用户看的文件或结果才用 |

## 步骤

1. **识别平台与可用能力**：先 `env_query`（至少看 `os`），再调用 `system_operation({ action: 'capabilities' })`。
   记下 `platform`、`managers[].available`、`managers[].actions` 与 `unsupportedReason`；**不要凭系统名字猜管理器**。
2. **按平台读参考**：macOS → `references/macos.md`，Windows → `references/windows.md`，Linux → `references/linux.md`。
   用 `skill('software-management', 'references/macos.md')` 这种方式读取，不要凭记忆编平台细节。
3. **判断意图**：安装 / 查是否已安装 / 启动服务。用户没说要装，就只查不改；用户没说要启动，就不要 `service-start`。
4. **多候选先澄清**：`capabilities` 同时有多个可用管理器，或包名不唯一（显示名 ≠ 精确 `packageId`），先问用户确认管理器、包标识与来源，不要替他挑一个就装。
5. **先查是否已安装**：`system_operation({ action: 'installed', manager, packageId })`。
   `installed: true` 且版本满足需求时直接报告现状与版本，**不要重复安装**。
   查询结果带有 `installState`：`installed` / `not-installed` / `unknown` / `failed`。
   **只有 `not-installed` 时才继续安装**；`failed`（包管理器报错）或 `unknown`（输出无法判定）要如实说明「无法确认是否已安装」，不要当成未安装强行安装，也不要谎称未安装。
6. **安装**：用户要装且确实未装时，调用 `system_operation({ action: 'install', manager, packageId, source? })`。
   - 只传**精确** `packageId`（如 macOS 的 formula 名 `git`、Windows 的 `Git.Git`）；不传命令、附加参数、URL、本地路径。
   - `source` 只在确实需要指定来源时传（如 WinGet 的 `winget`）。
   - 调用后宿主会弹出审批；用户拒绝或超时按失败分支处理，**不得改用另一个管理器重试**。
7. **安装后复查版本**：再调用一次 `system_operation({ action: 'installed', manager, packageId })` 确认已装与版本；
   不能只凭 `install` 返回就宣布成功。
8. **启动服务（仅在用户明确要求时）**：以已安装为前提，另起一次 `system_operation({ action: 'service-start', manager, packageId })`，与安装分开审批、分开报告结果。
9. **按实际结果分别报告**：安装状态、版本、服务状态、下一步建议（见下方模板）。安装成功但服务启动被拒时，要**保留并报告已安装的结果**。

## 失败分支

| 返回的 `status` / 信号 | 含义 | 怎么处理 |
| --- | --- | --- |
| `denied` / `cancelled` | 用户拒绝或取消了这次操作（`INSTALL_DENIED`） | 明确告知未执行；不换管理器、不改用别的办法重试；给可手动执行的命令并注明未执行 |
| `unavailable` / `unsupported` | 管理器没装、探测失败或平台未适配（`INSTALL_UNAVAILABLE`） | 说明缺什么；Linux 与未适配平台只给参考文件里的手动建议，标明**未执行** |
| `invalid` | 包名/来源不合法或目标被替换（`INSTALL_TARGET_INVALID`） | 请用户确认精确包标识后重新发起；不模糊匹配、不猜包名 |
| `timeout` | 超时被中止（`INSTALL_TIMEOUT`） | 告知可能仍在进行，用 `installed` 复查当前状态；不承诺已回滚 |
| `failed` | 执行返回非零（`INSTALL_FAILED`） | 转述 `message` 里的关键信息（已脱敏）并给下一步建议，不反复重试凑成功 |
| `failed` 且 `installState` 为 `failed` / `unknown` | 查询安装状态时包管理器报错或输出无法判定 | 如实说「无法确认是否已安装」，不当作未安装、不发起安装审批；可手动检查包管理器状态 |
| `service-start` 返回 `failed`，消息提到「未在运行」或「无法确认服务实际状态」 | 启动命令退出 0 但复查没看到服务在运行（配置错误、端口冲突等） | 如实报告「启动命令已执行但服务未在运行」，建议检查配置/端口/日志，不说「已启动」 |
| 安装成功、`service-start` 被拒 | 两件事各有结果 | **保留并报告「已安装」**，只把服务状态记为未启动 |

- 能力不足时如实说明缺什么，不要用 `bash`、脚本、`sudo`、提权或申请额外目录授权来绕过。
- 任何情况下都不索取密码、不主动提权、不自动接受许可协议。
- Windows 只用 `winget`，**不尝试 brew**；Scoop、Chocolatey、apt 等只在平台参考里说明「留待后续适配」，不尝试调用。

## 输出模板

```markdown
## 软件管理结果

- 平台与管理器：macOS · Homebrew（/opt/homebrew/bin/brew）
- 安装状态：已安装 Git（2.45.2）／新装成功，版本 2.45.2／未执行（原因）
- 服务状态：未涉及／已启动／已安装但服务未启动（用户拒绝或未要求）
- 下一步：…（可手动执行的命令或需要用户确认的事项）
```

示例（用户拒绝授权时）：

```text
这次没有执行安装（你拒绝了授权）。
如果你想自己装，可以在终端运行：brew install git
（这条命令只是建议，我没有执行。）
```

## 边界

- 不卸载、不升级、不批量安装、不装 cask、不改系统配置；这些超出受控操作的范围。
- 平台参考里的手动命令只是给用户看的建议，**不是让你用 `bash` 去执行**。
- 不把未执行的建议说成已完成；不编造版本号，版本只来自工具返回结果。
