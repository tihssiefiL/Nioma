# Nioma

本地优先的桌面 Agent：项目 → 会话 → 对话 → 工具 → 改动 → 验收。Electron 单窗口，Agent 模式绑定项目并可读写文件/执行命令，Chat 模式纯对话。

## 技术栈

- 运行时：Electron 45（内置 Node 24），Agent 跑在独立 utilityProcess（Pi SDK 1.10）
- 构建：Vite 8 + electron-vite
- UI：React 19 + Jotai 3 + 原生 CSS 变量（`renderer/src/index.css`）
- 语言：TypeScript 5.9，`strict` + `noUncheckedIndexedAccess`
- 包管理：Bun workspaces（`apps/*`、`packages/*`）

## 目录

| 路径 | 职责 |
| --- | --- |
| `apps/desktop/src/main/` | Electron 主进程：`ipc/`、`services/`、`storage/`、`runtime/` |
| `apps/desktop/src/preload/index.ts` | 暴露 `window.nioma`，渲染进程唯一入口 |
| `apps/desktop/src/renderer/src/` | React UI：`components/`、`atoms/`、`lib/`、`ui/` |
| `apps/desktop/src/runtime/agent.ts` | Agent utilityProcess 入口 |
| `packages/protocol/src/` | IPC 通道与共享类型；错误码字典 `errors.ts` |
| `scripts/` | `smoke.ts`、`e2e.ts`、`cold-start.ts` 等验证脚本 |

`@nioma/protocol` 在 electron-vite 与 vitest 中都别名到 `packages/protocol/src`。

## 命令

```bash
bun install
bun run dev        # 启动桌面应用（开发态数据在 ~/.nioma-dev）
bun run dev:reset  # 模拟首次安装：备份并清空开发数据目录后启动 dev
bun run check      # 类型检查 + 单元测试 + 构建
bun run check:full # 常规检查 + Electron 冒烟
bun run typecheck  # tsc --noEmit
bun run test       # vitest run
bun run build      # electron-vite build
bun run smoke      # Electron 冒烟：启动 + IPC + 引导 + 快捷键 + 主题
bun run e2e        # 真实模型端到端（需已保存 Key）
bun run scripts/e2e-page.ts     # 页面能力五轮验收（工具/本地页/测试层/技能/触发）
bun run scripts/e2e-trigger.ts  # 技能触发词验收（用户原话是否命中技能）
bun run dist:mac   # 打包 macOS arm64 DMG（未签名）
```

开发态读写 `~/.nioma-dev`（`NIOMA_DEV=1`），正式安装读写 `~/.nioma`，两者互不影响。`bun run dev:reset` 默认把开发目录改名备份而非删除，加 `--purge` 才不留备份，目标是正式目录时必须加 `--force`。

## 验证

改完代码在本地跑 `bun run check`。改 Electron 主进程、preload 或 IPC 时直接跑 `bun run check:full`，无需重复执行常规检查。涉及真实模型链路再考虑 `e2e`。

GitHub 的 ci 工作流仅在 PR 或手动触发时运行。直接推送 main 前请确认本地检查通过。推送 v* 标签仍会触发跨平台构建与发布。

真实模型脚本的一次性准备（装过一次就够，浏览器缓存在 `~/Library/Caches/ms-playwright`）：

```bash
bunx playwright install chromium   # 页面测试用；headless 会复用已缓存的 shell
```

凭据取自 `~/.nioma-dev`（回退 `~/.nioma`），脚本自己建隔离 home 与临时项目，不碰真实数据。
所有验收脚本共用 `scripts/lib/e2e-harness.ts`，不要把启动/等待逻辑抄进新脚本。

## 边界

- 渲染进程不能直接使用 Node 或 Electron API，一律经 preload 的 `window.nioma` 与 `packages/protocol` 通道。
- 协议与错误码先于实现：新增能力先改 `packages/protocol`，`CODE: 中文说明` 一旦发布不随意改名。
- 文件工具只接受 `WorkspaceGrant` 内的路径；不要绕过授权。
- 设计与实施文档在仓库外的 `../Nioma-doc/`；README 是面向用户的功能清单。

## UI 组件约定

新增或修改界面控件时，使用 `apps/desktop/src/renderer/src/ui/` 的公共组件，不要直接使用浏览器原生控件。

- 禁止：原生 `<select>`、`<input type="checkbox">`、`<input type="radio">`、`window.confirm/alert/prompt`。
- 替代：`Select`（单选/多选/搜索/分组）、`Cascader`、`TreeSelect`、`Checkbox`/`CheckboxGroup`、`Radio`/`RadioGroup`、`confirm()`/`alert()`、`Modal`、`Drawer`、`notify`。
- 缺少所需组件时，先在 `ui/` 新增或扩展，再接入使用点；补齐键盘操作、焦点可见、`aria-*`、禁用态、暗/亮主题、测试与预览项。不要为了赶进度退回原生控件。
- 已知缺口（遇到时按上述流程补）：`Switch`、`Tooltip`、`Popover` 基础件、`Upload`、日期选择。
- 样式只复用 `index.css` 的主题变量；组件样式集中在 `ui/ui.css`，由 `main.tsx` 在 `index.css` 之后引入。
- 预览入口：设置 →「界面组件」（`components/UiKitPreview.tsx`）。
- 守卫测试：`renderer/src/no-native-controls.test.ts` 会扫描渲染层源码，发现原生控件即失败。
- 有意保留的自研实现：`ModelSelector`（渠道徽标与方向键）、`MentionPicker`（`@` 触发专用交互）、`InteractionOverlay`（审批倒计时与安全语义）。
- 确实不适合组件化的元素（仅用于触发文件选择的隐藏 `input`、非交互的语义元素）可以保留原生，但必须在代码旁注明原因。
