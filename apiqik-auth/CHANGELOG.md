# 更新日志

## 0.2.0 — 2026-12-30

- 模型目录：用控制台目录 × 网关清单重建 `models.json`（191 个网关在售模型，带 `kind`：chat/image/video/audio/embedding 等），对齐旧快照里下架的 47 个、补齐新增 90 个。
- 模型能力：媒体模型标好输出模态（不再当聊天模型）；思考类模型 effort 优先用 models.dev 真实档位（如 deepseek-v4.1-flash-1214 → low/high/max），否则默认 low/medium/high/xhigh/max；context/output/是否支持图片按 models.dev 补全。
- 续期失败按状态码区分：400/401/403 才标 `signIn:"expired"`，5xx/429/网络错误保持 `kept` 待重试。
- 新增脚本 `scripts/update-models.mjs`：一条命令重建模型快照。
- 验证码登录在插件本机页内完成（GeeTest / Turnstile 滑块），不用去官网。
- 余额以 Credits 窗口（已用 / 总量）交给 magpie 原生显示。

## 0.1.0 — 2026-12-25

- 初始版本：控制台账号密码 / 验证码 / API Key 三种登录；自动复用/新建 magpie-* API Key；余额卡片与自动续期；网关 /v1/models 实时模型列表。
