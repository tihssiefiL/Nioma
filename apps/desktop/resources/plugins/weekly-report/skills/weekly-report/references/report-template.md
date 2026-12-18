# 周报 Markdown 模板

按输出语言选用对应模板。尖括号 `<…>` 是占位符，生成时替换为真实内容；没有对应内容的小节整节省略，不要保留空标题。

## 中文

```markdown
# <项目名> 周报（<起始日期> ~ <结束日期>）

<2–4 句概览：统计周期、提交数量、参与人数、主要进展。只写从提交能确认的事实。>

## 功能开发

- <功能摘要>（<短 hash>，<作者>）
- <多个提交完成的同一功能合并为一条>（<hash1>、<hash2>）

## Bug 修复

- <修复内容>（<短 hash>，<作者>）

## 其他

- <重构 / 测试 / 文档 / 依赖 / 配置等>（<短 hash>，<作者>）

## 关注与风险

- <仅当提交中出现 revert / WIP / TODO / hotfix / 大版本依赖升级等明确信号时填写>

## 提交明细

| 日期 | 提交 | 作者 | 摘要 |
| --- | --- | --- | --- |
| <YYYY-MM-DD> | `<hash>` | <作者> | <原始提交信息摘要> |
```

## English

```markdown
# <Project> Weekly Report (<start> ~ <end>)

<2–4 sentence overview: period, commit count, contributors, highlights. Facts from commits only.>

## Features

- <summary> (<short hash>, <author>)

## Bug Fixes

- <summary> (<short hash>, <author>)

## Other

- <refactor / tests / docs / dependencies / config> (<short hash>, <author>)

## Notes & Risks

- <only when commits show revert / WIP / TODO / hotfix / major dependency upgrades>

## Commit Details

| Date | Commit | Author | Summary |
| --- | --- | --- | --- |
| <YYYY-MM-DD> | `<hash>` | <author> | <commit subject> |
```

## 填写规则

- **概览**：数字（提交数、参与人数）必须与 `git log` 结果一致；主要进展从分类结果提炼，不写提交里没有的成果或指标。
- **分类小节**：只放确定归属的条目；顺序上功能开发在前、Bug 修复其次、其他最后；同一功能的多个提交合并成一条并保留全部短 hash。
- **摘要**：把原始 commit 信息改写成通顺的一句话（中文或英文与模板语言一致），保留可追溯的短 hash；不要把 `feat(scope): xxx` 这类前缀原样堆进去。
- **关注与风险**：没有明确信号时整节省略，不要写「无」；有信号时写清是哪条提交带来的什么风险。
- **提交明细**：提交超过 15 条或概览需要明细支撑时附在文末，按日期倒序。
- **未提交改动**：若 `git status` 非空，在文末单独一行注明「不含未提交改动」。
- **语言一致**：选择 English 时标题、正文与表头都用英文；日期统一 `YYYY-MM-DD`。
