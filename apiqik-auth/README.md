# @local/opencode-apiqik-auth

APIQIK（公司网关）的 OpenCode / Magpie provider 插件。

## 功能

- **控制台账号密码登录**（只用于本次登录，不保存密码）；**邮箱/手机验证码登录**在插件自带的本地登录页内完成：页面内嵌站点的人机验证（GeeTest 滑块 / Turnstile），获取并填入验证码后自动登录，不用去官网。
- 登录后自动复用本机为该账号创建的 `magpie-*` API Key；没有则新建一把，也可以登录时直接填已有 Key。
- **积分余额**：用控制台登录态读 `/api/console/wallet/balance`，以「Credits（积分）：已用 / 总量」窗口交给 magpie，由 magpie 自己显示百分比、进度条和历史曲线；access token 过期前 5 分钟自动续期（一次性 refresh token 在 magpie 的账号锁内轮换）。
- **多个账号**：magpie 按账号分别保存登录态，可同时登录多个 APIQIK 账号。
- **多把 Key**：卡片按钮「换一把 API Key」在本账号的 `magpie-*` Key 之间切换或新建；「在控制台管理 Key」打开控制台令牌页。也支持用「API Key」方式只添加 Key（只调用模型，不显示积分）。
- **模型目录**：内置模型快照 `models.json`（191 个网关模型，含 `kind`：chat / image / video / audio / embedding 等）作兜底；签入后用 Key 调网关 `/v1/models` 取实时列表，网关拒绝当前 Key 时自动换一把/新建一把再重试。媒体类模型标好输出模态（不会混进聊天列表）；思考类模型 effort 优先用 models.dev 的档位（如 deepseek-v4.1-flash-1214 为 low/high/max），没有则默认 `low/medium/high/xhigh/max`；context/output/是否支持图片也尽量从控制台目录或 models.dev 补齐。
- **更新模型快照**：`node scripts/update-models.mjs`（读控制台 `/api/public/models` × 网关 `/v1/models`，可选 `--models-dev <path>` 用 magpie 的 `~/.cache/magpie/models.json` 补 context/output/reasoning/image/efforts）。
- `provider id` 为 `apiqik`，与旧的「公司」自定义供应商（`test-apiqik-kratos-apiqik`）可同时存在、互不影响。

## 使用

1. 在 magpie 中添加本目录插件：`magpie plugin add ~/code/apiqik-auth`
2. 登录：`magpie plugin login apiqik`（或界面里给「APIQIK（公司）」登录）
3. 查看：`magpie quota apiqik --json`、`magpie provider show apiqik`
4. 退出：`magpie plugin logout apiqik`

## 配置

`package.json` 的 `magpie.options.consoleUrl` 可改控制台地址，默认 `https://test.apiqik-next-web.apiqik.com`；
也可用环境变量 `APIQIK_CONSOLE_URL` / `APIQIK_GATEWAY_URL` 覆盖（后者默认从控制台 `/api/public/site-settings` 的 `apiBaseUrl` 读取）。

## 数据

登录态保存在 magpie 的 `plugin-auth.json`（`apiqik` 账号键下）：access/refresh token、账号信息、当前 API Key 与其 id/名称。密码与验证码不落盘。

## 文档

- [`docs/apiqik-api.md`](docs/apiqik-api.md)：控制台与网关 API 实测笔记（登录、续期、余额、API Key、模型目录、错误串）。
- [`docs/magpie-plugin-notes.md`](docs/magpie-plugin-notes.md)：magpie 插件宿主机制笔记（auth/provider 钩子、模型、测试方法）。
- [`docs/STATUS.md`](docs/STATUS.md)：当前进度、待办与踩坑记录。
