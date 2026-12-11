# 发版流程

维护者手册：如何用 GitHub Actions 发一个正式版本。

## 前置配置（一次性）

1. 仓库 Settings → Secrets and variables → Actions，新建 secret `GH_TOKEN`：
   - 用 fine-grained PAT，仓库范围选本仓库，权限勾 **Contents: read and write**
   - 必须是 PAT 而不是默认的 `GITHUB_TOKEN`：electron-builder 创建 Release / 上传产物需要 PAT
2. 确认 `packages/protocol/src/diagnostics.ts` 里的 `RELEASES_URL` 指向正确的仓库（换组织/改名时要同步改，应用内「检查更新」也用它）

## 发一个版本

版本号存在两处：根 `package.json`（仓库元信息）和 `apps/desktop/package.json`（electron-builder
读它命名产物，应用内「检查更新」也用它比较）。两处必须一起升，否则 Release tag 和
安装包文件名对不上。

```bash
# 1. 同时升两个版本号（换成目标版本号）
npm version 0.1.2
npm version 0.1.2 --prefix apps/desktop

# 2. 推送两个远端（tag 必须推上去，CI 靠 tag 触发）
git push origin main --follow-tags
git push github main --follow-tags
```

或者一步到位的小脚本（可直接存成 `scripts/release.sh`）：

```bash
VERSION=0.1.2
npm version $VERSION && npm version $VERSION --prefix apps/desktop
git push origin main --follow-tags && git push github main --follow-tags
```

## CI 会做什么

推上 `v*` tag 后 `.github/workflows/release.yml` 触发，macOS 与 Windows 两个 runner 并行：

1. `bun install --frozen-lockfile`
2. `typecheck` + `test`（不过不发版）
3. `electron-builder --publish always`：构建 DMG（macOS arm64）/ NSIS（Windows x64），创建 GitHub Release 并上传产物
4. 产物同时作为 workflow artifact 保留

## 失败排查

- **Release 没建出来**：九成是 `GH_TOKEN` 没配或权限不够，看 Actions 日志里 electron-builder 的报错
- **只有半个平台的产物**：matrix 各平台独立，一个失败不影响另一个；看失败那台的日志
- **发完想撤版**：删掉 GitHub Release 与 tag，修完问题换新版本号重发（不要复用已发布的版本号）
