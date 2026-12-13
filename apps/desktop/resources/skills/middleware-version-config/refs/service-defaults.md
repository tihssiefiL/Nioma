# 服务默认值与核对清单（稳定事实）

用于「确认版本 → 确认生效配置 → 准备回滚」三段。只放变化慢的事实；具体某版本改了什么，一律查官方文档。

## 1. 查版本与生效配置

| 组件 | 服务端版本 | 生效配置（不是文件里的，是进程实际用的） |
| --- | --- | --- |
| nginx | `nginx -v`（stderr）、`nginx -V`（编译参数） | `nginx -T`（含 include 展开）、`nginx -t`（语法检查） |
| MySQL / MariaDB | `mysqld --version`、`SELECT VERSION();` | `SHOW VARIABLES LIKE '<name>';`、`mysqld --verbose --help` |
| PostgreSQL | `SHOW server_version;`、`psql --version`（客户端） | `SHOW ALL;`、`SELECT * FROM pg_settings WHERE name='<name>';` |
| Redis | `redis-server --version`、`redis-cli INFO server` | `redis-cli CONFIG GET *`、`CONFIG GET <name>` |
| Kafka | `kafka-topics.sh --version` | `config/server.properties`、`kafka-configs.sh --describe` |
| RabbitMQ | `rabbitmqctl version` | `rabbitmqctl environment`、`rabbitmq-diagnostics status` |

「文件里写了」和「进程读到了」是两件事：多份配置叠加、include 顺序、环境变量覆盖都会让生效值与文件不一致。回答配置差异前先看生效值。

## 2. 默认端口与配置路径

| 组件 | 端口 | 配置路径（发行版默认，可能被打包改动） | 数据目录 |
| --- | --- | --- | --- |
| nginx | 80 / 443 | `/etc/nginx/nginx.conf`（Debian 另有 `sites-enabled/`，RHEL 用 `conf.d/`） | — |
| MySQL / MariaDB | 3306 | Debian `/etc/mysql/my.cnf`；RHEL `/etc/my.cnf` | `/var/lib/mysql` |
| PostgreSQL | 5432 | Debian `/etc/postgresql/<ver>/main/`；RHEL `$PGDATA` 内（基础包 `/var/lib/pgsql/data`，版本化流 `/var/lib/pgsql/<ver>/data`） | Debian `/var/lib/postgresql/<ver>/main`；RHEL `/var/lib/pgsql/data` 或 `/var/lib/pgsql/<ver>/data` |
| Redis | 6379 | Debian/RHEL `/etc/redis/redis.conf`；Alpine `/etc/redis.conf` | `/var/lib/redis` |
| Kafka | 9092 | `config/server.properties`（随安装目录） | `log.dirs`（默认 `/tmp/kafka-logs`，生产必须改） |
| RabbitMQ | 5672 / 15672 | `/etc/rabbitmq/rabbitmq.conf` | `/var/lib/rabbitmq` |

## 3. 重载方式

| 组件 | 重载（不中断） | 重启（会中断） |
| --- | --- | --- |
| nginx | `nginx -s reload` 或 `systemctl reload nginx` | `systemctl restart nginx` |
| MySQL / MariaDB | `systemctl reload` 仅在部分参数生效；多数需要 restart | `systemctl restart mysql` |
| PostgreSQL | `SELECT pg_reload_conf();` 或 `systemctl reload postgresql`（仅 `postgresql.conf`/`pg_hba.conf` 可热载） | `systemctl restart postgresql` |
| Redis | `redis-cli CONFIG REWRITE` 后 `CONFIG SET` 生效的参数无需重启 | `systemctl restart redis` |
| Kafka | 多数 topic/broker 配置支持动态更新（`kafka-configs.sh --alter`） | 滚动重启，注意副本同步 |

`reload` 不等于新配置一定生效：参数分「可热载」和「需重启」两类，改完用第 1 节的生效配置命令核对。

## 4. 升级前必须准备的备份

| 组件 | 备份内容 |
| --- | --- |
| nginx | 配置目录（`/etc/nginx`）+ 证书私钥 + 当前 `nginx -T` 输出 |
| MySQL / MariaDB | 数据目录一致性备份（`mysqldump --single-transaction --routines --triggers` 或物理备份）+ 账号授权（`mysql.user`）、当前 `SHOW VARIABLES` 快照 |
| PostgreSQL | `pg_dumpall`（含角色）+ 配置三件套（`postgresql.conf`、`pg_hba.conf`、`postgresql.auto.conf`）+ 扩展列表 |
| Redis | `dump.rdb` / AOF 文件 + `CONFIG GET *` 输出 |
| Kafka | `log.dirs` 备份（或在升级前确认副本与保留策略）+ topic 列表与分区副本分配 |
| 全部 | 升级前记录版本号与启动命令（`systemctl cat <svc>`），回滚时按它还原 |

## 5. 常见「默认值漂移」核查项

这些项在不同大版本间默认值变过，升级前后都要核对实际值，不要只看语法是否合法：

- 认证与安全：MySQL 的 `default_authentication_plugin`、`mysql_native_password` 是否可用；Redis 的 ACL 与 `protected-mode`。
- 编码与排序：MySQL 的 `character_set_server`、`collation_server`；PG 的 `lc_collate`（影响索引与排序）。
- 连接与资源：`max_connections`、`maxmemory`、`worker_connections`、`innodb_buffer_pool_size`。
- 严格模式与行为：MySQL `sql_mode`、PG `standard_conforming_strings`、`check_function_bodies`。
- TLS：协议版本与证书校验默认是否开启（自签证书常因此失败）。

核对方式统一为第 1 节的「生效配置」命令，避免在文档与实现之间猜。
