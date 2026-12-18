# GitHub 助手（com.nioma.github）

通过 GitHub 官方远程 MCP 服务器（Streamable HTTP）在对话里查看仓库、管理 Issue、阅读与审阅 Pull Request。插件随应用内置但**默认禁用**：需要先在插件中心填写 GitHub Token，再显式启用。MCP 未启用、Token 缺失或权限不足时，技能会给出提示，并降级到 `bash` + 本地 `git` 能回答的范围。

## 功能

- 查看仓库、文件与分支：搜索仓库、读取文件内容、确认默认分支与目录结构。
- 查看 Issue：按状态、标签或关键字筛选，阅读正文与评论并给出摘要。
- 创建 Issue：整理标题与正文，经用户确认后提交。
- 查看与审阅 Pull Request：读取 PR 元数据、变更文件与 diff，按清单输出带 `文件:行号` 与严重级别的审查结论。
- 提供 `github-workflow` 技能与 `/github` 快捷指令，写明写操作前先确认、失败排查与降级路径。

## 包含能力

| 类型 | 名称 | 说明 |
| --- | --- | --- |
| 技能 | `github-workflow` | GitHub MCP 常见流程、PR 审查清单与输出格式、Token 缺失 / 权限不足 / 网络失败的降级与提示、MCP 关闭时的说明 |
| 快捷指令 | `/github` | 「GitHub 操作」：`$ARGUMENTS` 写要做的 GitHub 事项（仓库、编号或动作） |
| MCP 服务器 | `github` | GitHub 官方远程 MCP：`https://api.githubcopilot.com/mcp/`，HTTP 传输，`Authorization: Bearer ${config.token}`；运行时名称由宿主加插件命名空间前缀，可在会话 MCP 选择器里看到 |
| 配置项 | `token`、`defaultRepo` | 见下方「配置说明」 |

## 使用方法

1. **配置 Token**：打开插件中心 →「GitHub 助手」→「配置」，在「GitHub Token」填入个人访问令牌并保存。保存后只显示「已填写」，不回显明文。
2. **启用插件**：在同一详情页点击启用。内置插件默认禁用（`defaultEnabled: false`），未配置 Token 时状态显示「需配置」。
3. **选择会话 MCP 模式**：在会话输入区的 MCP 选择器里选择「自动（Agent 自主判断）」或「指定服务器」并勾选本插件提供的 GitHub 服务器；选择「关闭」时不会加载 GitHub MCP 工具，技能会说明并提示如何开启。
4. **触发**：输入 `/github <要做的 GitHub 事项>`，例如：
   - `/github 看一下 owner/repo 最近的 open issue`
   - `/github 在 owner/repo 创建一个 issue：离线启动时提示缺少配置`
   - `/github 审阅 owner/repo 的 #42`
   也可以直接说「帮我看下这个仓库的 PR」「审阅一下 #42」，由技能描述匹配触发。

## 配置说明

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `token` | `secret` | 是 | GitHub Token。可访问目标仓库的 fine-grained 或 classic 个人访问令牌（PAT）；最小权限：读取仓库内容授予 Contents / Issues / Pull requests 只读，需要创建 Issue 或发表评论时再给对应写权限。加密保存在本机密钥存储，不导出、不回显明文，也不进入运行上下文。 |
| `defaultRepo` | `string` | 否 | 默认仓库，`owner/repo` 形式；用户没有在请求里写仓库时使用。该项作为非敏感配置出现在运行上下文里。 |

## 权限说明

本插件声明访问外部网络 `api.githubcopilot.com`：启用后会话的 MCP 计划会把 `https://api.githubcopilot.com/mcp/` 注册为 HTTP MCP 服务器，请求头携带 `Authorization: Bearer <token>`。不声明 `workspace` 权限；本地文件与项目读写由宿主的 `read` / `grep` / `bash` 等工具按会话授权执行。

## 适用边界

- 适合在对话里查仓库与 Issue、查看和审阅 PR；不用于绕过 GitHub 权限、访问控制或执行 PR 分支里来源不明的脚本。
- 创建 Issue、评论、关闭/重开 Issue、批准或合并 PR 等写操作会先让用户确认；不擅自合并或修改仓库设置。
- `token` 未配置、MCP 为「关闭」或网络失败时，可降级到 `bash` + 本地 `git` 回答代码与提交相关问题，但读不到 Issue / PR / 评论；没有 GitHub 数据来源时不要编造链接或编号。
