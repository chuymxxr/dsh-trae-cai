# 变更记录

本项目只通过 GitHub Release 分发。每次发布后在此登记；未发布的过程文档放在“未发布”一节，不伪造版本号或 Release 地址。

## 未发布

### 流程与文档补全（2026-12-31）

- 增加无本地 Git 的开发、Tabbit 提交和标签发布流程。
- 增加 `scripts/check-release.mjs` 发布前静态检查及完整测试入口。
- 修复自动发布说明中的安装包 URL：标签 `v0.1.1` 应对应文件 `dsh-trae-cai-0.1.1.tgz`，不能生成带额外 `v` 的文件名。
- 将自动发布改为单次创建 Release，同时写入校验和，避免依赖额外的 `gh release edit --notes-append`。
- 从 GitHub 固定提交 `9083503b9e664396054285844ef77cea8bf6d9ce` 恢复本地源码；恢复后完整测试 49/49 通过。
- 登记本地链接覆盖安装导致源码目录清空的事故与防复发规则。
- 本地发布检查结果：静态检查 54/54 通过、完整测试 49/49 通过；隔离试打包包含 27 个运行与文档文件，不包含 `test/` 和 `scripts/`。
- 已用 Tabbit 将流程补全提交至 `181a6f2b79ff7f8eb4af3df30e62d419c8274426` 并逐文件核对；本次没有创建新标签，因此未触发 Release Actions。

## 0.1.0 — 2026-12-29

- 首个 TRAE 企业版 / 个人版多账号 DSH 插件版本。
- 支持 PAT / OAuth、模型勾选、企业席位与个人积分展示，以及默认关闭的输入框账号切换标签。
- 标签：`v0.1.0`
- Release：https://github.com/chuymxxr/dsh-trae-cai/releases/tag/v0.1.0
- 安装包：https://github.com/chuymxxr/dsh-trae-cai/releases/download/v0.1.0/dsh-trae-cai-0.1.0.tgz
- 发布资产 SHA-256：`934d72270056b94b9036fc02c4022bba7cad10bdd820a175b49008dea258db6b`
- 后续文档提交 `3c188eb390547f61770b3281ac2b332ae99a99ac` 修正 GitHub-only 安装说明；`9083503b9e664396054285844ef77cea8bf6d9ce` 加入自动发布工作流。这些 `main` 分支后续提交不表示 v0.1.0 安装包随之改变。
- 2026-12-31 已用该 Release 链接完成一次安装并重启验证；安装前未先卸载本地链接，导致本地源码目录被清空，详见 `docs/incidents/2026-12-31-local-source-cleared.md`。
