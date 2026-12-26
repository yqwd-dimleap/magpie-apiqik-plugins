# magpie 插件宿主要点（实测/源码笔记）

> 基于 magpie 0.1.7177 源码 `internal/plugin/host.js`、`internal/provider/*.go`。

## 包与加载

- `package.json`：`main: "./opencode.mjs"`（只导出插件函数，OpenCode 1.x 要求），`exports: {".": "./opencode2.mjs"}`（OpenCode 2.x 桥，从社区插件原样拷贝）；`magpie.icon`（base64 data URI 或 https URL）、`magpie.options`（包级默认）。
- 插件函数在加载时被调用：`fn(input, options)`，`input` 含 `{client, directory, magpie, ...}`，`options` 是 magpie 存的插件 options。
- 插件导出对象：`{config(cfg), auth: {...}, provider: {...}, "chat.headers"(input, output), ...}`。
- 宿主对 `provider` 的 id 规则：`PluginID(id)` — 若 id 与内置账号预设/已有自定义供应商（有 endpoint 的 providers.json 条目）/`auto`/`group` 重名，则变成 `id + "-plugin"`。所以**不要与已有自定义供应商重名**。

## 认证（auth）

- `auth.provider = ID`。
- `auth.methods[]`：
  - `type:"oauth"`：`prompts[{type:"text"|"password"|"select", key, message, placeholder, validate, options}]` + `authorize(inputs, ctx)` 返回 `{url, instructions, method:"auto", opened, callback, cancel}`；`callback()` 返回 `{type:"success", ...auth字段}` 或 `{type:"failed", error}`。
  - `type:"api"`：可带 `prompts`（含 password 类型时宿主不再单独问 key）、`authorize(inputs)` 返回 `{type:"success", key, accountId?, metadata?}`。`result` 里有 `key` 或 `refresh` 字段才会被保存：`type:"oauth"` 的存为 `{type:"oauth", refresh, access, expires, ...extra}`；api 的存为 `{type:"api", key, metadata:{...select答案, ...result.metadata}}`。
  - `keyless:true` 表示不单独问 key（全靠 prompts）。
- 账号存储：`~/.config/magpie/plugin-auth.json`，key = `provider` 或 `provider#随机后缀`（多账号）。`auth.same(a,b)` 判定同账号（新登录会合并覆盖）；`auth.set({path:{id:ID}, body})` 保存**整个对象**（不合并！），`auth.get` 未在宿主实现里提供标准 API（我们仅用于 mock 测试），`auth.lock({path:{id}}, fn)` 是 magpie 自有字段：持账号续期锁执行 `fn(stored)`，`stored` 为最新落盘登录态；续期必须在这把锁里做并 `auth.set` 保存。
- `auth.refresh(current, provider)`：宿主后台续期（依据 `expires - refreshLead` 触发，`refreshLead` 毫秒，`rotating:true` 表示 refresh 一次性，不跨机器同步）；抛 `{signIn:"expired"}` 标账号失效。`auth.keepAlive:false` 关后台续期。
- `auth.loader(getAuth)`：返回 `{baseURL, apiKey, headers?, fetch?}`，每个请求前用；返回的对象按登录态版本缓存。
- `auth.usage(getAuth, provider, opts)`：返回 `{kind:"balance"|"plan"|"subscription", plan, user, windows, balance, balanceParts?, error, signIn:"kept|renewed|expired", actions?}`。
  - `windows[]` 字段：`name, used(0-100), resetsAt, startsAt, display, amount, limit, unit, balance, balanceText, marker, aside, ...`。
  - 余额卡片：`kind:"balance", windows:[], balance:"总积分 … · 剩余 …"` 可显示，但趋势线只对纯数字 balance 生效。
  - `actions`：仅当 `input.magpie?.cardActions === true` 时给；`[{id, label, labels, confirm, confirms}]`，点击调 `auth.action(getAuth, provider, {id, signal})` → `{message/messages, url(仅 https)}`。
- `auth.options[]`：`{key, label, description, default, labels, descriptions}` 开关，值用 `input.magpie.option(provider, key)` 读（不是构造函数的 options）。
- 插件构造函数第二个参数 `options` 来自 plugins.json 的 `options`（provider 插件实际看不到非声明键；CLI `magpie plugin options` 只对声明的开关写 settings 的 pluginOptions）。

## 模型（provider）

- `config(cfg)`：写 `cfg.provider[ID] = {name, npm, api, website?, keysUrl?, models:{id:{...}, ...}}`（`was` 已有字段优先保留）。
- `provider.models(provider, {auth, signal})` → 模型 map；抛 `{signIn:"expired"}` 标失效；返回 `Symbol.for("magpie.fellBack")` 表示回退到 config 模型。`provider.models` 的 `api: {id, url, npm}` 可覆盖每模型 endpoint。
- `{"chat.headers"}(input, output)` 可改请求头。
- 模型行字段：`id, name, limit:{context, output}, tool_call, reasoning, attachment, modalities:{input, output}, capabilities:{reasoning, attachment, toolcall, input:{text,image}, output:{text}}, variants` 等。
- 模型是否「只画图/只出视频」由 `MakesOnly` 按 id 名/输出模态判断（`gpt-image`, `dall-e`, `sora`, `seedance`, `wan2`, `veo`, `happyhorse`, `vidu`, `lyria`, `music` 等）；媒体类模型一般不进 chat 列表。

## 测试方法

- mock 控制台/网关：起本地 HTTP 服务，用 `APIQIK_CONSOLE_URL=http://127.0.0.1:PORT` 让插件指到 mock（也支持 `APIQIK_GATEWAY_URL`）。
- 真机 CLI：`magpie plugin login apiqik [1|2|3]`（stdin 逐行输入 prompt 答案，最后一行可空回车）；`magpie quota apiqik --json`、`magpie provider show apiqik`、`magpie provider test apiqik <model>`、`magpie providers`、`magpie plugin list`。
- 每次 CLI 调用会起一个插件宿主进程（日志里 `[magpie-usage]` 是其它页面插件）。

## 其它宿主行为

- 卸载插件时会把只有 picks 的 providers.json 记录移到 `pluginLeft`，重新 add 再恢复；有 endpoint/key 的自定义供应商记录不受影响。
- 同一账号保存时 `settle` 依据 `whoOf`(`accountId ?? metadata.email ?? email`)、`uid`、`same` 判断是否合并。
- `magpie.option`、`magpie.load`、`magpie.usage`、`magpie.account` 等是宿主额外提供的函数（`input.magpie`）。
