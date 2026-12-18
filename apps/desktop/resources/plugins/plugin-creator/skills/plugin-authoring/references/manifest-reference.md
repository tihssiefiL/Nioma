# Nioma 插件清单速查（协议 v1）

`plugin.json` 位于插件根目录，必须是合法 JSON 对象。宿主校验后返回规范化副本（未知的顶层字段会被丢弃，`contributes` 内出现未知字段直接拒绝）。

## 顶层字段

| 字段 | 必填 | 规则 |
| --- | --- | --- |
| `schemaVersion` | 是 | 必须为数字 `1` |
| `id` | 是 | `^[a-z0-9][a-z0-9._-]{2,63}$`，推荐 `com.nioma.<slug>` 或团队反向域名，发布后不改名 |
| `name` | 是 | 展示名，≤ 60 字 |
| `version` | 是 | 语义化版本 `^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$`，如 `1.0.0`、`1.2.0-beta.1` |
| `description` | 是 | ≤ 500 字，写清能力与适用场景 |
| `icon` | 否 | 插件内相对路径，支持 png / jpg / svg / webp，≤ 512 KB |
| `author` | 否（建议） | `{ "name": "…", "url": "…" }`，`name` ≤ 60 字 |
| `license` | 否（建议） | ≤ 40 字，如 `MIT` |
| `category` | 否 | ≤ 32 字，用于展示与筛选 |
| `keywords` | 否 | 最多 10 个，每个 ≤ 32 字 |
| `engines` | 否 | `{ "nioma": ">=x.y.z" }`，只支持 `>=` 形式；不满足时插件状态为「不兼容」 |
| `contributes` | 否 | 技能 / 指令 / MCP 声明，见下 |
| `configuration` | 否 | 配置模板，见下 |
| `permissions` | 否 | 权限声明（仅展示），见下 |

## contributes

| 字段 | 规则 |
| --- | --- |
| `skills` | 技能目录相对路径数组（如 `"skills/code-review"`），最多 30 个；目录必须存在且恰含一个 `SKILL.md` |
| `commands` | 指令数组，最多 30 条：`{ "name": "...", "title": "...", "description": "...", "entry": "commands/x.md" }` |
| `mcpServers` | 标准 `mcpServers` JSON 文件的相对路径：`{ "mcpServers": { "<name>": { ... } } }`；服务器名须满足 `^[a-z0-9][a-z0-9_-]{0,21}$` |
| `tools` / `views` | v1 不支持，声明即被拒绝 |

- 所有相对路径不能以 `/` 开头，不能含反斜杠、控制字符或 `..` 段，必须落在插件目录内。
- 指令 `name`：`^[a-z0-9][a-z0-9_-]{0,31}$`；`title` ≤ 40 字；`description` ≤ 200 字；`entry` 文件必须存在且 ≤ 64 KB；同名指令不允许重复。

## configuration

写在顶层（与 `contributes` 平级），宿主据此自动渲染配置表单：

```json
"configuration": {
  "properties": {
    "days": {
      "type": "number",
      "title": "统计天数",
      "description": "回溯的天数，默认 7 天。",
      "default": 7
    },
    "language": {
      "type": "select",
      "title": "输出语言",
      "options": ["中文", "English"],
      "default": "中文"
    }
  }
}
```

- key 规则 `^[A-Za-z][A-Za-z0-9_]{0,47}$`，最多 50 个字段；`title` ≤ 60 字，`description` ≤ 300 字，`placeholder` ≤ 120 字。
- `type` 只能是 `string` / `textarea` / `number` / `boolean` / `secret` / `select`。
- `default` 必须与 type 匹配；`select` 必须有非空 `options`（字符串数组）且 `default` 在 options 内；`secret` 不能有 `default`。
- `required: true` 且无 `default` 的字段未填写时，插件状态显示「需配置」——只有确实必须由用户提供的字段才标必填。
- `secret` 的值保存在系统密钥存储中：加密保存、不导出、不回显明文。
- 非敏感配置的值长度上限 4000 字符；MCP 服务器配置中可用 `${config.<key>}` 引用配置项（含 secret）。

## permissions

```json
"permissions": { "workspace": ["read", "write"], "network": ["api.example.com"] }
```

- `workspace` 只能包含 `read` / `write`（排序去重后展示为「读取项目文件」「写入项目文件」）。
- `network` 为域名数组，支持 `*.example.com` 通配。
- 首版权限只做展示，不授予额外能力；不需要就不写。

## 技能 frontmatter

技能目录内恰含一个 `SKILL.md`。文件第一行起是 `---` 包裹的 frontmatter，只支持单行 `key: value`（不支持多行 YAML 与列表）：

```markdown
---
name: pdf-report
description: 把 CSV 数据整理成带图表的 PDF 报告。当用户要求生成数据报告时使用。
category: 文档
tags: pdf,report
---

# 正文：何时使用、步骤、判断分支、输出要求
```

- `name` 只用小写字母、数字与 `-`，建议与技能目录名一致；运行时会加上 `<pluginId>/` 前缀成为 `com.example.xxx/pdf-report`。
- `description` 必须单行，写清「做什么 + 什么时候用」，是模型判断是否加载该技能的唯一依据。
- 正文写清步骤、真实工具名、判断分支与输出格式；长资料放同目录子目录（如 `references/`），正文写 `用 skill('<插件技能名>', 'references/xxx.md') 读取`。

## 指令模板

`commands/<name>.md` 是直接交给 Agent 的提示词，`$ARGUMENTS` 会被替换成用户输入的参数：

```markdown
# 发布检查

用户输入：$ARGUMENTS

请按以下步骤执行：…
```

- 模板没有 `$ARGUMENTS` 时，非空参数会附在末尾；没有参数时模板也要能独立执行。
- 单文件 ≤ 64 KB；不写密钥、本机绝对路径或与目标无关的指令。

## 常见校验失败与原因

| 报错 | 原因 |
| --- | --- |
| 清单必须是 JSON 对象 / JSON 解析失败 | `plugin.json` 语法错误（尾随逗号、注释、非法转义） |
| schemaVersion=...，当前支持 1 | `schemaVersion` 写错或写成字符串 `"1"` |
| id 只能包含小写字母、数字、点、- 和 _ … | id 含大写字母、空格或长度不足 3 |
| version 必须是语义化版本号 | 写成 `1.0`、`v1.0.0` 或带不支持的字符 |
| contributes 含未知字段 | 拼写错误或声明了首版不支持的字段 |
| 首版不支持 contributes.tools / views | 自定义工具与界面扩展属于后续阶段 |
| 快捷指令名无效 | name 含大写字母、点、空格，或超过 32 位 |
| commands.xxx.entry 必须是插件目录内的相对路径 | entry 用了 `..`、绝对路径或反斜杠 |
| 配置字段名无效 | 配置 key 以数字开头或含 `-` |
| 配置字段 xxx 为 select，必须提供非空 options | select 缺 options 或 options 为空数组 |
| 配置字段 xxx 的 default 不在 options 内 | default 与 options 候选值不一致 |
| 配置字段 xxx 是 secret，不能设置 default | secret 字段写了 default |

## 完整示例 plugin.json

```json
{
  "schemaVersion": 1,
  "id": "com.example.release-checklist",
  "name": "发布检查清单",
  "version": "1.0.0",
  "description": "发版前按清单核对分支、测试、版本号与变更日志，并生成发布说明。",
  "author": { "name": "Example Team" },
  "license": "MIT",
  "category": "开发工具",
  "keywords": ["发布", "checklist"],
  "engines": { "nioma": ">=0.1.0" },
  "contributes": {
    "skills": ["skills/release-checklist"],
    "commands": [
      {
        "name": "release-check",
        "title": "发布检查",
        "description": "按清单执行发版前检查并生成发布说明。",
        "entry": "commands/release-check.md"
      }
    ]
  },
  "configuration": {
    "properties": {
      "branch": {
        "type": "string",
        "title": "目标分支",
        "description": "发布时默认对比的分支。",
        "default": "main"
      }
    }
  },
  "permissions": {
    "workspace": ["read"]
  }
}
```

## 打包与导入限制

- 本地目录导入：递归读取但限制文件数、总大小与深度，自动跳过 `.git`、`node_modules`、`.DS_Store` 等。
- 文件导入支持 `.nioma-plugin` 与 `.zip`：容器 ≤ 5 MB、解压总量 ≤ 10 MB、条目 ≤ 300、单文件 ≤ 2 MB；拒绝符号链接条目与越界路径；只剥掉一层顶层目录（`my-plugin/plugin.json` 变为根）。
- 导入先展示预览（名称、版本、能力、权限、冲突与警告），用户确认后才安装；内置插件 id 不可被第三方覆盖。
