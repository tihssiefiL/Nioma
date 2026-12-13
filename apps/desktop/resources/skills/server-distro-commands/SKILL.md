---
name: server-distro-commands
description: 同一件服务器操作在不同 Linux 发行版上的命令与路径对照：装软件、配开机自启、开防火墙、查日志。当用户说「在 CentOS 上怎么装」「Ubuntu 和 Alpine 的命令不一样」「服务怎么开机自启」「装完连不上是不是防火墙」时使用；不确定发行版就先确认再给命令。
category: 运维
tags: 运维,linux,发行版,包管理
---

# 发行版命令对照（server-distro-commands）

同一件事在不同发行版上是不同命令、不同路径、不同服务名。这个技能的目标是**先确定系统，再给命令**，而不是给一套「通常能用」的 Ubuntu 命令。

## 什么时候用

- 用户要在服务器上装软件、起服务、开端口、查日志，且没说清发行版。
- 用户明确说了发行版，但操作涉及路径、服务名或防火墙工具。
- 用户反馈「照文档做的，命令不存在 / 配置文件找不到 / 服务起不来」。
- 不适用：应用代码问题、容器内排障（那时该看 `middleware-version-config` 与容器本身的限制，容器里通常没有 systemd）。

## 先确认系统

三件事确认不到就别给单一答案：

1. **发行版**：`cat /etc/os-release`（`ID` 与 `VERSION_ID`）。要区分 Debian 系、RHEL 系（含 Rocky / Alma / Fedora）、Alpine、Arch。
2. **init 系统**：`ps -p 1 -o comm=`。`systemd` 与 `openrc`（Alpine）的服务命令完全不同。
3. **是否在容器里**：容器内一般没有 init，`systemctl` 会报「System has not been booted with systemd」。

读不到就让用户提供 `cat /etc/os-release` 的输出，或按最可能的两种发行版**并列**给出，并标注「需在目标机核对」。

## 步骤

1. **定位操作**：装包 / 起服务 / 开机自启 / 开端口 / 查日志 / 查包名。
2. **查对照**：读 `refs/distro-matrix.md`（包管理命令、服务名、默认路径、日志位置、防火墙工具）。需要时用 `skill('server-distro-commands', 'refs/distro-matrix.md')`。
3. **给命令块**：每个命令块前写清适用发行版，命令按「更新索引 → 安装 → 启用服务 → 验证」排序，不要只给一条安装命令就结束。
4. **标路径差异**：同一配置项在 Debian 与 RHEL 下常在不同目录（见资源文件），涉及改配置时必须写清目标路径。
5. **给验证命令**：`systemctl status <svc>`、`ss -ltnp`（端口）、`journalctl -u <svc> -n 50`。让用户能自己确认成功，而不是「应该好了」。
6. **需要执行时**：只有在具备 `bash` 的执行阶段才实际运行；分析阶段只输出命令与判断依据，不改机器。

## 输出要求

- 命令块用代码块，前面一行注明「适用于 …」，避免用户复制错版本。
- 包名不确定时写「先用 `apt search <关键词>`（或 `dnf search` / `apk search`）确认包名」，
  不要猜一个看起来合理的包名。
- 涉及删除、覆盖配置、重启生产服务时，先说明影响面与回滚方式。

## 注意

- 不要默认 Ubuntu。这是本技能存在的唯一原因。
- 发行版差异不只在命令：默认用户（`www-data` / `nginx`）、默认路径、默认服务名都可能不同。
- Alpine 用 `apk` 且默认 OpenRC，镜像里常没有 `bash`，脚本要按 `sh` 写。
- 版本相关行为（某参数从哪个版本开始可用）不属于本技能，交给 `middleware-version-config`。
