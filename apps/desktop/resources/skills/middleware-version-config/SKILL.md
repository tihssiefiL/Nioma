---
name: middleware-version-config
description: 核对中间件在不同版本之间的配置差异与升级动作，先确认实际版本，再查官方升级说明，给出带来源和适用版本的结论。当用户说「升级到 8.4 配置要不要改」「这个参数哪个版本开始支持」「测试环境能起、生产起不来」「两台机器同样的配置行为不一样」时使用；仅用于版本差异判断，不替代具体安装步骤。
category: 运维
tags: 运维,中间件,版本差异,升级
---

# 中间件版本差异核对（middleware-version-config）

配置项、默认值、弃用行为都会随版本变。这个技能要解决的是**「同一份配置在不同版本上行为不同」**：先确定版本，再查官方说明，最后给带来源的结论。凭记忆断言版本行为是本技能明确禁止的做法。

## 什么时候用

- 升级前后核对配置：某个参数还在不在、默认值变没变、语法是否被弃用。
- 两台机器同一份配置表现不同，怀疑版本或打包差异。
- 用户问「这个功能从哪个版本开始有」。
- 不适用：和版本无关的部署步骤（装在哪、怎么起）归 `server-distro-commands`；纯性能调优不涉及版本差异时直接分析。

## 步骤

1. **确认版本，不许猜**
   - nginx：`nginx -v`（打到 stderr）；编译参数用 `nginx -V`。
   - MySQL / MariaDB：`mysql --version` 是客户端；服务端版本用 `SELECT VERSION();` 或 `mysqld --version`。
   - PostgreSQL：`psql --version` 是客户端；服务端用 `SHOW server_version;`。
   - Redis：`redis-server --version` 或 `redis-cli INFO server | grep redis_version`。
   - Kafka：`kafka-topics.sh --version`，或看 `libs/kafka_*-<ver>.jar`。
   - 容器里：`docker inspect <name> --format '{{.Config.Image}}'` 看镜像 tag，tag 不等于实际版本时必须进容器跑一次上面的命令。
   - 读不到就让用户提供输出，不要用「大概是 8.0」往下推。

2. **同时确认部署形态**：包管理器安装、官方 tarball、容器镜像、云托管。同一版本号在不同发行版打包下，默认配置和编译选项可能不同（例如 Debian 的 nginx 模块拆分、RHEL 的 `postgresql-16` 命名）。版本号相同 ≠ 行为相同，这一条要写进结论。

3. **查官方来源**（用 `web_fetch`）
   - nginx：`nginx.org/en/docs/`、`nginx.org/en/CHANGES`
   - MySQL：`dev.mysql.com/doc/relnotes/`、对应版本的 upgrading 章节
   - PostgreSQL：`postgresql.org/docs/<ver>/release-<ver>.html`、`upgrading.html`
   - Redis：`redis.io/docs/latest/`、GitHub releases 的 release notes
   - Kafka：`kafka.apache.org/documentation/#upgrade`
   - 第三方博客、问答只能作为**线索**，不能作为结论依据。找不到官方说明就明说「未在官方文档确认」，列出待现场验证的命令。

4. **需要默认值、默认路径、重载方式或升级前备份清单时**，用 `skill('middleware-version-config', 'refs/service-defaults.md')` 读取资源文件，不要凭记忆写默认端口或配置路径。

5. **输出固定五栏**，缺哪栏要写「未确认」而不是省略：

   | 变更点 | 影响 | 迁移动作 | 回滚方式 | 适用版本与来源 |
   | --- | --- | --- | --- | --- |

   - **变更点**：参数/默认值/行为，写具体名称（`listen ... http2`、`sql_mode`、`maxmemory-policy`）。
   - **影响**：不改会怎样（启动失败、静默降级、性能变化）。
   - **迁移动作**：改哪个文件的哪一行，或加什么参数。
   - **回滚方式**：恢复配置 + 重载/重启；涉及数据目录变更的写清备份点。
   - **适用版本与来源**：`<组件> <版本区间>` + 官方链接。

6. **默认值也要核对**：语法没变但默认值变了，同样会让行为漂移（例如连接数上限、字符集、认证插件、ACL 默认策略）。只核对语法是最常见的漏判。

7. **区分阶段**：分析/评审阶段只给清单、命令和影响面，不改机器；执行阶段才落盘，重启前说明影响面与回滚点。

## 注意

- 不要凭记忆写「某版本起支持 X」。不确定就查，查不到就标「需确认」。
- 升级前必须确认数据目录与备份策略，尤其是数据库大版本（PG 大版本需要 `pg_upgrade` 或 dump/restore，不能只换二进制）。
- 典型的历史变更（仅作「变更长什么样」的示例，具体以官方文档为准）：nginx 在 1.25 之后把 `listen ... http2` 改为独立的 `http2 on;`；MySQL 8.4 默认不再启用 `mysql_native_password`，需要显式加载插件。
- 同一台机器跑多个版本时，先确认命令和 service 指向的是哪一个（`which nginx`、`systemctl cat`）。
