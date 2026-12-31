# 发布流程

本项目**只通过 GitHub Release 分发，不发布到 npm**。上传到 `main` 只更新源码，不会更新已有 Release 的 `.tgz` 安装包。

每次发布必须创建一个新版本号和同名标签。以下示例使用 `0.1.1`，实际发布时替换为新版本。

本项目**不要求本地 Git**：源码和文档用 Tabbit 在 GitHub 网页提交，标签也在网页创建。不要执行本文未要求的 Git 命令。

## 一、发布前

- [ ] 确认本地源码副本对应的线上固定提交，检查本地改动和新增文件是否均已登记。
- [ ] 先更新 `package.json` 的 `version` 和 README 安装链接，再运行发布前检查（含完整测试）：

  ```powershell
  $node = 'C:\Users\huajuan\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
  & $node scripts/check-release.mjs --tag v0.1.1
  ```

- [ ] 更新变更说明；如涉及兼容性，核对 `engines.dsh`。
- [ ] 检查将提交的文件，确认没有 PAT、Token、密码、Cookie 或个人配置。
- [ ] 在 `CHANGELOG.md` 填写新版本条目。
- [ ] 用 Tabbit 将源码和文档提交到 `main`，已有文件用编辑页，新文件用 Create new file。
- [ ] 提交后重新读取线上文件，核对内容和提交 SHA。

### Tabbit 网页提交注意

- GitHub 使用 CodeMirror 编辑器；粘贴后以编辑器文档状态校验，不用显示行数猜测内容。
- 新文件名用真实键盘逐字输入（如 Tabbit 的 `pressSequentially`），确认提交按钮已启用；单纯 `fill` 可能不会触发 GitHub 的文件名校验。
- 文件名输入 `.github/workflows/release.yml` 这类路径时，确认面包屑目录正确，再提交。
- 提交按钮点击后如页面跳转到目录而不是文件页，不据此判断失败；用 GitHub 只读接口或仓库页面确认是否已提交，避免重复提交。
- 工作流文件需要 GitHub 账号具有 `workflow` 权限。

## 二、推送版本标签

标签必须以 `v` 开头，并与 `package.json` 完全一致。用 Tabbit 打开：

```text
https://github.com/chuymxxr/dsh-trae-cai/releases/new
```

1. 在 **Choose a tag** 输入 `v0.1.1`，选择 **Create new tag: v0.1.1 on publish**。
2. Target 选择 `main`，确认它是刚提交源码后的目标提交。
3. Release title 填 `dsh-trae-cai 0.1.1`。
4. 发布说明写变更摘要；安装链接和 SHA-256 由工作流生成，不手工猜安装包校验值。
5. 点击 **Publish release**。初始 Release 可先不包含 `.tgz`，标签推送会触发工作流上传资产。

也可以在仓库 **Tags → Create release** 为已有标签补建 Release；不要重复创建同名标签。

`.github/workflows/release.yml` 会依次执行：

1. 校验标签与 `package.json` 版本一致。
2. 运行 `node scripts/check-release.mjs --tag <标签>`（包含完整测试）。
3. 执行 `npm pack`，核对安装包文件名没有额外的 `v` 前缀。
4. 计算安装包 SHA-256。
5. 创建或更新同名 Release，上传 `.tgz`，并在同一次发布说明写入安装链接和校验值。

**注意：该工作流于 2026-12-31 加入，但截至本记录创建时尚未实际执行过。第一次使用必须检查 Actions，不得假定自动发布一定成功。**

普通 `main` 分支提交不会触发该工作流；只有新标签才会触发。不能用“Actions 没有运行记录”判断工作流失效。

## 三、检查线上发布

- [ ] 打开仓库 **Actions**，确认本次标签触发的 `Release` 工作流成功。
- [ ] 打开 **Releases**，确认新版本不是草稿，且安装包已上传。
- [ ] 检查安装包文件名与版本一致，例如 `dsh-trae-cai-0.1.1.tgz`。
- [ ] 检查 Release 说明中的安装链接、DSH 版本要求和 SHA-256。
- [ ] 必要时下载安装包，核对文件列表与 SHA-256。

新链接格式：

```text
https://github.com/chuymxxr/dsh-trae-cai/releases/download/v0.1.1/dsh-trae-cai-0.1.1.tgz
```

如果 Actions 失败，先修复并重新发布；不要把旧版本链接交给用户冒充新版本。

## 四、安装验证

在 DSH 的 **插件 → 添加插件** 中粘贴新 Release 的 `.tgz` 地址。

如果机器上已经安装同一插件：

1. 先确认旧安装来源；本地链接、Release 包和 registry 包分别记录。
2. **如果旧安装是指向源码目录的 Junction / Symbolic Link，不得直接覆盖安装。**
3. 先提交或备份源码，在 DSH 中停用并卸载旧安装。
4. 检查原源码目录仍完整，再安装新 Release 包。
5. 完全退出并重启 DSH，确认没有旧路径缓存错误。
6. 打开 **设置 → TRAE 多账号**，检查插件加载、模型目录和账号状态。

### 为什么必须重启

运行中的 DSH 可能仍缓存旧包路径。即使磁盘上的包已经替换，界面仍可能读取旧位置并报 `ENOENT`。重启后确认真实加载来源，不能只看安装命令成功。

### 账号数据处理

- 卸载或更换安装包通常不会清除本机账号配置与 DSH 凭据。
- 如需测试“全新安装”，先在插件设置页删除账号，让插件清理其自有凭据，再卸载插件。
- 不要为了清理账号而直接删除设置 JSON；这样可能遗留凭据。

## 五、发布后登记

- [ ] 在 README / 变更记录中登记版本、提交号、标签和 Release 地址。
- [ ] 在 `CHANGELOG.md` 填写 Actions 运行结果、安装验证结果和最终提交号。
- [ ] 若修复了线上问题，补充原因、影响范围和验证结果。
- [ ] 将本地文档改动提交并推送，避免本地流程与线上再次脱节。
- [ ] 父目录 `C:\Users\huajuan\Downloads\github\README.md` 仅在项目索引或公共规则变化时更新。

## 回滚原则

- 不修改或复用已经发布的标签和安装包；需要修正时发布更新的版本。
- 用户需要回到旧版时，先停用当前插件，再安装指定的旧 Release 包并重启。
- 从本地链接切换到 Release 或反向切换时，均先备份并卸载，不允许直接覆盖链接安装。
- 账号配置和凭据与插件包分离，回滚程序不等同于回滚账号数据。
