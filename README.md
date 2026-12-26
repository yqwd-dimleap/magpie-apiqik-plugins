# Magpie APIQIK Plugins

面向 [Magpie](https://github.com/opencode-ai) / OpenCode 的 **APIQIK 网关插件合集**，包含两个插件目录：

| 目录 | 包名 | 定位 | 推荐场景 |
| --- | --- | --- | --- |
| [`apiqik-auth/`](./apiqik-auth) | `@local/opencode-apiqik-auth` | **完整 Provider 插件**（推荐） | 直接接入 `apiqik` 供应商：支持控制台账号密码 / 邮箱手机验证码（内嵌人机验证）/ API Key 登录、自动创建与切换 `magpie-*` API Key、实时模型目录、原生积分余额窗口与自动续期。 |
| [`apiqik-credits/`](./apiqik-credits) | `apiqik-credits` | **轻量余额服务插件** | 在本机 `127.0.0.1:3496` 启动余额查询服务，为已有的自定义供应商（如 `test-apiqik-kratos-apiqik`）提供 `Balance URL` 积分显示（总积分 / 已用 / 剩余）。 |

> [!WARNING]
> **切勿对同一个 APIQIK 账号同时运行两个插件的登录刷新！**
> APIQIK 控制台的 `refreshToken` 为**一次性轮换**。如果同时让 `apiqik-auth` 和 `apiqik-credits` 刷新同一账号，后刷新的一方会触发 `401` 并导致登录态失效。
> 推荐只安装 `apiqik-auth`；如果仍保留旧的自定义供应商卡片，可让其直接读取 Magpie 网关的配额快照（见下方「进阶配置」）。

---

## 一、结合 Skill（AI Agent）一键安装与使用

你可以直接把本仓库地址发给支持 Skill / 命令执行的 AI 助手（如 Antigravity、Claude Code、Codex、OpenCode 等），让它按下面流程结合 `magpie` 自动完成安装与验证。

### 1. 给 AI 助手的快捷指令示例

> 请帮我从 `https://github.com/qingshan-dimleap-ai/magpie-apiqik-plugins` 安装 APIQIK 的 Magpie 插件（默认安装 `apiqik-auth`，如果需要给旧自定义供应商配余额再安装 `apiqik-credits`），并按仓库 README 中的 Skill 步骤完成 `magpie plugin add`、登录引导和 `magpie quota` 验证。

### 2. 可复用的 `SKILL.md` 模板

如果你想把安装和排障流程沉淀为团队或个人的 Agent Skill，可将以下内容保存为 `SKILL.md`（例如 `~/.agents/skills/magpie-apiqik/SKILL.md`）：

```markdown
---
name: magpie-apiqik
description: Install, configure, and troubleshoot APIQIK plugins (apiqik-auth and apiqik-credits) for Magpie.
---

# Magpie APIQIK Plugin Setup Skill

## 1. Prerequisites
- Verify `magpie` CLI is available (`which magpie && magpie plugin list`).
- Clone or update the plugin repository locally:
  ```sh
  git clone https://github.com/qingshan-dimleap-ai/magpie-apiqik-plugins.git ~/code/magpie-apiqik-plugins
  ```
  (If already cloned, run `git -C ~/code/magpie-apiqik-plugins pull`.)

## 2. Choose the Right Plugin (Do NOT refresh the same account in both!)
- **Default / Recommended**: `apiqik-auth` (full Magpie provider plugin with login, auto API key management, live models, and native Credits quota window).
- **Legacy custom provider balance only**: `apiqik-credits` (local `127.0.0.1:3496` HTTP balance endpoint).

## 3. Install & Verify `apiqik-auth`
1. Add the plugin to Magpie:
   ```sh
   magpie plugin add ~/code/magpie-apiqik-plugins/apiqik-auth
   ```
2. Sign in (interactive; supports console password, email/phone verification code with local GeeTest/Turnstile page, or API Key only):
   ```sh
   magpie plugin login apiqik
   ```
3. Verify provider, quota, and model connectivity:
   ```sh
   magpie provider show apiqik
   magpie quota apiqik --json
   ```

## 4. Install & Verify `apiqik-credits` (Only if NOT using `apiqik-auth` for the same account)
1. Add the plugin to Magpie:
   ```sh
   magpie plugin add ~/code/magpie-apiqik-plugins/apiqik-credits
   ```
2. Open the local login page once to obtain console tokens:
   ```sh
   open http://127.0.0.1:3496/
   ```
3. Bind the balance endpoint to your custom Magpie provider (replace `<provider-id>` as needed):
   ```sh
   magpie provider set test-apiqik-kratos-apiqik \
     balance=http://127.0.0.1:3496/balance \
     'balance.path=总积分: data.totalMicros / 1000000; 已用: data.usedMicros / 1000000; 剩余: data.leftMicros / 1000000'
   ```
4. Verify:
   ```sh
   magpie quota test-apiqik-kratos-apiqik --json
   ```

## 5. Troubleshooting Rules
- If console tokens frequently expire with `401`, check `magpie plugin list` to ensure `apiqik-auth` and `apiqik-credits` are NOT both active for the same APIQIK account.
- If using a non-default APIQIK environment, set `APIQIK_CONSOLE_URL` (and optionally `APIQIK_GATEWAY_URL`) or update `magpie.options.consoleUrl` in `apiqik-auth/package.json`.
- If a legacy custom provider needs to share quota display with `apiqik-auth` without consuming a second refresh token, point its `balance` to Magpie's built-in snapshot endpoint `http://127.0.0.1:3425/v1/magpie/quotas?kept=1`.
```

---

## 二、手动结合 Magpie 安装与使用

先将本仓库克隆到本地（例如 `~/code/magpie-apiqik-plugins`）：

```sh
git clone https://github.com/qingshan-dimleap-ai/magpie-apiqik-plugins.git ~/code/magpie-apiqik-plugins
```

### 插件 1：`apiqik-auth`（推荐，完整 Provider 插件）

提供完整的 `apiqik` 供应商能力，与旧自定义供应商（如 `test-apiqik-kratos-apiqik`）互不冲突。

#### 安装与登录

```sh
# 1. 添加插件到 Magpie
magpie plugin add ~/code/magpie-apiqik-plugins/apiqik-auth

# 2. 登录 APIQIK（或在 Magpie 界面中点击「APIQIK」登录）
#    支持：控制台账号密码 / 邮箱或手机验证码（本地登录页内嵌滑块验证）/ 仅 API Key
magpie plugin login apiqik
```

#### 日常使用与查看

```sh
# 查看积分额度（JSON 格式）
magpie quota apiqik --json

# 查看供应商详情与模型列表
magpie provider show apiqik

# 测试指定模型连通性
magpie provider test apiqik <model-id>

# 退出登录
magpie plugin logout apiqik
```

#### 主要特性

- **自动管理 API Key**：登录后自动复用本机 `magpie-*` Key，没有则自动新建；支持在 Magpie 卡片上点击「换一把 API Key」或「在控制台管理 Key」。
- **多账号支持**：Magpie 按账号隔离保存登录态，可同时登录多个 APIQIK 账号。
- **原生积分窗口**：自动读取 `/api/console/wallet/balance`，以 `Credits`（已用 / 总量）窗口交由 Magpie 原生展示进度条与历史曲线；`accessToken` 过期前 5 分钟自动在账号锁内安全续期。
- **模型目录**：优先调用网关 `/v1/models` 获取实时模型，内置 [`apiqik-auth/models.json`](./apiqik-auth/models.json) 兜底；网关 401 时自动换 Key 重试。

---

### 插件 2：`apiqik-credits`（独立本机余额服务）

如果你已经在 Magpie 中配置了自定义供应商（例如 `test-apiqik-kratos-apiqik`），只想给它接上控制台积分显示，可以单独使用本插件。

#### 安装与配置

```sh
# 1. 添加插件到 Magpie
magpie plugin add ~/code/magpie-apiqik-plugins/apiqik-credits

# 2. 在浏览器打开本机登录页，登录一次即可（不保存密码，仅保存令牌）
open http://127.0.0.1:3496/

# 3. 为自定义供应商绑定余额来源
magpie provider set test-apiqik-kratos-apiqik \
  balance=http://127.0.0.1:3496/balance \
  'balance.path=总积分: data.totalMicros / 1000000; 已用: data.usedMicros / 1000000; 剩余: data.leftMicros / 1000000'

# 4. 查看余额结果
magpie quota test-apiqik-kratos-apiqik --json
```

#### 提供的本机接口（`127.0.0.1:3496`）

- `GET /`：控制台登录页
- `GET /balance`：供 Magpie `Balance URL` 调用的 JSON 余额接口
- `GET /apiqik-credits/status`：当前登录状态与积分读数
- `POST /api/login` / `POST /api/logout`：登录与登出

---

## 三、进阶：旧自定义供应商复用 `apiqik-auth` 额度（单 Token 方案）

如果同时保留了 `apiqik` 插件卡片和旧自定义供应商（`test-apiqik-kratos-apiqik`），可以停用 `apiqik-credits`，让旧供应商直接读取 Magpie 网关自带的配额快照接口（`kept=1` 不会额外触发刷新，彻底避免 `refreshToken` 冲突）：

```sh
magpie provider set test-apiqik-kratos-apiqik \
  balance='http://127.0.0.1:3425/v1/magpie/quotas?kept=1' \
  'balance.path=总积分: max(data[provider=apiqik].windows.0.limit); 剩余: max(data[provider=apiqik].windows.0.limit) - max(data[provider=apiqik].windows.0.amount); 已用: max(data[provider=apiqik].windows.0.amount)'
```

---

## 四、环境变量与配置

| 变量名 | 适用插件 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `APIQIK_CONSOLE_URL` | 两者 | `https://test.apiqik-next-web.apiqik.com` | APIQIK 控制台地址（也可在 `apiqik-auth/package.json` 的 `magpie.options.consoleUrl` 中配置） |
| `APIQIK_GATEWAY_URL` | `apiqik-auth` | 自动从控制台 `/api/public/site-settings` 读取 | 手动覆盖 APIQIK 网关地址 |
| `APIQIK_CREDITS_PORT` | `apiqik-credits` | `3496` | 本机余额服务监听端口 |

## 五、数据存储与安全

- `apiqik-auth`：登录态（access/refresh token、账号信息、当前 API Key）保存在 Magpie 的 `~/.config/magpie/plugin-auth.json`；**密码与验证码不落盘**。
- `apiqik-credits`：令牌保存在 `~/.config/magpie/apiqik-credits.json`（权限 `0600`），仅监听 `127.0.0.1` 回环地址；**密码不落盘**。

## 六、更多文档

- [`apiqik-auth/README.md`](./apiqik-auth/README.md) — `apiqik-auth` 插件说明
- [`apiqik-auth/docs/apiqik-api.md`](./apiqik-auth/docs/apiqik-api.md) — 控制台与网关 API 实测笔记
- [`apiqik-auth/docs/magpie-plugin-notes.md`](./apiqik-auth/docs/magpie-plugin-notes.md) — Magpie 插件宿主机制笔记
- [`apiqik-auth/docs/STATUS.md`](./apiqik-auth/docs/STATUS.md) — 开发进度与踩坑记录
- [`apiqik-credits/README.md`](./apiqik-credits/README.md) — `apiqik-credits` 插件说明
