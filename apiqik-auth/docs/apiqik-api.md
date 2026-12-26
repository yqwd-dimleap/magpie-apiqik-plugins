# APIQIK 控制台与网关 API 研究笔记

> 对象：公司测试环境（2026-12-24/25 实测）
> 控制台 `https://test.apiqik-next-web.apiqik.com`，网关 `https://test.apiqik-kratos.apiqik.com`
> 结论先行：**积分余额只能用控制台登录态查；模型调用用 `sk-` API Key；两者是两套凭证。**

## 1. 两套凭证

| 凭证 | 用途 | 获取方式 | 有效期 |
| --- | --- | --- | --- |
| 控制台 `accessToken` / `refreshToken`（JWT） | 读余额、账号资料、管理 API Key | 账号密码 / 验证码登录 | access 约 30 分钟（`exp-iat=1800s`）；refresh 约 180 天 |
| 账号 API Key（`sk-...`） | 调网关 `/v1/models`、`/v1/chat/completions` 等 | 控制台令牌页创建 / `/api/me/apikeys` | 看 Key 的 `expiresAt`（创建时约 30~37 天） |

- 网关 `sk-` Key **查不了余额**（`/api/console/wallet/balance` 只认控制台 JWT）。
- 浏览器控制台同一页面会同时用到两者：页面请求带 `Authorization: Bearer <accessToken>`，以及会话标识头 `X-Page-Path: <当前路由>`。
- 请求示例头：`X-Page-Path` 按页面路由变化（登录页 `/auth/login`、钱包 `/console/wallet`，控制台其它页用 `/console/token` 等也可以）。

## 2. 登录与续期（控制台）

### 2.1 账号密码登录

```http
POST /api/account/login
Content-Type: application/json
X-Page-Path: /auth/login

{
  "username": "<用户名或邮箱>",
  "password": "<密码>",
  "portal": "console",
  "rememberMe": true,
  "accountType": 1
}
```

成功（HTTP 200）：

```json
{
  "success": true,
  "data": {
    "auth": {
      "accessToken": "<JWT>",
      "refreshToken": "<JWT>",
      "expiresAt": "2026-12-25T00:23:11.476Z",
      "tokenType": "Bearer"
    }
  }
}
```

失败（HTTP 401）：

```json
{ "success": false, "message": "invalid credential", "reason": "UNAUTHORIZED", "code": 401 }
```

- `accountType`：`1` 普通用户，`4` 企业管理员，`5` 企业成员。`portal` 固定 `"console"`，`rememberMe: true` 会拿长有效期 refresh。
- **密码只用于这一次登录，不落盘。**

### 2.2 验证码登录

```http
POST /api/account/login/code
Content-Type: application/json
X-Page-Path: /auth/login

{ "target": "<邮箱或手机号>", "type": "email|phone", "code": "123456", "accountType": 1 }
```

返回同 2.1 `data.auth`。`type` 由 `target` 是否含 `@` 判断。

### 2.3 发送验证码

```http
POST /api/account/verification/send
X-Page-Path: /auth/login

{ "target": "<邮箱或手机号>", "type": "email|phone", "locale": "zh-CN", "accountType": 1,
  "captchaToken": "<人机验证 token>" }
```

- **必须带 `captchaToken`**，否则 400：`reason: HUMAN_VERIFICATION_REQUIRED` / `human verification is required`。
- 站点人机验证配置来自 `GET /api/public/site-settings`：`captchaEnabled: true`、`captchaProvider: "geetest"`（GeeTest v4 滑块）+ `geetestCaptchaId`；另有 `turnstileCaptchaSiteKey`、阿里云验证码字段。控制台前端的做法：
  1. 加载 `https://static.geetest.com/v4/gt4.js`，`initGeetest4({captchaId, product:"bind", language:"zh"}, cb)`；
  2. 回调里 `cap.onSuccess` → `cap.getValidate()` → `JSON.stringify({lot_number, captcha_output, pass_token, gen_time})`；
  3. 把这个 JSON 串作为 `captchaToken` 提交。
- 验证码本身仍需发送到用户邮箱/手机，插件无法无交互完成；因此插件内提供了本机临时页（`http://127.0.0.1:<随机端口>`）：在页里完成滑块、发码、填码，再调用插件登录。页面 token 用一次性 `k` 查询参数，只绑 127.0.0.1，9 分钟后自动关闭。

### 2.4 续期（重要：refresh 一次性轮换）

```http
POST /api/account/token/refresh
Content-Type: application/json

{ "refresh_token": "<上次的 refreshToken>" }
```

成功返回新的 `data.auth`（新的 access + **新的 refresh**）。**旧 refresh 立即失效**（再调返回 401 `invalid refresh token`）。

因此：

- 任何时候只能有一个进程拿着同一个 refresh 去换，否则后者会把前者的路堵死。
- magpie 宿主已经为插件账号加了跨进程锁 `client.auth.lock({path:{id}}, fn)`，fn 里拿到的是文件里最新的登录态；插件续期时必须在这把锁里「重读最新状态 → 有必要才换 → 存回」。
- 旧方案（`~/code/apiqik-credits` 小服务）是自己用文件锁 `apiqik-credits.lock` + `apiqik-credits.json`；它和新插件同时在跑时**会互相消耗对方的 refresh**，切换前要停掉旧服务。

### 2.5 其它相关接口

| 接口 | 说明 |
| --- | --- |
| `POST /api/account/auth/exchange` | 控制台登录态换会话，未深入 |
| `POST /api/account/verification/send` | 见 2.3；另有 `sendEmailVerificationCode` 走同一接口 |
| `PUT /api/account/profile` | 改资料（前端用） |
| `POST /api/account/password/change`、`/account/password/reset` | 改/重置密码（前端用） |

## 3. 账号与余额

### 3.1 资料

```http
GET /api/account/profile
Authorization: Bearer <accessToken>
```

```json
{ "success": true, "data": { "user": {
  "userId": "2133453366171275264", "username": "qingshanpan", "email": "qingshanpan@dimleap.ai",
  "createdAt": "2026-12-17T06:44:54.829Z", "accountType": 1, "locale": "en", "timezone": "Asia/Shanghai",
  "realnameStatus": "unverified", "hasPassword": true
} } }
```

### 3.2 钱包余额

```http
GET /api/console/wallet/balance
Authorization: Bearer <accessToken>
X-Page-Path: /console/wallet
```

```json
{ "success": true, "data": { "wallet": {
  "id": "2133453370977951744", "userId": "2133453366171275264",
  "balanceMicros": "771215811", "consumedMicros": "729143288",
  "currency": "CRD", "createdAt": "2026-12-17T06:44:55.945Z"
} } }
```

- 单位：`1e-6 积分`（Micros 是字符串，用 BigInt 相加避免精度问题）。
- **总积分 = `balanceMicros`（剩余）+ `consumedMicros`（已用）**；卡片文案：「总积分 X · 已用 Y · 剩余 Z」。
- 观测值示例：总 1501、剩余 771.21、已用 729.79。
- 其它相关：`GET /api/console/wallet/ledger`（流水）、`GET /api/console/dashboard/summary`、`GET /api/console/usage/logs` / `/logs/count`（用量日志）。

## 4. API Key 管理

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/me/apikeys` | 列表：`data.apikeys[]` |
| POST | `/api/me/apikeys` `{name}` | 新建，返回 `data.apikey` 和 `data.plaintextKey`（**明文只这一次**；之后靠下面的接口取） |
| GET | `/api/me/apikeys/{id}/plaintext` | 取明文 `data.plaintextKey` |
| POST | `/api/me/apikeys/{id}/rotate` | 轮换（旧 Key 失效） |
| DELETE | `/api/me/apikeys/{id}` | 删除 |
| POST | `/api/me/apikeys/{id}/disable` / `/enable` | 停用 / 启用 |
| GET | `/api/me/apikeys/bindable-channel-sources` | 可绑定来源 |

列表项形状：

```json
{
  "id": "2133465070762467328", "userId": "2133453366171275264", "name": "one",
  "keyPrefix": "sk-nLpw6Een", "status": 1,
  "expiresAt": "2027-01-23T08:14:11.628Z", "lastUsedAt": "2026-12-24T16:26:21.423Z",
  "createdAt": "2026-12-17T07:31:25.391Z", "updatedAt": "...",
  "cumulativeUsedMicros": "724279606", "source": "manual"
}
```

- 已有 Key（示例）：`dev`（前缀 `sk-sCWZzY5w`，id `2133824512318251008`）、`one`（前缀 `sk-nLpw6Een`，id `2133465070762467328`）。
- 插件约定：自己建的 Key 命名为 `magpie-<机器sha256前8>-<账号sha256前8>-<UTC时间yyyymmddhh>-<随机4位>`，**从不在登录时删除/轮换用户已有的 Key**；「换一把 API Key」只是在同账号的 `magpie-*` Key 之间切换（没有就新建），原 Key 保留。
- `status`: `1` 启用；列表里有停用的 Key 时 `ownKeys` 会过滤掉。

## 5. 模型目录与网关

### 5.1 控制台公共模型目录

```http
GET /api/public/models?page=1&pageSize=20
```

- `data.models`、`data.total`、`data.page`、`data.pageSize`、`data.filterStats`。
- 观测：`total = 261`，`pageSize` 实际上限 20（请求更大也只回 20）；其中 `capabilities` 含 `"chat"` 的约 172 个，其余为 image/video/audio/embedding/tts 等；`contextWindow` 多为 `null`。
- 条目字段：`id`（注意：数字字符串，**不是模型 id**）、`name`、`vendorId/vendorSlug/vendorName`、`capabilities`、`inputPriceCny/outputPriceCny`、`isAvailable`、`isRecommended`、`releasedAt`、`pricing`、`sources` 等。真正给网关用的模型 id 是 `name`（如 `gpt-6.3-astra`）或 sources 里的 `modelName`。
- 插件的 `models.json` 是这里 chat 模型的快照（148 条），仅作兜底和来源信息。

### 5.2 网关

```http
GET https://test.apiqik-kratos.apiqik.com/v1/models
Authorization: Bearer sk-...
```

- 200 返回 OpenAI 形状 `{object:"list", data:[{id,...}]}`；实测 189 个 id。
- 其中约 102 个与 `models.json` 的 chat 模型重合，其余 87 个是 image/video/audio/tts/embedding（`gpt-image-*`、`veo-*`、`wan*`、`sora-*`、`seedance-*`、`happyhorse-*` 等）以及部分目录中未收录的模型。
- `POST {gateway}/v1/chat/completions` 用 `sk-` Key 实测可用（流式 200），模型如 `deepseek-v4.1-flash-1214`、`gpt-6.3-astra`、`claude-opus-5-5`。
- 401/403 表示 Key 无效或被拒；插件拿到 401 且账号是控制台登录时会自动换一把/新建一把再重试一次。

### 5.3 站点信息

`GET /api/public/site-settings` 关键字段：`platformName`、`platformUrl`、`apiBaseUrl`（= 网关地址，插件从这读取，不写死）、`captchaEnabled`、`captchaProvider`、`geetestCaptchaId`、`turnstileCaptchaSiteKey`、`supportEmail` 等。

## 6. 错误字符串速查

| 场景 | 状态 | 响应 |
| --- | --- | --- |
| 密码/用户名错 | 401 | `invalid credential` / `reason: UNAUTHORIZED` |
| refresh 已用过/失效 | 401 | `invalid refresh token` |
| 发码没带/带错 captchaToken | 400 | `human verification is required` / `HUMAN_VERIFICATION_REQUIRED` |
| 验证码不对/过期 | 400 | `code expired or not found` 等 `message` |
| access 过期 | 401 | `invalid or expired access token` |

## 7. 待确认 / 未做

- 正式环境域名与 `apiBaseUrl` 差异：目前控制台默认 `test.apiqik-next-web.apiqik.com`，插件选项 `consoleUrl` / 环境变量 `APIQIK_CONSOLE_URL` 可改；网关从 `site-settings.apiBaseUrl` 动态取。
- 验证码页内嵌 GeeTest v4 已在代码中，但尚未在真机浏览器里完整走通一次（见 docs/STATUS.md）。
- 余额历史曲线：当前只给 `balance` 字符串（`kind:"balance"`），magpie 的余额趋势图要求纯数字余额；后续可考虑用 `windows:[{name:"剩余",balance:left,unit:"积分",balanceText:...}]` 或 `balanceParts`。
- 时间线：**控制台密码登录在 2026-12-25 07:53 实测返回 `invalid credential`**（用户名/邮箱都试过），需确认密码或账号类型；验证码登录和旧小服务的 refresh 仍可用。
