# 项目进度与踩坑记录（STATUS）

最后更新：2026-12-25 上午

## 当前进度

- [x] 新 provider 插件 `@local/opencode-apiqik-auth`（provider id: `apiqik`）已装进本机 magpie，与旧自定义供应商 `test-apiqik-kratos-apiqik` 并存。
- [x] 三种登录方式：控制台账号密码、控制台邮箱/手机验证码（插件内本机页完成滑块+验证码）、仅 API Key。
- [x] 自动复用/新建 `magpie-*` API Key；卡片按钮「换一把 API Key」「在控制台管理 Key」。
- [x] 余额卡片：总积分 · 已用 · 剩余（BigInt 处理 micros）；自动续期（账号锁 + 进程内合并 + 重读最新态）。
- [x] 模型列表：网关 `/v1/models` 实时 + `models.json` 兜底；网关 401 自动换 Key 重试。
- [x] `magpie provider test apiqik gpt-6.3-astra` 实测 ✓（API Key 方式）。
- [x] 本地 git 仓库：`v0.1.0` 标签 + 之后「验证码登录页」提交。
- [x] 文档沉淀：`docs/apiqik-api.md`（控制台/网关接口）、`docs/magpie-plugin-notes.md`（宿主要点）、本文件。

## 待办

1. **真机走通两种控制台登录**：
   - 2026-12-25 07:52 实测控制台密码登录 `POST /api/account/login` 返回 401 `invalid credential`（用户名 `qingshanpan` 和邮箱都试了）。需确认是密码不对、账号类型不对，还是测试站禁了密码登录。
   - 验证码登录页（GeeTest v4 滑块）已写进 `index.mjs`，还没在真机浏览器里完整点过一遍。
   - 登录成功后验证：余额卡片出现、`magpie-*` Key 自动创建、`magpie quota apiqik --json` 有 balance。
2. **旧服务切换**：新插件控制台登录可用后停掉 `~/code/apiqik-credits` 的 3496 小服务并去掉旧自定义供应商的 `balanceURL`/`balancePath`（否则两边同时 refresh 会互相消耗一次性 refresh token）。
3. 可选：余额趋势曲线（把余额做成 `windows` 或 `balanceParts` 让 magpie 记历史）。
4. 可选：验证码登录页支持阿里云验证码（当前只内嵌 GeeTest / Turnstile，其它方式提示改用密码登录）。
5. 可选：选模型/多账号测试；推远程仓库（GitHub 私有库等）。

## 踩坑记录

- **登录 callback 返回值**：`authorize().callback()` 必须返回 `{type:"success", ...}`；先写成了 `{type:"success", ...a}` 被 `a.type:"oauth"` 覆盖，导致宿主报失败。正确：`return {...a, type:"success"}`。
- **provider id 与 `-plugin` 后缀**：若插件 id 与已有自定义供应商 id 相同，magpie 会改名为 `<id>-plugin`。用新 id `apiqik` 可避开；旧自定义供应商保持 `test-apiqik-kratos-apiqik`。
- **refresh token 一次性轮换**：旧小服务和新插件若同时运行，会各拿一个 refresh 去换，后换的必 401 并把账号标成需重新登录。切换时必须只留一个刷新者。
- **控制台 401 判断**：旧方案用 `X-Page-Path: /console/wallet` 查余额；插件用 `/console/token`（控制台接口对多数页面路由都放行）。其余头不变。
- **模型 `/v1/models` 返回的不是目录模型 id**：控制台 `/api/public/models` 的 `id` 是数字字符串，真实模型名在 `name`；网关列表才是发给网关的 id。
- **user 名显示**：控制台账号 `username` 是 `qingshanpan`、邮箱 `qingshanpan@dimleap.ai`；`accountId` 用 username，API Key 方式用用户填的名字或掩码 Key。
- **magpie `usage` 余额卡片**：`kind:"balance"` + `windows:[]` + `balance:"..."` 可以显示，但 magpie 只在纯数字余额时画趋势线；多段文字用 `balance` 拼接即可显示。

## 相关文件

- 插件：`~/code/apiqik-auth/index.mjs`（插件入口在 `opencode.mjs`→`ApiqikAuthPlugin`）、`models.json`（chat 模型快照）
- 旧服务：`~/code/apiqik-credits/index.mjs`、状态 `~/.config/magpie/apiqik-credits.json`
- magpie 配置：`~/.config/magpie/{plugin-auth,plugin-providers,providers,quotas}.json`
- 研究源码：`/tmp/magpie-src`、`/tmp/plugins-src`（临时目录，重启机器可能丢）

## 2026-12-25 11:25：旧供应商积分改走新插件（单 token）

- 旧「公司」自定义供应商（`test-apiqik-kratos-apiqik`）的 `balanceURL` 不再指向已停的 3496 服务，改为
  `http://127.0.0.1:3425/v1/magpie/quotas?kept=1`（magpie 网关自带的配额快照接口，含新插件 `apiqik` 的读数）：
  - `balance.path = 总积分: max(data[provider=apiqik].windows.0.limit); 剩余: max(data[provider=apiqik].windows.0.limit) - max(data[provider=apiqik].windows.0.amount); 已用: max(data[provider=apiqik].windows.0.amount)`
  - 注意：balance path 的列表下标用点号 `windows.0.limit`，方括号只用于 `[key=value]` 测试。
- 效果：两张卡片（`apiqik` 插件卡 + 旧「公司」卡）读的是同一份新插件的额度读数，**只消耗新插件这一套控制台 token**；
  `kept=1` 不触发控制台请求，只读网关里最近一次的读数，不会额外续期或消耗 refresh token。
- 旧小服务 `~/code/apiqik-credits` 保持停用、未在已装插件列表；其状态文件 `~/.config/magpie/apiqik-credits.json` 里的 refresh 已失效（可删除）。
- 备份：改之前 providers.json → `/tmp/providers.before-oldgateway.json`。


## 2026-12-30：打磨（模型分类 / effort / 快照刷新）

- `models.json` 用控制台 `/api/public/models` 最新目录重建（263 条目录中网关在售 191 条），每条带 `kind`（chat 118 / image 27 / video 36 / audio 7 / embedding 5），并补 `output`（maxOutputTokens）和 `released`。旧快照里 47 个已下架模型和 90 个网关新增模型（kling-4.0、gpt-image-2、veo 等）已对齐。
- `modelRow` 按 `kind` 标 `outputs`（image/video/audio/embedding 分别给 `image/video/audio:true`、`text:false`；embedding 加 `serves:"embedding"`），非 chat 模型 `tool_call:false`、`image:false`，magpie 的 MakesOnly 会把媒体模型从聊天列表分出去（`provider show` 显示 191 exposed of 182）。
- 思考类模型 effort 统一给 `low/medium/high/xhigh/max`（实测网关对 claude/gpt/deepseek/glm 接受 xhigh/max），`isThinking` 补上 claude-haiku、grok-4、minimax-m3。
- 已知未做：阿里云验证码内嵌；API Key 方式无积分；model `input.image` 统一 true（chat 模型），个别纯文本模型未细分。

## 2026-12-30 08:20：续期失败按状态码区分

- `refreshSession`：只有 400/401/403（`invalid refresh token` 等明确拒绝）才抛 `signIn:"expired"` 标账号失效；
- 5xx / 429 / 网络错误 → 抛 `transient`，不标失效，usage 返回 `signIn:"kept"`，等下次续期重试。
- 测试：mock 502 → kept、401 → expired、正常 → renewed。

## 2026-12-30 08:40：维护版本号

- `apiqik-auth/package.json`：`0.1.0` → `0.2.0`，新增 `CHANGELOG.md`（汇总 0.1.0→0.2.0 的所有功能/修复），打 tag `v0.2.0`。
- `apiqik-credits/package.json`：`0.1.0` → `0.1.1`。
- 已提交并推送到组织仓库（commit `7b55e05`，tag `v0.2.0`）；`apiqik-credits` 也建了本地 git 仓库。
- 以后每次改功能：改 `package.json` 版本号 + `CHANGELOG.md` 一条 + tag，再 push。
