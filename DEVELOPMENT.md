# 本地开发记录

## 项目与线上来源

- 包名：`dsh-trae-cai`
- GitHub：https://github.com/chuymxxr/dsh-trae-cai
- 默认分支：`main`
- 本地目录：`C:\Users\huajuan\Downloads\github\dsh-trae-cai`
- 当前源码版本：`0.1.0`
- 事故恢复基线：`9083503b9e664396054285844ef77cea8bf6d9ce`
- 流程补全同步基线：`181a6f2b79ff7f8eb4af3df30e62d419c8274426`

此目录在 2026-12-31 从上述提交的 GitHub ZIP 恢复，**不是 Git 克隆，没有 `.git` 元数据**。本项目明确采用“本地源码副本 + Tabbit 网页提交”的工作方式，不要求安装本地 Git。

本地记录以固定提交 SHA 和文件校验结果作为基线，不以 `git status` 判断改动。2026-12-31 已用 Tabbit 提交开发、发布、检查脚本、变更台账及事故记录，并逐文件核对线上内容。上述 `181a6f2` 是这批补全内容的同步提交；其后的基线说明更新不改变程序版本或 v0.1.0 安装包。

## 主要目录

- `lib/`：Host 端账号、凭据、OAuth、模型适配和额度逻辑。
- `client.js`：设置页与输入框相关 UI。
- `locale/`：中英文界面资源。
- `docs/`：插件详情及事故记录。
- `test/`：完整测试集；该目录不进入 Release 安装包。
- `scripts/`：发布前检查等开发工具，不进入 Release 安装包。
- `.github/workflows/release.yml`：标签触发的自动发布流程。

## 测试环境

本项目测试为纯 Node.js 测试，不需要安装第三方依赖。当前 Windows 机器的 `node` 不在 PATH 中，可以使用 DSH 自带 Node：

```powershell
$node = 'C:\Users\huajuan\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node test/run-all.mjs
```

如该路径随 DSH 版本变化，使用当前工作区运行时提供的 Node 路径，不要随意换用不相关的旧 Node。

## 开发检查

1. 开始修改前，确认源码目录和线上固定提交基线；本地副本不依赖 Git。
2. 修改代码后运行完整测试，不只测试改动涉及的单项。
3. 核对 `package.json` 的 `exports`、`files`、`engines.dsh` 和实际资源是否一致。
4. 不在源码、日志、截图和提交中写入 PAT、Token、密码、Cookie 或其他凭据。
5. 保留账号配置与凭据边界：非密钥设置位于 `$DSH_HOME/dsh-trae-multi.settings.json`，密钥位于 DSH 凭据库。
6. 发布前运行 `node scripts/check-release.mjs --tag v<版本号>`，检查版本、链接、资源和完整测试。

## 无 Git 的提交约定

1. 本地完成修改后，保留所有新文件，不用 ZIP 覆盖当前目录。
2. 用 Tabbit 打开 GitHub 对应文件的编辑页；新文件使用 **Add file → Create new file**。
3. 新文件名使用 `pressSequentially` 等真实键盘输入，不用单纯 `fill` 代替：GitHub 需要键盘事件来完成文件名及路径校验，提交按钮才可启用。
4. 提交前读取编辑器真实文档状态，与本地内容逐字符比对，不以 `innerText` 的行数作为唯一依据。
5. 已有文件逐个更新；新文件逐个创建。每次提交后记录 GitHub 返回的提交 SHA。
6. 所有改动提交后，重新读取线上文件并与本地校验；再在 `DEVELOPMENT.md` 更新线上基线。
7. 如果需要回滚，恢复已记录的固定提交 ZIP，不直接覆盖可能含未提交改动的目录。

## 安装测试的安全边界

**唯一源码目录不得直接作为本地链接安装源。**如需链接安装，先复制一份到单独测试目录，或使用隔离 Profile。

从本地链接切换到 Release 安装包时，必须：

1. 记录旧链接目标，确认源码已有提交或备份。
2. 在 DSH 中停用并卸载旧的本地链接安装。
3. 检查源码目录仍有完整内容。
4. 再安装 Release 包，并完全重启 DSH。
5. 验证插件加载、设置页和账号状态。

**禁止直接对本地链接安装执行覆盖安装。**pnpm 移除 Windows Junction 时可能递归清空其真实目标目录，详见 `docs/incidents/2026-12-31-local-source-cleared.md`。

## 恢复来源

恢复地址：

```text
https://codeload.github.com/chuymxxr/dsh-trae-cai/zip/9083503b9e664396054285844ef77cea8bf6d9ce
```

恢复结果：31 个文件（含 `.github/workflows/release.yml`）。恢复只还原线上已有内容，不包含事故发生时可能存在的未推送改动。
