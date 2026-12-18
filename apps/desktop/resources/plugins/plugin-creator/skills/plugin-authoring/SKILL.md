---
name: plugin-authoring
description: 把用户口述或本次会话验证过的工作流打包成 Nioma 插件目录（plugin.json + 技能 + 快捷指令 + README），并引导用户在插件中心导入本地目录。当用户说「把这个流程做成插件」「打个插件包给团队用」「做成 / 命令」「写个插件」时使用。
category: 系统
tags: nioma,plugin,authoring
---

# 插件创作与导入（plugin-authoring）

把用户描述或本次会话里验证过的流程，整理成符合 Nioma 插件协议 v1 的目录，交给用户在插件中心「导入本地目录」。

## 什么时候用

- 用户说「把这个流程做成插件」「写个插件」「打包给团队用」「做成 `/命令`」「沉淀成插件」。
- 用户在同一类任务上重复交代同样的步骤与约束，可以主动建议沉淀为插件（先问，不擅自替用户决定）。
- 不适用：一次性任务；还没跑通的流程（先跑通再沉淀）；需要新增自定义工具、界面扩展或任意脚本的诉求——v1 声明式插件不支持，如实说明并改为建议做成技能，或告诉用户这部分要等后续版本。

## 先弄清楚插件要做什么

开始写文件前，用 `ask_user` 或在回复里确认（能从上下文推断的不要反问）：

1. **目标**：解决什么问题，用户会在什么场景下调用。
2. **入口**：一个技能、一条快捷指令 `/name`，还是两者都要；用户会传什么参数。
3. **配置**：是否真的需要用户填写的可调项（天数、语言、密钥等）；能写死或让用户每次在参数里说的，就不建配置项。
4. **权限**：流程是否会读写项目文件、是否访问外部域名；不需要就不声明。
5. **落盘位置**：默认写到当前项目的 `plugins/<slug>/`（无项目时写到系统提示给出的生成目录），或用户指定目录。

## 插件目录结构

```text
<plugin-id>/
├── plugin.json                    # 必需：插件清单（协议 v1）
├── README.md                      # 必需：中文说明（功能 / 能力 / 用法 / 配置）
├── skills/
│   └── <skill-name>/SKILL.md      # 每个技能一个目录，frontmatter 含 name、description
│       └── references/...         # 可选：长资料放这里，正文只写引用方式
└── commands/
    └── <command-name>.md          # 可选：快捷指令提示词模板，支持 $ARGUMENTS
```

- `plugin.json` 必须位于插件根目录（导入时只会剥掉一层顶层包装目录）。
- 单文件 ≤ 2 MB、条目 ≤ 300、解压总量 ≤ 10 MB、容器 ≤ 5 MB；所有路径必须是插件目录内的相对路径，不要 `..`、反斜杠或绝对路径。
- 根目录下除 `plugin.json` 外的未知文件会原样保留但不执行；不要放大文件、`node_modules`、`.git`。
- 只有存在真实外部 MCP 服务时才加 `mcp/servers.json`（标准 `{"mcpServers": {...}}` 形态，服务器名须满足 `^[a-z0-9][a-z0-9_-]{0,21}$`，配置值可用 `${config.<key>}` 引用配置项）；能用技能和指令解决就不要加。

## 写 plugin.json

字段规则、完整示例与常见报错以 `references/manifest-reference.md` 为准——需要速查时用 `skill('com.nioma.plugin-creator/plugin-authoring', 'references/manifest-reference.md')` 读取。核心要点：

- `schemaVersion: 1`、`id`（推荐 `com.nioma.<slug>` 或团队反向域名，小写字母、数字、点、`-`、`_`，3–64 位）、`name`（≤ 60 字）、`version`（语义化版本，如 `1.0.0`）、`description`（≤ 500 字，写清能力与场景）。
- `author: { "name": "…" }`、`license`、`category`（≤ 32 字）、`keywords`（≤ 10 个、每个 ≤ 32 字）、`engines: { "nioma": ">=0.1.0" }`。
- `contributes.skills` 填技能目录的相对路径（如 `"skills/pdf-report"`），不要直接填 `SKILL.md` 文件。
- `contributes.commands[]`：`name` 只用小写字母、数字、`-`、`_`，以字母或数字开头（≤ 32 位）；`title` ≤ 40 字；`description` ≤ 200 字；`entry` 指向 `commands/<name>.md`，文件 ≤ 64 KB。
- `configuration.properties` 的 key 形如 `^[A-Za-z][A-Za-z0-9_]{0,47}$`；`type` 只能是 `string` / `textarea` / `number` / `boolean` / `secret` / `select`；`select` 必须给非空 `options` 且 `default` 在 options 内；`secret` 不能写 `default`；`required: true` 且无 default 的字段会让插件进入「需配置」状态，只有必须由用户填写的才标必填。
- `permissions` 只支持 `workspace: ["read" | "write"]` 与 `network: ["域名"]`，首版只展示不授予额外能力；**克制**：不需要写文件就不写 `write`，不联网就不写 `network`。

## 写技能与指令

- **技能** `skills/<name>/SKILL.md`：frontmatter 从第一行 `---` 开始，只支持单行 `key: value`（不支持多行 YAML 或列表），必须包含 `name`（只用小写字母、数字与 `-`）和单行 `description`（写清「做什么 + 什么时候用」），可选 `category`、`tags`（逗号分隔）。正文写清：何时使用、编号步骤（用真实工具名：`read` / `grep` / `find` / `write` / `edit` / `bash` / `ask_user` / `skill` / `present`）、判断分支与失败降级、输出格式与验收；正文百行左右，细节拆到技能目录的 `references/` 里并在正文写引用方式。
- **指令** `commands/<name>.md`：正文是直接交给 Agent 的提示词模板。用 `$ARGUMENTS` 标出用户参数位置（宿主会把整段参数替换进去，没有占位符时非空参数附在末尾）；没有参数时也要能执行。写清角色、步骤、输出格式与边界，不要留「请自行发挥」这类空话。

## 写 README.md

中文，四段即可：**功能**（解决什么问题）、**包含能力**（技能 / 指令 / 配置项逐条列出）、**使用方法**（如何启用、如何触发 `/name`、如何指定项目或会话）、**配置说明**（每个字段的类型、默认值、是否必填；`secret` 说明只存本机加密存储、不随导出）。不写本机绝对路径、真实密钥或账号。

## 校验后再交付

先用 `bash` 跑一遍 JSON 解析自检，不要跳过：

```bash
node -e "JSON.parse(require('fs').readFileSync('<插件目录>/plugin.json','utf8')); console.log('plugin.json ok')"
```

再逐项核对：

- [ ] `plugin.json` 是合法 JSON，`schemaVersion === 1`，`id` / `version` / `name` / `description` 符合规则
- [ ] `contributes.skills` 的每个目录存在且含 `SKILL.md`，frontmatter 有 `name` 与 `description`，`name` 只含小写字母数字与 `-`
- [ ] `contributes.commands` 每条 `entry` 存在且 ≤ 64 KB，`name` 合法且不重复
- [ ] 若声明 `mcpServers`：文件存在、是合法 JSON、`{"mcpServers": {...}}` 形态、服务器名合法
- [ ] `configuration` 的 type / default / options 合法，README 列出全部配置项
- [ ] `permissions` 与实际行为一致且克制
- [ ] 没有大文件、`node_modules`、`.git`、本机绝对路径或密钥

## 落盘与导入

1. 把插件写到当前项目的 `plugins/<slug>/`（目录名建议与插件名相关，身份以 `plugin.json` 的 `id` 为准），或用户指定目录。
2. **不要**直接写 `~/.nioma/plugins`（不在文件授权范围内）；导入始终由用户在界面确认。
3. 写完用 `present` 列出产出文件，并告诉用户导入方式：打开插件中心（侧栏「插件」入口）→「导入插件」→「选择本地目录」→ 选中插件根目录 → 核对预览中的名称、版本、能力与权限 → 确认安装。也可以把目录压缩为 zip 后把后缀改成 `.nioma-plugin` 按文件导入。
4. 提醒用户留意预览里的权限清单与警告；导入后默认启用，可在插件详情里禁用、限定到某些项目、在会话里单独指定，或填写配置项。

## 汇报模板

```markdown
## 插件已生成：<名称>（<id> @ <version>）

位置：`<目录>`
能力：技能 <N> 个（<name>…）· 指令 <N> 条（/<name>…）· 配置 <N> 项 · 权限 <无 / 读取项目文件 / …>
导入：插件中心 → 导入插件 → 选择本地目录 → 选 `<目录>`
试用：对话输入 `/<command> <参数>`，或在技能 / 插件选择器里指定它。
```

## 边界

- 只产出插件协议 v1 支持的声明式内容：不生成自定义工具代码、界面扩展或可执行脚本。
- 不把用户的密钥、token 写进插件文件；需要密钥时用 `secret` 配置项。
- 不修改无关的已有文件；覆盖已有插件目录前先 `read` 确认内容并征得同意。
