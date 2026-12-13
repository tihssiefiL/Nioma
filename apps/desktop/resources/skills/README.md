# 内置技能

随应用分发的只读技能，每个技能一个目录：`{name}/SKILL.md`（frontmatter 含
`name`、`description`，只支持单行 `key: value`）。打包时经 `extraResources`
复制到 `resources/skills`，主进程以 `builtinDir` 注入 `SkillStore`。

内置技能实体不可编辑/删除/覆盖，用户「另存为副本」会生成改名后的用户技能。
激活与用户技能同权：默认不全局启用，由用户经全局开关、项目引用或对话指定
激活（2026-12-08 修订，原为恒启用）。

## 当前清单

| name | 用途 |
| --- | --- |
| `skill-authoring` | 把可复用流程写成 SKILL.md 并引导导入（自举技能，也是后续 AI 生成技能的基础） |
| `session-distill` | 长会话沉淀成交接/决策文档，并与长期记忆、待办分工 |
| `file-batch-ops` | 批量文件作业：重命名/移动/删除、内容替换、结构化整理 |
| `subagent-delegation` | 用 `delegate_agent` 把独立子任务派给真实子会话 |
| `automation-design` | 设计定时/周期性/无人值守任务的执行计划 |
| `page-audit` | 用页面工具验收一个网页：结构 + 内容 + 视觉，输出带证据的问题清单 |
| `style-check` | 读计算样式与预期值/设计令牌逐项比对，输出偏差表（不靠截图猜数值） |
| `test-automation` | 把用户反复手动点的流程做成自动测试（面向用户叫「自动化测试」，不叫 e2e） |
| `server-distro-commands` | 同一件服务器操作在不同 Linux 发行版上的命令与路径对照（`refs/distro-matrix.md` 放稳定事实） |
| `middleware-version-config` | 核对中间件版本差异：先确认版本 → 查官方文档 → 五栏输出（`refs/service-defaults.md` 放默认值/路径/重载/备份清单） |

两个运维技能只写**查证流程与输出格式**，不写版本差异大全：版本相关内容在回答时用
`web_fetch` 查官方文档，技能里写死的版本行为过期后比没有更危险。

新增内置技能时：目录名与 frontmatter `name` 必须一致且为 ASCII slug；必须有
非空单行 `description`；单文件 ≤ 1 MB。`builtin-skills.test.ts` 会逐个校验，
格式错误会直接让测试失败。
