# Linux 平台参考（首批只探测，不执行安装）

`system_operation({ action: 'capabilities' })` 在 Linux 与其他未适配平台会返回 `platform`、可探测到的管理器信息以及 `unsupportedReason`。
**首批不执行安装或服务管理**：按本文件向用户说明现状并给手动建议，所有建议都标明**未执行**。

## 怎么处理

1. 先 `system_operation({ action: 'capabilities' })`，看 `platform`、`managers` 与 `unsupportedReason`。
2. **不要调用** `install` / `service-start` 去尝试执行；即使调用，首版也会返回 `unsupported` / `unavailable`（`INSTALL_UNAVAILABLE`）。
3. 只给**手动建议**：每条命令都写上适用发行版，并注明「未执行 / 需要你自行在终端运行」。
4. 如实说明「当前平台暂不支持自动安装」，**不要暗示已经尝试过执行**。

## 识别发行版（不确定就问，不要猜）

- 让用户提供 `cat /etc/os-release` 的 `ID` 与 `VERSION_ID`，或 `uname -a`。
- 不确定发行版时并列给出 Debian 系与 RHEL 系的命令，并标清适用发行版。
- 更完整的发行版对照见内置技能 `server-distro-commands` 的 `refs/distro-matrix.md`
  （用 `skill('server-distro-commands', 'refs/distro-matrix.md')` 读取）。

## 各发行版手动命令（仅作建议，**未执行**）

| 发行版 | 查是否已装 | 安装 | 服务 |
| --- | --- | --- | --- |
| Debian / Ubuntu | `dpkg -l <pkg>` | `sudo apt-get update && sudo apt-get install -y <pkg>` | `sudo systemctl start <svc>` |
| RHEL / Rocky / Alma / Fedora | `rpm -q <pkg>` | `sudo dnf install -y <pkg>` | `sudo systemctl start <svc>` |
| Alpine | `apk info -e <pkg>` | `sudo apk add <pkg>` | `sudo rc-service <svc> start` |
| Arch | `pacman -Q <pkg>` | `sudo pacman -S --noconfirm <pkg>` | `sudo systemctl start <svc>` |

- 命令里的 `sudo` 是给用户手动执行的建议；**模型不得代为执行、不得索取密码、不得提权**。
- 包名和常用服务名因发行版而异（如 Redis 在 Debian 是 `redis-server`，RHEL 是 `redis`，服务名 `redis-server` / `redis`）。拿不准就让用户先用 `apt search <关键词>` / `dnf search` / `apk search` / `pacman -Ss` 确认，不要猜包名。
- 服务还可能用 `systemctl status <svc>`、`journalctl -u <svc> -n 50` 或 `rc-service <svc> status` 查看，同样注明未执行。

## 边界

- apt、dnf、pacman、apk 等包管理器**留待后续独立适配**；本技能不调用它们，也不用 `bash` 代为安装或修改系统。
- 容器内通常没有 systemd（`systemctl` 会报 `System has not been booted with systemd`）：此时不要建议 `systemctl`，让用户按容器自己的方式处理。
- 用户要求安装时，可以说明：在 macOS / Windows 上可以走自动流程，Linux 上目前只能按上面的手动方式执行。
- 不因为平台未适配就编造「已安装」或「已启动」；所有状态以工具返回或用户提供的输出为准。
