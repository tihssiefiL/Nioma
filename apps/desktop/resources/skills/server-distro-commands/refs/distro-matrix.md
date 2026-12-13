# 发行版对照表（稳定事实）

只放**变化很慢**的事实：命令、服务名、默认路径、默认端口。版本相关行为（某参数从哪个版本开始可用）不在这里，见 `middleware-version-config`。

所有条目都是**发行版默认值**：发行版打包、镜像裁剪、自定义安装都可能改动，落地前以目标机实际文件与 `systemctl cat` / `rc-service` 输出为准。

## 1. 包管理

| 操作 | Debian / Ubuntu | RHEL / Rocky / Alma / Fedora | Alpine | Arch |
| --- | --- | --- | --- | --- |
| 更新索引 | `apt-get update` | `dnf makecache`（RHEL 7 及更早用 `yum`） | `apk update` | `pacman -Sy` |
| 安装 | `apt-get install -y <pkg>` | `dnf install -y <pkg>` | `apk add --no-cache <pkg>` | `pacman -S --noconfirm <pkg>` |
| 搜索包名 | `apt-cache search <kw>` | `dnf search <kw>` | `apk search <kw>` | `pacman -Ss <kw>` |
| 已安装列表 | `dpkg -l \| grep <pkg>` | `rpm -qa \| grep <pkg>` | `apk info -e <pkg>` | `pacman -Q \| grep <pkg>` |
| 包内文件 | `dpkg -L <pkg>` | `rpm -ql <pkg>` | `apk info -L <pkg>` | `pacman -Ql <pkg>` |
| 卸载 | `apt-get remove --purge <pkg>` | `dnf remove <pkg>` | `apk del <pkg>` | `pacman -Rns <pkg>` |

包名可能不同（MySQL 在 Debian 系是 `default-mysql-server`，Rocky 是 `mysql-server`，Alpine 通常装 `mariadb`）。拿不准就先 `search`。

## 2. 服务与开机自启

| 操作 | systemd（Debian / RHEL / Arch / 多数 Alpine 镜像之外的发行版） | OpenRC（Alpine） |
| --- | --- | --- |
| 启动 | `systemctl start <svc>` | `rc-service <svc> start` |
| 开机自启 | `systemctl enable <svc>` | `rc-update add <svc> default` |
| 立即启动并自启 | `systemctl enable --now <svc>` | `rc-update add <svc> default && rc-service <svc> start` |
| 重载配置 | `systemctl reload <svc>` | `rc-service <svc> reload` |
| 状态 | `systemctl status <svc>` | `rc-service <svc> status` |
| 列出服务 | `systemctl list-units --type=service` | `rc-status` |

常见服务名差异：`mysql`（Debian 装 Oracle MySQL）/ `mariadb`（装 MariaDB 的 Debian 与 Alpine）/ `mysqld`（RHEL）、`postgresql` 与 `postgresql-<ver>`（RHEL 的版本化流带版本号）、`nginx`（一致）、`redis-server`（Debian）与 `redis`（RHEL、Alpine）。拿不准就 `systemctl list-unit-files | grep -i <关键词>` 或 `rc-status` 查真实名字。

容器里没有 init：`systemctl` 会报 “System has not been booted with systemd”。此时用前台进程或 `docker exec` 直接跑二进制。

## 3. 防火墙

| 发行版 | 默认工具 | 常用命令 |
| --- | --- | --- |
| Ubuntu | ufw | `ufw allow 80/tcp`、`ufw status verbose` |
| Debian | 默认无前端（nftables 底层） | `nft list ruleset`，或装 `ufw` 后同上 |
| RHEL 系 | firewalld | `firewall-cmd --add-service=http --permanent && firewall-cmd --reload` |
| Alpine | 默认不开防火墙 | 装 `awall` 或直接 `iptables` / `nft` |
| Arch | 无默认 | `nft` / `iptables` |

三条都要查：服务在听（`ss -ltnp`）、防火墙放行、云厂商安全组放行。只查前两项经常得出错误结论。

## 4. 日志

| 发行版 | 服务日志 | 系统日志 |
| --- | --- | --- |
| systemd 系 | `journalctl -u <svc> -n 100 --no-pager` | `journalctl -xe` |
| Debian / Ubuntu | 同上 | `/var/log/syslog` |
| RHEL 系 | 同上 | `/var/log/messages` |
| Alpine | `rc-service` 无统一日志，看应用自身或 `/var/log/messages` | `/var/log/messages` |

应用自身日志常见路径：nginx `/var/log/nginx/{access,error}.log`；MySQL `/var/log/mysql/error.log`（Debian）或 `/var/log/mysqld.log`（RHEL）；PostgreSQL 由 `log_directory` 决定，Debian 默认 `/var/log/postgresql/`；Redis 默认输出到 stdout，由 systemd 收进 journal。

## 5. 默认路径与默认用户

| 组件 | Debian / Ubuntu | RHEL 系 | Alpine |
| --- | --- | --- | --- |
| nginx 配置 | `/etc/nginx/nginx.conf`；站点 `sites-available/` + `sites-enabled/` 软链 | `/etc/nginx/nginx.conf`；`conf.d/*.conf` | `/etc/nginx/nginx.conf`；`http.d/*.conf` |
| nginx 运行用户 | `www-data` | `nginx` | `nginx` |
| MySQL / MariaDB 配置 | `/etc/mysql/my.cnf`（含 `conf.d/`、`mysql.conf.d/`） | `/etc/my.cnf`（含 `/etc/my.cnf.d/`） | `/etc/my.cnf.d/` |
| MySQL 数据目录 | `/var/lib/mysql` | `/var/lib/mysql` | `/var/lib/mysql` |
| PostgreSQL 配置 | `/etc/postgresql/<ver>/main/postgresql.conf`、同目录 `pg_hba.conf` | `$PGDATA` 内：基础包 `/var/lib/pgsql/data`，版本化流 `/var/lib/pgsql/<ver>/data` | 数据目录内（默认 `/var/lib/postgresql/data`） |
| PostgreSQL 数据目录 | `/var/lib/postgresql/<ver>/main` | `/var/lib/pgsql/data` 或 `/var/lib/pgsql/<ver>/data` | `/var/lib/postgresql/data` |
| Redis 配置 | `/etc/redis/redis.conf` | `/etc/redis/redis.conf` | `/etc/redis.conf` |
| Redis 数据目录 | `/var/lib/redis` | `/var/lib/redis` | `/var/lib/redis` |

配置项的**语义**在 Debian 与 RHEL 之间通常一致，但**落在哪个文件**经常不同（Debian 用 `conf.d` 拆分，RHEL 单文件为主）。改配置前先确认「这个发行版的守护进程实际读了哪个文件」，可以用 `systemctl cat <svc>` 看启动参数。

## 6. 默认端口

| 组件 | 端口 |
| --- | --- |
| nginx / http | 80、443 |
| MySQL / MariaDB | 3306 |
| PostgreSQL | 5432 |
| Redis | 6379 |
| Kafka | 9092（KRaft 与 ZooKeeper 模式都默认 9092；旧版 ZK 2181） |
| RabbitMQ | 5672（AMQP）、15672（管理界面） |
| Elasticsearch | 9200（HTTP）、9300（节点间） |

端口被占或不通时按顺序查：进程是否在听（`ss -ltnp`）→ 监听地址是 `127.0.0.1` 还是 `0.0.0.0` → 本机防火墙 → 云安全组。
