# 发版流程

维护者手册：如何用 GitHub Actions 发一个正式版本。

## 前置配置（一次性）

1. 仓库 Settings → Secrets and variables → Actions，新建 secret `GH_TOKEN`：
   - 用 fine-grained PAT，仓库范围选本仓库，权限勾 **Contents: read and write**
   - 必须是 PAT 而不是默认的 `GITHUB_TOKEN`：gh 创建 Release / 上传产物需要 PAT
2. 确认 `packages/protocol/src/diagnostics.ts` 里的 `RELEASES_URL` 指向正确的仓库（换组织/改名时要同步改，应用内「检查更新」也用它）

## 发一个版本

先写好 `changelog/<版本号>.md`，文件名不带 v。第一行写发布日期（YYYY-MM-DD），空一行后用二级标题和列表说明用户能感知的变化。可参考 [0.1.6](../changelog/0.1.6.md)。应用打包时内置历史记录，发布时 GitHub Release 使用同一份正文。应用内只展示文字和基础排版，链接和图片请勿作为唯一说明。

以 0.1.7 为例，先同步两个版本号，再将日志和版本号一起提交，最后打标签。

```bash
VERSION=0.1.7
npm version "$VERSION" --no-git-tag-version --workspaces=false
npm version "$VERSION" --no-git-tag-version --prefix apps/desktop --workspaces=false
git add package.json apps/desktop/package.json "changelog/$VERSION.md"
git commit -m "chore(release): v$VERSION"
git tag -a "v$VERSION" -m "v$VERSION"
git push github main "v$VERSION"
```

## CI 会做什么

推上 `v*` tag 后 `.github/workflows/release.yml` 触发，macOS 与 Windows 两个 runner 并行：

1. `bun install --frozen-lockfile`
2. `typecheck` + `test`（不过不发版）
3. 构建 DMG（macOS arm64）和 NSIS（Windows x64），两个平台都成功后由 publish 任务读取对应日志并上传安装包
4. 产物同时作为 workflow artifact 保留

## 失败排查

- **Release 没建出来**：九成是 `GH_TOKEN` 没配或权限不够，检查标签对应的日志和 publish 任务里的 gh 报错
- **只有半个平台的产物**：matrix 各平台独立，一个失败不影响另一个；看失败那台的日志
- **发完想撤版**：删掉 GitHub Release 与 tag，修完问题换新版本号重发（不要复用已发布的版本号）
