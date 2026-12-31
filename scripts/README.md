# 发布前检查

不依赖 Git。检查当前源码中的版本、安装链接、Manifest、资源文件和敏感配置边界，并运行完整测试。

用法（PowerShell）：

```powershell
$node = 'C:\Users\huajuan\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe'
& $node scripts/check-release.mjs
```

指定即将发布的标签：

```powershell
& $node scripts/check-release.mjs --tag v0.1.1
```

只检查静态项目、不跑测试：

```powershell
& $node scripts/check-release.mjs --static-only
```

该脚本不能替代线上检查：提交后仍需检查 GitHub Actions、Release 资产和实际安装结果。
