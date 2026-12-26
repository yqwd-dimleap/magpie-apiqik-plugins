# apiqik-credits — magpie 插件

给 magpie 里的公司供应商（APIQIK 网关 `test-apiqik-kratos-apiqik`）接上控制台积分：
**总积分 / 已用 / 剩余**，令牌自动续期，不需要每次手动填。

## 它做什么

- 在 `127.0.0.1:3496` 起一个小服务（只绑本机回环）：
  - `GET /balance`：magpie 的「Balance URL」调它，返回
    `{ data: { totalMicros, usedMicros, leftMicros, wallet: { balanceMicros, consumedMicros, ... } } }`
  - `GET /`：登录页（用户名 + 密码，只用于换取 APIQIK 控制台令牌，**不保存密码**）
  - `POST /api/login`、`POST /api/logout`
  - `GET /apiqik-credits/status`：当前是否登录 + 三个数
- 登录拿到控制台 `accessToken`（30 分钟过期）+ `refreshToken`（一次性轮换），存到
  `~/.config/magpie/apiqik-credits.json`（0600）。
- 每次 `/balance` 前若 access 快过期（或已过期 60 秒内）或接口返回 401，就用 refresh 自动续期并落盘；
  并发续期有文件锁，避免多个 magpie 进程同时花掉同一个 refresh token。
- 令牌失效时返回 `502 {"success":false,"error":"登录已失效…请重新登录"}`，magpie 卡片上会显示这句原因。

## 安装与登录（本机已经配好）

```sh
magpie plugin add ~/code/apiqik-credits
# 登录页（浏览器打开，登录一次即可）：
open http://127.0.0.1:3496/
```

然后给供应商设置余额来源：

```sh
magpie provider set test-apiqik-kratos-apiqik \
  balance=http://127.0.0.1:3496/balance \
  'balance.path=总积分: data.totalMicros / 1000000; 已用: data.usedMicros / 1000000; 剩余: data.leftMicros / 1000000'
```

查看结果：

```sh
magpie quota test-apiqik-kratos-apiqik --json
# → "balance": "总积分 1501.00 · 已用 609.12 · 剩余 891.88"
```

## 环境变量（可选）

- `APIQIK_CREDITS_PORT`（默认 3496）
- `APIQIK_CONSOLE_URL`（默认 `https://test.apiqik-next-web.apiqik.com`，公司测试控制台；gateway 迁到正式环境时改这里或改状态文件里的 consoleUrl）

## 备注

- 控制台接口：`POST /api/account/login`、`POST /api/account/token/refresh`、`GET /api/console/wallet/balance`；
  返回的 `balanceMicros` 是剩余、`consumedMicros` 是已用，单位是 1e-6 积分。
- 网关的 `sk-` key 调不了余额接口（只有 `/v1/usage` 的明细，且要控制台 JWT），所以走控制台令牌。
