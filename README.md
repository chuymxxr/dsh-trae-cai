# dsh-trae-cai（TRAE 多账号模型与额度）

独立的 TRAE 企业版 / 个人版多账号 DeepSeek Harness（DSH）插件包，支持 DSH `0.4.0-rc.1` 及以上的 0.4.x 版本（已在 `0.4.0-rc.1` 验证）。

- **包名**：`dsh-trae-cai`
- **模型路由前缀**：`trae-multi-<key>`（每个账号一个独立分组）
- **设置页入口**：「设置 → TRAE 多账号」

## 功能说明

1. **多账号独立配置**
   - 支持添加企业版或个人版账号，每个账号拥有独立的 `accountId`、模型分组 `trae-multi-<key>`、凭据引用和模型勾选集合。
   - 保存 PAT 后自动从上游读取账号用户名作为默认显示名（也可手动自定义名称）；停用或删除账号会立即注销对应的模型路由。

2. **两种模型登录方式（PAT / 浏览器 OAuth）**
   - **PAT**：在账号卡片粘贴 PAT（或直接粘贴未过期的 Cloud-IDE JWT），点击「保存并验证」即可拉取模型列表。
   - **一键浏览器授权登录（OAuth）**：使用 PKCE S256 授权，在 `127.0.0.1` 临时回环地址（每次授权使用独立的随机回调路径）接收回调，令牌与 refresh token 直接保存在 DSH 官方凭据库（`ctx.credentials`），刷新令牌时通过 `modifyRecord` 原子轮换。
   - **安全边界**：OAuth 回调中的 `host` 参数以及令牌兑换、刷新、模型调用、目录拉取、积分查询、控制台登录的目标地址均强制校验为 TRAE 官方 HTTPS 域名（`*.trae.cn`、`trae-api-cn.mchost.guru`），非官方域名一律拒绝发送凭据。不支持将凭据发送到自填的私有化地址。

3. **企业席位余额与个人积分查询（凭据分工）**
   - **企业控制台邮箱 + 密码仅用于查询企业席位余额**：换取控制台 Cookie `X-Cloudide-Tob-Session`（会话被拒返回 `30011` 时自动重登并重试一次），**不能单独用来调用模型**。
   - **企业账号卡片**：展示企业席位的总额、已用、剩余金额、周期重置时间与按模型用量 Top，以及缺失金额明细提示；席位余额来自模型账号本人与控制台身份一致时才会展示（不一致时会明确提示“席位归属不一致”并拦截展示）。
   - **个人账号卡片**：展示模型登录态对应的个人积分读数。
   - 后端计算时企业席位、按量额度与个人积分包分开处理、互不相加；界面主要展示各账号的主账本（企业席位或个人积分）。

4. **模型勾选管理**
   - 模型列表支持搜索、全选、清空与推荐勾选。
   - `listModels(provider)` 只返回该账号已勾选的模型；勾选变更会即时触发 `llm/models-updated` 刷新模型选择器。
   - 如果当前会话选中的模型被取消勾选，输入框标签（若已开启）会有提示，不会静默切换到其他账号。

5. **可选的输入框账号切换标签（默认关闭）**
   - 设置页「输入框显示设置」总开关 `showComposerWidget` **默认关闭**。
   - 开启后可控制：显示账号名、显示余额、显示重置日期，以及位置（输入框右侧 `inputRight` 或输入框下方 `composerDock`）。
   - **只在当前会话选中的模型属于本插件（`trae-multi-*`）时渲染**；选中其他供应商的模型时不显示任何内容。
   - 点击标签可在弹窗中切换当前会话到任意已配置账号或其下的具体模型（通过 DSH 官方 `modelDirectory.select`），也可查看席位明细或跳转本插件设置页。

6. **不修改 profile 的 `cordis.patch.yml`，也不改动其他插件**
   - 本插件的 bundle patch（`cordis.patch.yml`）只插入自己的 `id: trae-multi` 一行，引用包名 `dsh-trae-cai`。
   - 非密钥配置保存在 `$DSH_HOME/dsh-trae-multi.settings.json`（原子写入；若文件损坏会备份为 `.bak` 并在设置页提示），密钥保存在 DSH 官方 `ctx.credentials` 中。
   - 插件不覆盖其他插件的界面插槽，也不读取或借用其他插件的凭据引用。

## 安装方式

在 DSH「插件」页面点击「添加插件」，选择以下任意一种来源：

- **Release 安装包链接（推荐，无需 git）**：直接粘贴以下链接即可安装：
  `https://github.com/chuymxxr/dsh-trae-cai/releases/download/v0.1.0/dsh-trae-cai-0.1.0.tgz`
- **本地目录 / 打包文件**：选择本项目的目录，或 `npm pack` 后生成的 `dsh-trae-cai-<version>.tgz`。
- **Git 仓库**：`git+https://github.com/chuymxxr/dsh-trae-cai.git`（需 `git` 可用）。

> 如果旧版是从本地目录链接安装的，请先在 DSH 中停用并卸载旧版、确认源码已有备份且目录仍完整，再安装 Release 包；不要直接覆盖链接安装。账号配置与凭据通常不会因更换安装包而清除。

安装完成后重启 DSH 生效。

> 本插件未发布到 npm，请勿使用 `npm install dsh-trae-cai` 或在「添加插件」中填写包名安装。

#### 安装失败排查

- **`ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION`**：这是 DSH 配置目录里**其他已安装插件**的锁文件校验失败，与本插件无关（安装任何插件时都会先校验整个锁文件）。请查看报错中列出的包名，按 DSH / pnpm 的提示处理该包后重试。
- **下载链接超时或无法访问 GitHub**：请改用「本地目录 / 打包文件」方式，手动下载 Release 中的 `dsh-trae-cai-<version>.tgz` 后安装。
- **提示 DSH 版本不满足**：本插件要求 DSH `0.4.0-rc.1` 及以上的 0.4.x 版本。

## 开发与发布

以下文档和检查脚本位于源码仓库；安装插件不需要执行开发检查。

- 本地开发与测试：见 `DEVELOPMENT.md`。
- 发布流程：见 `RELEASE.md`（不要求本地 Git，可用 Tabbit 在 GitHub 网页提交并创建标签）。
- 发布前检查：运行 `node scripts/check-release.mjs --tag v<版本号>`。
- 版本记录：见 `CHANGELOG.md`。
- 事故复盘：见 `docs/incidents/`。

## 合规与风险提示

本插件通过 TRAE 客户端 / 控制台的上游接口调用模型和读取用量。此类用法可能不符合 TRAE 的服务条款，存在账号被风控、限流或限制使用的风险，请自行评估并承担使用风险。

所有凭据仅发送给 TRAE 官方 HTTPS 域名（如 `api.enterprise.trae.cn`、`console.enterprise.trae.cn`、`api.trae.cn`、`www.trae.cn`、`trae-api-cn.mchost.guru`），不会发送给任何第三方服务器；界面、HTTP 状态响应与日志消息均对密钥做脱敏处理。

## 第三方代码与许可

本项目采用 MIT License（见 `LICENSE` 文件）：

- `llm_raw_chat` 协议序列化、SSE 解析与 PAT 换取令牌参数源自 MIT 许可的 `dsh-trae-pat-pool`（Copyright (c) 2026 Luckyre，https://github.com/Luckyre/dsh-trae-pat-pool），已移除其多 PAT 号池轮转、跨席位切换与上报逻辑。
- OAuth 回调字段格式与 `llm_utils_chat` / `get_detail_param` 协议参数参考自 MIT 许可的 `JsonLing/trae-cn-provider`（https://github.com/JsonLing/trae-cn-provider，Copyright (c) 2026 trae-cn-provider contributors）。

完整许可与第三方声明见 `THIRD_PARTY_NOTICES.md` 和 `LICENSE`。
