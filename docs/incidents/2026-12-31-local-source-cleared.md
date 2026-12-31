# 2026-12-31：线上安装覆盖本地链接导致源码目录被清空

## 摘要

在 DSH 中直接用 GitHub Release 安装包覆盖一个指向本地源码目录的 pnpm 链接安装时，pnpm 移除旧 Junction 的过程中清空了链接目标的内容，留下空的源码目录。

这不是用户执行的清理，也不是用户授权的操作。直接覆盖安装而没有先卸载、备份，是本次事故的直接操作原因。

## 影响

受影响目录：

```text
C:\Users\huajuan\Downloads\github\dsh-trae-cai
```

`lib/`、`test/`、`.github/`、`.gitignore`、源码和文档等内容被清空，但外层目录仍存在。该目录原本没有 `.git` 元数据，回收站中也没有找到对应项目文件。

线上 GitHub 仓库未受影响，已推送的完整源码仍在。事故发生时是否还有未推送的本地改动无法从现有记录确定，因此只能保证恢复线上提交，不能保证恢复未推送改动。

## 时间线（Asia/Shanghai）

| 时间 | 事件与证据 |
| --- | --- |
| 09:01:16 | 成功读取本地 README 和 release workflow，证明当时文件仍存在。 |
| 09:06:38 | 调用 `plugin_manager install_bundle`，目标为 v0.1.0 的 GitHub Release `.tgz`。 |
| 09:06:45–47 | pnpm 替换本地链接依赖，写入配置、锁文件和安装日志。 |
| 09:06:46 | 源码目录的 `LastWriteTime` 更新，这是最后一次直接子项变更时间。 |
| 09:08:03 | 检查发现源码目录已经为空。 |

现有证据不能把每个文件的精确删除时间逐一还原，因此清理时间记录为 **09:06:46 左右，位于 09:06:38–09:06:50 的安装窗口内**。

## 技术原因

旧安装状态：

```text
C:\Users\huajuan\.dsh\profiles\desktop\node_modules\dsh-trae-cai
  → Junction → C:\Users\huajuan\Downloads\github\dsh-trae-cai
```

pnpm `11.28.5` 在移除旧依赖时进入 `removeDirectDependency()`，Windows 分支使用 `removeOnWin()`，随后通过 `@zkochan/rimraf` 调用：

```js
fs.promises.rm(path, { recursive: true, force: true, maxRetries: 3 })
```

在隔离临时目录中使用同样的 Node/Junction 删除方式验证，得到：

- Junction 被删除；
- Junction 指向的真实目录仍存在；
- 真实目录的内容被清空。

该结果与事故现场完全一致。临时验证目录已在验证后清理，没有使用项目目录做实验。

## 恢复

2026-12-31 从以下固定提交恢复源码：

```text
commit: 9083503b9e664396054285844ef77cea8bf6d9ce
branch: main
```

恢复地址：

```text
https://codeload.github.com/chuymxxr/dsh-trae-cai/zip/9083503b9e664396054285844ef77cea8bf6d9ce
```

恢复 31 个文件，包括完整 `test/`。恢复的是源码 ZIP，而不是不包含测试目录的 Release 安装包。

恢复后的目录没有 `.git` 元数据；本项目后续明确采用本地源码副本配合 Tabbit 网页提交，不要求本地 Git。恢复后新增的 `DEVELOPMENT.md`、`RELEASE.md`、本事故记录及后续流程补全已通过 Tabbit 提交至 `181a6f2b79ff7f8eb4af3df30e62d419c8274426`，并逐文件核对线上内容。

## 已确认的其他结论

- Release 安装包自身包含完整 `locale/` 资源；安装后的 `ENOENT ... Downloads\github\dsh-trae-cai\locale` 是运行中 DSH 仍使用旧路径所致。
- 用户完全重启 DSH 后，该错误消失。
- 线上安装不会自动清除本机已有账号设置和 DSH 凭据，所以重新安装后仍可能直接看到此前账号。

## 防止复发

1. **先卸载，再换安装来源。**禁止直接覆盖指向源码目录的本地链接安装。
2. 安装、升级、卸载前提交或备份源码，并记录链接的真实目标。
3. 不用唯一源码副本做链接安装；使用单独副本或隔离 Profile。
4. 不对指向源码的 Junction / Symbolic Link 执行递归删除。
5. 安装后完全重启 DSH，验证实际加载路径，而不是只看 pnpm 的成功输出。
6. 在 `DEVELOPMENT.md` 和 `RELEASE.md` 中长期保留该规则，不依赖聊天记录。
