// APIQIK（公司网关）for OpenCode & Magpie
//
// 一个账号 = 一套控制台登录态（access/refresh，自动续期）+ 该账号名下的一把 API Key。
// 登录方式：
//   1. 控制台账号密码（POST /api/account/login），登录后自动复用或新建名为 magpie-* 的 API Key；
//   2. 控制台邮箱/手机验证码（POST /api/account/login/code，验证码需先在 APIQIK 网页获取）；
//   3. API Key（只调用模型，不查积分）。
// 积分：用控制台登录态读 /api/console/wallet/balance，卡片显示「总积分 / 已用 / 剩余」。
// Key 管理：卡片按钮可切换本账号已有的 magpie-* Key 或新建一把；可在控制台页面管理。
// 模型目录：内置 chat 模型快照作兜底，签入后用 Key 调网关 /v1/models 取实时列表。
// 可登录多个账号（magpie 按账号分别保存），也可通过 API Key 方式加入多把 Key。

import { createHash, randomBytes } from "node:crypto"
import { createServer } from "node:http"
import { hostname } from "node:os"
import { readFileSync } from "node:fs"

const ID = "apiqik"
const NPM = "@ai-sdk/openai-compatible"
const DEFAULT_CONSOLE = "https://test.apiqik-next-web.apiqik.com"
const DEFAULT_GATEWAY = "https://test.apiqik-kratos.apiqik.com"
const EARLY_MS = 5 * 60 * 1000
const KEY_PREFIX = "magpie-"

const HOST_TAG = createHash("sha256").update(hostname() || "host").digest("hex").slice(0, 8)
const stamp = () => new Date().toISOString().slice(0, 13).replace(/[-:T]/g, "")

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 内置模型清单（控制台 /api/public/models 的 chat 模型快照；实时列表会覆盖它）
let CATALOG = []
try {
  CATALOG = JSON.parse(readFileSync(new URL("./models.json", import.meta.url), "utf8"))
} catch {
  CATALOG = []
}

const isThinking = (id) =>
  /(thinking|claude-opus|claude-sonnet|claude-haiku|claude-fable|gpt-5|gpt-6|deepseek-v4|glm-5|kimi-k3|qwen3\.8|gemini-3\.8|doubao-seed-evolving|grok-4|minimax-m3)/i.test(String(id || ""))

// 实测网关接受 low/medium/high/xhigh/max 各档（claude/gpt/deepseek/glm 都通过），
// 统一给思考类模型这套档位（Codex/Claude Code 等客户端按此显示可选 effort）
const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"]
const KNOWN_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh", "max"])
function variantsOf(id, efforts) {
  // models.dev 给的档位优先（过滤掉不认识的词）
  const list = Array.isArray(efforts) && efforts.length ? efforts.filter((e) => KNOWN_EFFORTS.has(e)) : []
  if (!list.length && !isThinking(id)) return {}
  const levels = list.length ? list : EFFORT_LEVELS
  const out = {}
  for (const e of levels) {
    if (e === "none" || e === "minimal") out[e] = { reasoningEffort: e === "none" ? "none" : "minimal" }
    else out[e] = { reasoningEffort: e }
  }
  return out
}

// 按模型 id 猜类别（兜底清单和网关新出现的模型用）
function kindOf(id) {
  const s = String(id || "")
  if (/whisper|transcrib/i.test(s)) return "transcription"
  if (/(^|-)tts(-|$)/i.test(s)) return "speech"
  if (/embed/i.test(s)) return "embedding"
  if (/(sora|seedance|veo|wan\d|kling|vidu|happyhorse|video|v7$|grok-imagine-video)/i.test(s)) return "video"
  if (/(dall-e|seedream|nano-banana|gpt-image|qwen-image|image|music|audio|realtime|lyria)/i.test(s)) return "image"
  return "chat"
}

function modelRow(id, name) {
  const rowId = String(id || "")
  const known = CATALOG.find((m) => m.id === rowId)
  const thinking = typeof known?.reasoning === "boolean" ? known.reasoning : isThinking(rowId)
  const kind = known?.kind || kindOf(rowId)
  const chat = kind === "chat"
  const imageIn = typeof known?.image === "boolean" ? known.image && chat : chat
  // 只有 chat 模型给对话用；媒体类（image/video/audio/embedding）按 id 或
  // 控制台 capabilities 标注，并让 magpie 的 MakesOnly 归类而不是当聊天模型
  const outputs =
    kind === "image"
      ? { text: false, image: true }
      : kind === "video"
        ? { text: false, video: true }
        : kind === "audio" || kind === "speech"
          ? { text: false, audio: true }
          : kind === "embedding"
            ? { text: false }
            : { text: true }
  return {
    id: rowId,
    name: name || known?.name || rowId,
    limit: { context: known?.context || 0, output: known?.output || 0 },
    tool_call: chat,
    reasoning: thinking,
    attachment: imageIn,
    modalities: { input: imageIn ? ["text", "image"] : ["text"], output: chat ? ["text"] : kind === "image" ? ["image"] : ["text"] },
    capabilities: {
      reasoning: thinking,
      attachment: imageIn,
      toolcall: chat,
      input: { text: true, image: imageIn },
      output: outputs,
    },
    variants: variantsOf(rowId, known?.efforts),
    ...(kind === "embedding" ? { serves: "embedding" } : {}),
  }
}

const BUILTIN_MODELS = Object.fromEntries(CATALOG.map((m) => [m.id, modelRow(m.id, m.name)]))

// ---- 按价目表算积分（credits） -------------------------------------------------
//
// 价目表来自控制台 /api/public/models 的 pricing：token 模式是每 1M token 的价，
// tiered_expr 模式按条件（输入长度 p / len，或时段 timeSchedules）选档。
// 实测 gateway 返回的 usage 里的 credits = 控制台 /api/console/usage/logs 的
// billedMicros/1e6，公式就是下面这个算法（prompt 已含 cached）。

const PRICING_REFRESH_MS = 15 * 60 * 1000
let PRICING = new Map() // id -> compact pricing
function loadPricing() {
  for (const m of CATALOG) if (m.pricing) PRICING.set(m.id, m.pricing)
}
loadPricing()

function minutesOfDayIn(tz, at = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(at)
    const get = (t) => parts.find((p) => p.type === t)?.value || ""
    const wdMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
    const wd = wdMap[get("weekday")] ?? 0
    let hh = Number(get("hour")); if (hh === 24) hh = 0
    return { wd, minutes: hh * 60 + Number(get("minute") || 0) }
  } catch {
    const d = at
    return { wd: d.getDay(), minutes: d.getHours() * 60 + d.getMinutes() }
  }
}
function inWindow({ wd, minutes }, w) {
  if (Array.isArray(w.wd) && w.wd.length && !w.wd.includes(wd)) return false
  const start = Number(w.s ?? 0), end = Number(w.e ?? 1440)
  return minutes >= start && minutes < end
}
function pickTier(pricing, input, at) {
  const tiers = pricing.tiers || []
  if (pricing.sched && pricing.sched.length) {
    const t = minutesOfDayIn(pricing.sched[0].tz || "Asia/Shanghai", at)
    for (const s of pricing.sched) {
      if ((s.w || []).some((w) => inWindow(t, w))) {
        const tier = tiers.find((x) => x.n === s.tier)
        if (tier) return tier
      }
    }
  }
  for (const tier of tiers) {
    const conds = tier.cond || []
    if (conds.every((c) => {
      const v = c.v === "len" || c.v === "p" ? input : input
      if (c.op === "<=") return v <= c.th
      if (c.op === "<") return v < c.th
      if (c.op === ">=") return v >= c.th
      if (c.op === ">") return v > c.th
      if (c.op === "==") return v === c.th
      return false
    })) return tier
  }
  return tiers.length ? tiers[tiers.length - 1] : null
}

// 按控制台公式算一次调用的积分（1 积分 = 1 CRD；价格单位是每 1M token）
function creditsOf(modelId, usage, at = new Date()) {
  const pricing = PRICING.get(String(modelId || ""))
  if (!pricing || !usage) return undefined
  const prompt = Number(usage.prompt_tokens ?? usage.promptTokens ?? 0) || 0
  const comp = Number(usage.completion_tokens ?? usage.completionTokens ?? 0) || 0
  if (!prompt && !comp) return undefined
  const cached = Number(usage.prompt_tokens_details?.cached_tokens ?? usage.promptTokensDetails?.cached_tokens ?? usage.cached_tokens ?? 0) || 0
  const cacheWrite = Number(usage.prompt_tokens_details?.cache_write_tokens ?? usage.cache_write_tokens ?? usage.cache_creation_input_tokens ?? 0) || 0
  let r
  if (pricing.m === "token") {
    r = { p: pricing.p, c: pricing.c, cr: pricing.cr || 0, cc: pricing.cc || 0, cc1h: pricing.cc1h }
  } else {
    const tier = pickTier(pricing, prompt, at)
    if (!tier) return undefined
    r = tier.r || {}
  }
  const nonCached = Math.max(0, prompt - cached - cacheWrite)
  const cc = cacheWrite > 0 ? (r.cc || r.cc30m || r.cc12h || 0) : 0
  const total = (nonCached * (r.p || 0) + cached * (r.cr || 0) + cacheWrite * cc + comp * (r.c || 0)) / 1e6
  if (!Number.isFinite(total) || total < 0) return undefined
  return Math.round(total * 1e9) / 1e9
}

// 刷新价目表：登录后调用，15 分钟内不重复
let pricingAt = 0
async function refreshPricing(consoleUrl) {
  if (Date.now() - pricingAt < PRICING_REFRESH_MS) return
  pricingAt = Date.now()
  try {
    const out = []
    for (let page = 1; page <= 6; page++) {
      const r = await httpJson(`${consoleUrl}/api/public/models?page=${page}&pageSize=100`, { headers: { accept: "application/json" } }, 20000)
      const list = r.body?.data?.models
      if (!Array.isArray(list) || !list.length) break
      out.push(...list)
      if (out.length >= (r.body?.data?.total ?? 0)) break
    }
    if (out.length) {
      const next = new Map()
      for (const m of out) {
        const p = m?.pricing
        if (!p) continue
        if (p.mode === "token" && p.token) {
          next.set(String(m.name), { m: "token", p: Number(p.token.inputPrice) || 0, c: Number(p.token.outputPrice) || 0, cr: Number(p.token.cachedInputPrice) || 0, cc: Number(p.token.cacheCreationPrice) || 0, cc1h: Number(p.token.cacheCreation1hPrice) || 0 })
        } else if (p.mode === "tiered_expr" && p.tieredExpr?.tiers) {
          next.set(String(m.name), {
            m: "tiered_expr",
            tiers: p.tieredExpr.tiers.map((t) => ({ n: t.name || "", cond: (t.conditions || []).map((c) => ({ v: c.variable, op: c.operator, th: Number(c.threshold) })), r: Object.fromEntries((t.rates || []).map((x) => [x.dimension, Number(x.price) || 0])) })),
            ...(Array.isArray(p.tieredExpr.timeSchedules) ? { sched: p.tieredExpr.timeSchedules.map((sc) => ({ tier: sc.tierName || "", tz: sc.timezone || "", w: (sc.windows || []).map((w) => ({ wd: w.weekdays, s: w.startMinute, e: w.endMinute })) })) } : {}),
          })
        }
      }
      if (next.size) PRICING = next
    }
  } catch {}
}



// 内置快照不是账号自己的实时列表：标记为 fallback，magpie 不会把兜底列表
// 当成账号的真实模型清单（与 raccoon 等社区插件一致）
function fellBack(models) {
  return Object.assign({ ...(models ?? {}) }, { [Symbol.for("magpie.fellBack")]: true })
}

const consoleUrlOf = (options, state) =>
  String(process.env.APIQIK_CONSOLE_URL || options?.consoleUrl || state?.consoleUrl || DEFAULT_CONSOLE).replace(/\/+$/, "")

const gatewayUrlOf = (options, state) =>
  String(process.env.APIQIK_GATEWAY_URL || state?.gatewayUrl || DEFAULT_GATEWAY).replace(/\/+$/, "")

function hostOf(url) {
  try {
    return new URL(url).host
  } catch {
    return url
  }
}

async function httpJson(url, init, ms = 15000) {
  let res
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms), redirect: "error" })
  } catch (e) {
    throw new Error(`无法连接 APIQIK 控制台（${hostOf(url)}）：${e?.message || e}`)
  }
  const text = await res.text()
  let body = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = null
  }
  return { status: res.status, body, text }
}

const oauthOf = (a) => (a?.type === "oauth" && a.access && a.refresh ? a : null)
const apiKeyOf = (a) => {
  if (!a) return ""
  if (a.type === "api") return String(a.key || "")
  return String(a.apiKey || a.key || "")
}
const whoOf = (a) => String(a?.username || a?.accountId || a?.metadata?.username || a?.userId || "")
const keyTagOf = (a) => createHash("sha256").update(whoOf(a) || a?.userId || "account").digest("hex").slice(0, 8)
const keyPrefixOf = (a) => `${KEY_PREFIX}${HOST_TAG}-${keyTagOf(a)}-`

function maskKey(key) {
  const k = String(key || "").trim()
  if (!k) return ""
  return k.length >= 14 ? `${k.slice(0, 8)}…${k.slice(-4)}` : k.slice(0, 4) + "…"
}

function jwtExpMs(token) {
  try {
    const p = String(token).split(".")[1]
    if (!p) return 0
    const b64 = p.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (p.length % 4)) % 4)
    const pl = JSON.parse(Buffer.from(b64, "base64").toString("utf8"))
    return typeof pl.exp === "number" ? pl.exp * 1000 : 0
  } catch {
    return 0
  }
}

const expiryOf = (auth, fallbackToken) => {
  let ms = 0
  if (typeof auth?.expiresAt === "string") ms = Date.parse(auth.expiresAt) || 0
  if (!ms) ms = jwtExpMs(auth?.accessToken || auth?.access_token || fallbackToken || "")
  return ms || Date.now() + 25 * 60 * 1000
}

function keyDisplay(a) {
  const key = apiKeyOf(a)
  if (!key) return ""
  return `Key ${maskKey(key)}`
}

// 百万分之一积分的整数串 -> 四舍五入到 0.01 的积分数值（magpie 自己格式化千分位和位数）
function microsPoints(v) {
  const s = String(v ?? "0").trim()
  if (!/^-?\d+$/.test(s)) return 0
  const m = BigInt(s)
  // 保留两位小数，四舍五入
  const cents = (m + (m >= 0n ? 5000n : -5000n)) / 10000n
  return Number(cents) / 100
}

export async function ApiqikAuthPlugin(input = {}, options = {}) {
  const { client, magpie } = input || {}
  options = options && typeof options === "object" ? options : {}
  const log = (level, message) => {
    try {
      client?.app?.log?.({ level, message: `[apiqik] ${message}` })
    } catch {}
  }
  const cardActions = magpie?.cardActions === true

  const saveAuth = async (next) => {
    try {
      await client?.auth?.set?.({ path: { id: ID }, body: next })
      return true
    } catch (e) {
      log("error", `保存登录态失败：${e?.message || e}`)
      return false
    }
  }

  // ---- 控制台登录 / 续期 ----------------------------------------------------

  const authFromTokens = (consoleUrl, tokens, extra = {}) => ({
    type: "oauth",
    access: tokens.access,
    refresh: tokens.refresh,
    expires: tokens.expires,
    consoleUrl,
    ...extra,
  })

  async function loginPassword(consoleUrl, username, password) {
    const r = await httpJson(`${consoleUrl}/api/account/login`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "X-Page-Path": "/auth/login",
      },
      body: JSON.stringify({
        username: String(username || "").trim(),
        password: String(password || ""),
        portal: "console",
        rememberMe: true,
        accountType: 1,
      }),
    })
    const a = r.body?.data?.auth
    if (r.status !== 200 || !r.body?.success || !a?.accessToken || !a?.refreshToken) {
      throw new Error(r.body?.message || `登录失败（HTTP ${r.status}）`)
    }
    return {
      access: a.accessToken,
      refresh: a.refreshToken,
      expires: expiryOf(a, a.accessToken),
    }
  }

  async function loginCode(consoleUrl, target, code, accountType = 1) {
    const t = String(target || "").trim()
    if (!t) throw new Error("请填写邮箱或手机号")
    const type = t.includes("@") ? "email" : "phone"
    const r = await httpJson(`${consoleUrl}/api/account/login/code`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "X-Page-Path": "/auth/login",
      },
      body: JSON.stringify({ target: t, type, code: String(code || "").trim(), accountType: Number(accountType) || 1 }),
    })
    const a = r.body?.data?.auth
    if (r.status !== 200 || !r.body?.success || !a?.accessToken || !a?.refreshToken) {
      throw new Error(r.body?.message || `验证码登录失败（HTTP ${r.status}）`)
    }
    return {
      access: a.accessToken,
      refresh: a.refreshToken,
      expires: expiryOf(a, a.accessToken),
    }
  }

  // 只有控制台明确拒绝（400/401/403，如 invalid refresh token）才算登录失效；
  // 5xx / 429 / 网络抖动等可恢复错误不把账号标成失效，留给下次续期重试
  const REFUSED = new Set([400, 401, 403])
  async function refreshSession(consoleUrl, refreshToken) {
    const r = await httpJson(`${consoleUrl}/api/account/token/refresh`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ refresh_token: refreshToken }),
    })
    const a = r.body?.data?.auth
    if (r.status !== 200 || !r.body?.success || !a?.accessToken || !a?.refreshToken) {
      if (REFUSED.has(r.status)) {
        const err = new Error(r.body?.message || `登录已失效（HTTP ${r.status}），请重新登录`)
        err.signIn = "expired"
        throw err
      }
      const err = new Error(r.body?.message || `续期暂时失败（HTTP ${r.status}），稍后重试`)
      err.transient = true
      throw err
    }
    return {
      access: a.accessToken,
      refresh: a.refreshToken,
      expires: expiryOf(a, a.accessToken),
    }
  }

  function sameAccount(a, b) {
    if (!a || !b) return false
    const ta = a.type || ""
    const tb = b.type || ""
    if (ta === "api" || tb === "api") {
      return ta === "api" && tb === "api" && apiKeyOf(a) && apiKeyOf(a) === apiKeyOf(b)
    }
    if (a.userId && b.userId && String(a.userId) === String(b.userId)) return true
    const ua = whoOf(a).toLowerCase()
    const ub = whoOf(b).toLowerCase()
    return !!ua && ua === ub
  }

  // 进程内合并 + magpie 的账号锁（跨进程）
  const inflightRenew = new Map()
  async function renewAuth(auth, force) {
    if (!oauthOf(auth)) return null
    const consoleUrl = consoleUrlOf(options, auth)
    if (!force && auth.expires && auth.expires - Date.now() > EARLY_MS) return auth
    const key = auth.refresh
    if (inflightRenew.has(key)) return inflightRenew.get(key)
    const run = async () => {
      let out = null
      const inside = async (stored) => {
        let cur = auth
        if (stored && stored.type === "oauth" && sameAccount(stored, auth) && stored.access && stored.access !== auth.access) {
          // 别的进程已经续期并落盘：直接用它的
          if (typeof stored.expires === "number" && stored.expires - Date.now() > EARLY_MS) return stored
          cur = { ...auth, ...stored }
        }
        if (!cur.refresh) return null
        const got = await refreshSession(consoleUrl, cur.refresh)
        const next = { ...cur, ...got, consoleUrl, updatedAt: new Date().toISOString() }
        await saveAuth(next)
        return next
      }
      if (typeof client?.auth?.lock === "function") {
        let ran = false
        await client.auth.lock({ path: { id: ID } }, async (stored) => {
          ran = true
          out = await inside(stored)
        })
        if (!ran) out = await inside(undefined)
      } else {
        out = await inside(undefined)
      }
      return out
    }
    const p = (async () => {
      try {
        return await run()
      } catch (e) {
        if (e?.signIn === "expired") {
          // 可能另一个宿主已经花掉了 refresh 并保存了新 token，等一小会儿再查
          for (const ms of [250, 500, 750]) {
            await sleep(ms)
            const latest = await readStoredAuth(auth)
            if (latest && latest.access && latest.access !== auth.access) return latest
          }
        }
        throw e
      }
    })().finally(() => inflightRenew.delete(key))
    inflightRenew.set(key, p)
    return p
  }

  async function readStoredAuth(auth) {
    try {
      const got = await client?.auth?.get?.({ path: { id: ID } })
      const a = got?.data ?? got
      if (a && a.type === "oauth" && sameAccount(a, auth)) return a
    } catch {}
    return null
  }

  async function freshAuth(auth) {
    if (!oauthOf(auth)) return auth
    if (auth.expires && auth.expires - Date.now() > EARLY_MS) return auth
    try {
      const n = await renewAuth(auth, false)
      if (n) return n
    } catch {}
    return auth
  }

  // ---- 控制台 API 封装 ------------------------------------------------------

  async function consoleCall(auth, path, { method = "GET", body, forceRenew = false } = {}) {
    const consoleUrl = consoleUrlOf(options, auth)
    let a = auth
    let renewed = false
    if (forceRenew) {
      const n = await renewAuth(a, true)
      if (n) { if (n.access !== a.access) renewed = true; a = n }
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const r = await httpJson(`${consoleUrl}${path}`, {
        method,
        headers: {
          Authorization: "Bearer " + a.access,
          accept: "application/json",
          ...(body ? { "content-type": "application/json" } : {}),
          "X-Page-Path": "/console/token",
        },
        body: body ? JSON.stringify(body) : undefined,
      })
      if (r.status === 401 && attempt === 0) {
        const n = await renewAuth(a, true)
        if (n && n.access) {
          if (n.access !== a.access) renewed = true
          a = n
          continue
        }
      }
      if (r.status === 401) {
        const err = new Error(r.body?.message || "APIQIK 控制台登录已失效，请重新登录")
        err.signIn = "expired"
        throw err
      }
      if (r.status < 200 || r.status >= 300 || r.body?.success === false) {
        const err = new Error(r.body?.message || `APIQIK 控制台返回 HTTP ${r.status}`)
        err.status = r.status
        throw err
      }
      return { body: r.body, auth: a, renewed }
    }
    throw new Error("APIQIK 控制台请求失败")
  }

  async function fetchProfile(auth) {
    const { body, auth: a, renewed } = await consoleCall(auth, "/api/account/profile")
    const u = body?.data?.user
    return { userId: u?.userId ? String(u.userId) : "", username: u?.username || whoOf(auth), auth: a, renewed }
  }

  async function fetchSiteInfo(consoleUrl) {
    const info = { gatewayUrl: "", captchaEnabled: false, captchaProvider: "", geetestCaptchaId: "", turnstileSiteKey: "", aliyunRegion: "", aliyunPrefix: "", aliyunSceneId: "" }
    try {
      const r = await httpJson(`${consoleUrl}/api/public/site-settings`, {
        headers: { accept: "application/json" },
      })
      const d = r.body?.data
      if (!d) return info
      info.gatewayUrl = typeof d.apiBaseUrl === "string" ? d.apiBaseUrl.trim().replace(/\/+$/, "") : ""
      info.captchaEnabled = d.captchaEnabled === true
      info.captchaProvider = String(d.captchaProvider || "")
      info.geetestCaptchaId = String(d.geetestCaptchaId || "")
      info.turnstileSiteKey = String(d.turnstileCaptchaSiteKey || "")
      info.aliyunRegion = String(d.aliyunCaptchaRegion || "")
      info.aliyunPrefix = String(d.aliyunCaptchaPrefix || "")
      info.aliyunSceneId = String(d.aliyunCaptchaSceneId || "")
    } catch {}
    return info
  }

  const fetchGatewayUrl = async (consoleUrl) => (await fetchSiteInfo(consoleUrl)).gatewayUrl

  // 发验证码：滑块/人机验证 token（GeeTest v4 的 JSON 串，或 Turnstile/Aliyun 的 token）随请求提交
  async function sendVerificationCode(consoleUrl, target, accountType, captchaToken) {
    const t = String(target || "").trim()
    if (!t) throw new Error("请填写注册邮箱或手机号")
    const type = t.includes("@") ? "email" : "phone"
    const locale = String(options?.locale || "zh-CN")
    const body = { target: t, type, locale, accountType: Number(accountType) || 1 }
    if (captchaToken) body.captchaToken = String(captchaToken)
    const r = await httpJson(`${consoleUrl}/api/account/verification/send`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "X-Page-Path": "/auth/login",
      },
      body: JSON.stringify(body),
    })
    const msg = r.body?.message || ""
    const why = r.body?.reason || r.body?.code || ""
    if (r.status !== 200 || !r.body?.success) {
      if (/HUMAN_VERIFICATION|human verification/i.test(String(why) + " " + msg)) {
        const err = new Error("人机验证未通过，请重新完成滑块验证")
        err.humanVerification = true
        throw err
      }
      const err = new Error(msg || `发送验证码失败（HTTP ${r.status}）`)
      err.status = r.status
      throw err
    }
    return { ok: true, body: r.body }
  }

  // ---- 账号下的 API Key -----------------------------------------------------

  async function listKeys(auth) {
    const { body, auth: a, renewed } = await consoleCall(auth, "/api/me/apikeys")
    const list = Array.isArray(body?.data?.apikeys) ? body.data.apikeys : []
    return { keys: list, auth: a, renewed }
  }

  async function revealKey(auth, keyId) {
    try {
      const { body } = await consoleCall(auth, `/api/me/apikeys/${keyId}/plaintext`)
      return String(body?.data?.plaintextKey || "")
    } catch {
      return ""
    }
  }

  const ownKeys = (keys, auth) => {
    const prefix = keyPrefixOf(auth)
    return (Array.isArray(keys) ? keys : [])
      .filter((k) => k && k.id && k.status === 1 && typeof k.name === "string" && k.name.startsWith(prefix))
      .sort((x, y) => (Date.parse(y.createdAt || "") || 0) - (Date.parse(x.createdAt || "") || 0))
  }

  async function createKey(auth) {
    const username = whoOf(auth) || "account"
    const tag = keyTagOf(auth)
    const name = `${KEY_PREFIX}${HOST_TAG}-${tag}-${stamp()}-${randomBytes(2).toString("hex")}`.slice(0, 50)
    const { body, auth: a } = await consoleCall(auth, "/api/me/apikeys", { method: "POST", body: { name } })
    const key = String(body?.data?.plaintextKey || "")
    const info = body?.data?.apikey || {}
    if (!key) throw new Error("APIQIK 控制台没有返回新生成的 API Key")
    return { auth: a, key, keyId: String(info.id || ""), keyName: String(info.name || name) }
  }

  async function probeKey(gatewayUrl, key) {
    try {
      const res = await fetch(`${gatewayUrl}/v1/models`, {
        headers: { Authorization: `Bearer ${key}`, accept: "application/json" },
        signal: AbortSignal.timeout(15000),
      })
      if (res.status === 200) return { ok: true }
      if (res.status === 401 || res.status === 403) return { ok: false, status: res.status }
      return { ok: true }
    } catch {
      return { ok: true }
    }
  }

  // 复用本机为本账号建的 magpie-* Key；没有就新建
  async function ensureApiKey(auth, { forceNew = false } = {}) {
    let keys = []
    try {
      const r = await listKeys(auth)
      keys = r.keys
      auth = r.auth
    } catch {}
    if (!forceNew) {
      for (const k of ownKeys(keys, auth)) {
        const plain = await revealKey(auth, k.id)
        if (plain) return { ...auth, apiKey: plain, keyId: String(k.id), keyName: String(k.name) }
      }
    }
    const created = await createKey(auth)
    return { ...created.auth, apiKey: created.key, keyId: created.keyId, keyName: created.keyName }
  }

  // 切换到本账号另一把可用的 magpie-* Key；没有就新建一把
  async function rotateKey(auth) {
    let keys = []
    try {
      const r = await listKeys(auth)
      keys = r.keys
      auth = r.auth
    } catch {}
    for (const k of ownKeys(keys, auth)) {
      if (String(k.id) === String(auth.keyId || "")) continue
      const plain = await revealKey(auth, k.id)
      if (plain) return { ...auth, apiKey: plain, keyId: String(k.id), keyName: String(k.name) }
    }
    const created = await createKey(auth)
    return { ...created.auth, apiKey: created.key, keyId: created.keyId, keyName: created.keyName }
  }

  // 完成一次登录：补资料、补 gatewayUrl、补/校验 API Key
  async function finishLogin(consoleUrl, tokens, usernameHint, providedKey) {
    let base = authFromTokens(consoleUrl, tokens)
    let profile = { userId: "", username: usernameHint || "" }
    try {
      profile = await fetchProfile(base)
      if (profile.auth) base = { ...base, ...profile.auth }
    } catch {}
    const gw = await fetchGatewayUrl(consoleUrl)
    base = {
      ...base,
      accountId: profile.username || usernameHint || "",
      username: profile.username || usernameHint || "",
      userId: profile.userId || "",
      gatewayUrl: gw || DEFAULT_GATEWAY,
      consoleUrl,
    }
    let apiKey = String(providedKey || "").trim()
    if (apiKey) {
      const p = await probeKey(base.gatewayUrl, apiKey)
      if (!p.ok) throw new Error(`提供的 API Key 被 APIQIK 拒绝（HTTP ${p.status}）`)
      base = { ...base, apiKey, keyId: "", keyName: "自定义 API Key" }
    } else {
      base = await ensureApiKey(base)
    }
    if (!base.apiKey) throw new Error("登录成功，但账号下没有可用的 API Key")
    return base
  }

  // ---- 插件内验证码登录页 ----------------------------------------------------
  //
  // APIQIK 发验证码要过 GeeTest v4 滑块（/api/account/verification/send 带 captchaToken）。
  // 插件在 127.0.0.1 起一个临时页，把滑块和验证码都放在页里完成，再把拿到的人机校验
  // token 交给插件去调发码接口，用户不用去官网。页面地址带一次性 pageKey，只给本机用。

  const pageKey = () => randomBytes(12).toString("hex")
  const escHtml = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c])

  function codeLoginPageHtml(settings, key, prefill) {
    const gt = escHtml(settings.geetestCaptchaId || "")
    const ts = escHtml(settings.turnstileSiteKey || "")
    const provider = escHtml(settings.captchaProvider || "")
    const captchaOn = settings.captchaEnabled === true
    const target = escHtml(prefill?.target || "")
    const accountType = escHtml(String(prefill?.accountType || "1"))
    const title = "APIQIK 验证码登录"
    const gtScript = settings.captchaProvider === "geetest" ? '<script src="https://static.geetest.com/v4/gt4.js"></script>\n<script>window.addEventListener("load",()=>setTimeout(()=>{try{if(typeof window.initGeetest4==="function")window.__gtInit&&window.__gtInit();else{const m=document.getElementById("msg");if(m){m.textContent="滑块脚本未加载成功，请刷新重试";m.className="err"}}}catch(e){}},0))</script>' : ""
    return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>${gtScript}
<style>
  :root { color-scheme: light dark; }
  body { margin:0; min-height:100vh; display:grid; place-items:center; font:15px/1.6 system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif; background:#111418; color:#e9ecef; }
  main { width:min(380px, 92vw); padding:26px 24px; border-radius:16px; background:#1a1f26; box-shadow:0 10px 40px rgba(0,0,0,.35); }
  h1 { font-size:18px; margin:0 0 4px; font-weight:600; }
  p.sub { margin:0 0 18px; color:#98a2b3; font-size:13px; }
  label { display:block; font-size:13px; color:#c3cad3; margin:12px 0 5px; }
  input, select { width:100%; box-sizing:border-box; height:38px; padding:0 10px; border-radius:9px; border:1px solid #35404d; background:#12161b; color:#e9ecef; font-size:14px; outline:none; }
  input:focus, select:focus { border-color:#5b8cff; }
  .row { display:flex; gap:8px; }
  .row input { flex:1; }
  button { height:40px; padding:0 16px; border-radius:10px; border:0; background:#4f7cff; color:#fff; font-size:14px; font-weight:600; cursor:pointer; }
  button:disabled { opacity:.45; cursor:not-allowed; }
  button.ghost { height:38px; background:#273140; color:#dbe2ea; font-weight:500; white-space:nowrap; }
  #cap { margin:14px 0 2px; min-height:50px; }
  #msg { margin-top:14px; font-size:13px; min-height:18px; }
  #msg.err { color:#ff6b6b; } #msg.ok { color:#3ecf8e; }
  .tip { margin-top:16px; font-size:12px; color:#7d8794; }
</style></head><body><main>
  <h1>${title}</h1>
  <p class="sub">在下面完成滑块验证并获取验证码，验证后自动登录到 APIQIK 控制台。</p>
  <label>注册邮箱或手机号</label>
  <input id="target" type="text" autocomplete="email" placeholder="you@example.com 或手机号" value="${target}">
  <label>账号类型</label>
  <select id="accountType">
    <option value="1"${accountType === "1" ? " selected" : ""}>普通用户</option>
    <option value="4"${accountType === "4" ? " selected" : ""}>企业管理员</option>
    <option value="5"${accountType === "5" ? " selected" : ""}>企业成员</option>
  </select>
  <div id="cap"></div>
  <div class="row" style="margin-top:12px">
    <input id="code" type="text" inputmode="numeric" autocomplete="one-time-code" placeholder="验证码" disabled>
    <button id="loginBtn" disabled>登录</button>
  </div>
  <div style="margin-top:10px">
    <button id="sendBtn" class="ghost" style="width:100%">获取验证码</button>
  </div>
  <div id="msg"></div>
  <div class="tip">本页只监听本机 127.0.0.1，登录完成后自动关闭；密码不会被保存。</div>
</main>
<script>
const KEY = ${JSON.stringify(key)};
const CAPTCHA_ON = ${captchaOn ? "true" : "false"};
const PROVIDER = ${JSON.stringify(provider)};
const GT_ID = ${JSON.stringify(gt)};
const TS_KEY = ${JSON.stringify(ts)};
const $ = (id) => document.getElementById(id);
const msg = (t, cls) => { const m = $("msg"); m.textContent = t || ""; m.className = cls || ""; };
let token = "";
let captcha = null;
let tsRendered = false;
let pendingSend = false;
let sending = false;

function ready(state) {
  if (state === true) $("sendBtn").disabled = false;
  if (state === false) $("sendBtn").disabled = true;
}
function resetCaptcha() {
  token = "";
  pendingSend = false;
  if (CAPTCHA_ON && PROVIDER === "geetest") { try { captcha && captcha.reset && captcha.reset(); } catch {} }
  if (CAPTCHA_ON && PROVIDER === "turnstile" && window.turnstile && tsRendered) { try { window.turnstile.reset(); } catch {} }
  ready(true);
}
function setToken(t) { token = t || ""; }

function initCaptcha() {
  if (!CAPTCHA_ON) { ready(true); return; }
  if (PROVIDER === "geetest") {
    if (typeof initGeetest4 !== "function") { msg("滑块脚本未加载成功，请刷新重试", "err"); return; }
    initGeetest4({ captchaId: GT_ID, product: "bind", language: "zh" }, (cap) => {
      captcha = cap;
      cap.onReady(() => ready(true));
      cap.onSuccess(() => {
        const v = cap.getValidate();
        setToken(v ? JSON.stringify({ lot_number: v.lot_number, captcha_output: v.captcha_output, pass_token: v.pass_token, gen_time: v.gen_time }) : "");
        if (token && pendingSend) { pendingSend = false; doSend(); }
      });
      cap.onError(() => { token = ""; pendingSend = false; ready(true); });
      cap.onClose(() => { token = ""; pendingSend = false; ready(true); });
      cap.appendTo("#cap");
    });
  } else if (PROVIDER === "turnstile") {
    const render = () => {
      if (window.turnstile && !tsRendered) {
        tsRendered = true;
        window.turnstile.render("#cap", { sitekey: TS_KEY, language: "zh-cn", callback: (t) => { setToken(t); if (token && pendingSend) { pendingSend = false; doSend(); } }, "expired-callback": () => setToken(""), "error-callback": () => { setToken(""); pendingSend = false; ready(true); } });
      }
    };
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.onload = render; document.head.appendChild(s);
    if (window.turnstile) render();
    ready(true);
  } else {
    $("cap").innerHTML = '<span style="color:#ff8b8b;font-size:13px">当前站点的人机验证方式暂不支持内嵌，请用「控制台账号密码登录」或官网获取验证码。</span>';
    ready(true);
  }
}

async function api(path, body) {
  const r = await fetch(path + "?k=" + encodeURIComponent(KEY), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || ("HTTP " + r.status));
  return j;
}

async function doSend() {
  if (sending) return;
  const target = $("target").value.trim();
  const accountType = Number($("accountType").value || 1);
  if (!target) { msg("请填写邮箱或手机号", "err"); resetCaptcha(); return; }
  sending = true; ready(false);
  msg("正在发送验证码…");
  try {
    await api("/send", { target, accountType, captchaToken: token });
    msg("验证码已发送，请查收邮箱/短信后填入。", "ok");
    $("code").disabled = false;
    $("loginBtn").disabled = false;
    $("code").focus();
    $("sendBtn").textContent = "重新获取验证码";
    resetCaptcha();
  } catch (e) {
    msg(e.message || "发送失败", "err");
    resetCaptcha();
  } finally {
    sending = false;
  }
}

$("sendBtn").onclick = () => {
  if (sending) return;
  const target = $("target").value.trim();
  if (!target) { msg("请填写邮箱或手机号", "err"); return; }
  if (!CAPTCHA_ON) { doSend(); return; }
  if (token) { doSend(); return; }
  pendingSend = true;
  msg("请完成滑块验证…");
  if (PROVIDER === "geetest" && captcha) { try { captcha.showCaptcha(); } catch (e) { msg("无法弹出滑块，请刷新重试", "err"); pendingSend = false; } }
  else if (PROVIDER === "turnstile" && window.turnstile) { try { window.turnstile.execute(); } catch { pendingSend = false; } }
  else { msg("滑块尚未就绪，请稍候再试", "err"); pendingSend = false; }
};

$("loginBtn").onclick = async () => {
  const target = $("target").value.trim();
  const code = $("code").value.trim();
  const accountType = Number($("accountType").value || 1);
  if (!target) { msg("请填写邮箱或手机号", "err"); return; }
  if (!code) { msg("请填写验证码", "err"); return; }
  $("loginBtn").disabled = true;
  msg("正在登录…");
  try {
    const r = await api("/login", { target, code, accountType });
    msg("登录成功：" + (r.user || target) + "，可以关闭本页回到 magpie 了。", "ok");
    $("sendBtn").disabled = true;
    $("code").disabled = true;
  } catch (e) {
    msg(e.message || "登录失败", "err");
    $("loginBtn").disabled = false;
  }
};

window.__gtInit = initCaptcha;
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initCaptcha); else initCaptcha();
</script>
</body></html>`
  }

  async function startCodeLoginPage(consoleUrl, settings, prefill) {
    const key = pageKey()
    const result = { done: null }
    let resolveLogin, rejectLogin
    const loginPromise = new Promise((resolve, reject) => { resolveLogin = resolve; rejectLogin = reject })

    const send = (res, status, type, body) => {
      res.writeHead(status, { "content-type": type, "cache-control": "no-store" })
      res.end(body)
    }
    const readJson = (req) => new Promise((resolve) => {
      let b = ""
      req.on("data", (c) => { b += c; if (b.length > 65536) req.destroy() })
      req.on("end", () => { try { resolve(JSON.parse(b || "{}")) } catch { resolve({}) } })
    })
    const localOrigin = (req) => {
      const o = req.headers.origin
      return !o || /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(String(o))
    }

    const server = createServer(async (req, res) => {
      const url = new URL(req.url, "http://127.0.0.1")
      if (url.pathname !== "/" && req.method !== "OPTIONS" && url.searchParams.get("k") !== key) {
        send(res, 403, "text/plain", "forbidden")
        return
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "access-control-allow-origin": "*", "access-control-allow-headers": "content-type", "access-control-allow-methods": "GET,POST,OPTIONS" })
        res.end()
        return
      }
      if (url.pathname === "/") {
        send(res, 200, "text/html; charset=utf-8", codeLoginPageHtml(settings, key, prefill))
        return
      }
      if ((url.pathname === "/send" || url.pathname === "/login") && req.method === "POST") {
        if (!localOrigin(req)) { send(res, 403, "application/json", JSON.stringify({ error: "forbidden origin" })); return }
        const body = await readJson(req)
        try {
          if (url.pathname === "/send") {
            await sendVerificationCode(consoleUrl, body.target, body.accountType, body.captchaToken)
            send(res, 200, "application/json", JSON.stringify({ ok: true }))
          } else {
            const tokens = await loginCode(consoleUrl, body.target, body.code, Number(body.accountType) || 1)
            const a = await finishLogin(consoleUrl, tokens, String(body.target || ""), prefill?.apiKey || "")
            if (!a.apiKey) throw new Error("登录成功，但账号下没有可用的 API Key")
            result.done = a
            send(res, 200, "application/json", JSON.stringify({ ok: true, user: a.username || a.accountId || String(body.target || "") }))
            resolveLogin(a)
          }
        } catch (e) {
          send(res, 400, "application/json", JSON.stringify({ error: e?.message || String(e) }))
        }
        return
      }
      send(res, 404, "text/plain", "not found")
    })

    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
    const port = server.address().port
    let closed = false
    const close = () => { if (closed) return; closed = true; try { server.close() } catch {}; try { server.closeAllConnections?.() } catch {} }
    const timer = setTimeout(close, 9 * 60 * 1000)
    timer.unref?.()

    return {
      url: `http://127.0.0.1:${port}/?k=${key}`,
      wait: () => loginPromise,
      close,
      cancel: () => { close(); const err = new Error("cancelled"); err.cancelled = true; rejectLogin(err) },
    }
  }

  // ---- 卡片按钮 -------------------------------------------------------------

  const ACT_ROTATE = {
    id: "rotatekey",
    label: "换一把 API Key",
    labels: { zh: "换一把 API Key", "zh-TW": "換一把 API Key", en: "Switch API key" },
    confirm: "切换到本账号另一把可用的 magpie-* Key（没有则新建一把）；原 Key 不会被删除。",
    confirms: { zh: "切换到本账号另一把可用的 magpie-* Key（没有则新建一把）；原 Key 不会被删除。" },
  }
  const ACT_KEYS = {
    id: "keys",
    label: "在控制台管理 Key",
    labels: { zh: "在控制台管理 Key", "zh-TW": "在控制台管理 Key", en: "Manage keys in console" },
  }
  const actionsFor = (auth) => {
    if (!cardActions) return []
    return auth?.type === "api" ? [ACT_KEYS] : [ACT_ROTATE, ACT_KEYS]
  }

  // ---- 插件导出 -------------------------------------------------------------

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[ID] ?? {}
      cfg.provider[ID] = {
        name: was.name || "APIQIK（公司）",
        npm: NPM,
        api: `${gatewayUrlOf(options, {})}/v1`,
        website: was.website || consoleUrlOf(options, {}),
        keysUrl: was.keysUrl || `${consoleUrlOf(options, {})}/console/token`,
        ...was,
        models: { ...BUILTIN_MODELS, ...(was.models ?? {}) },
      }
    },

    auth: {
      provider: ID,
      refreshLead: EARLY_MS,
      rotating: true,

      same: (a, b) => {
        if (!a || !b) return undefined
        if ((a.type || "") === "api" || (b.type || "") === "api") {
          if ((a.type || "") === "api" && (b.type || "") === "api") return apiKeyOf(a) === apiKeyOf(b)
          return false
        }
        if (a.userId && b.userId) return String(a.userId) === String(b.userId)
        const ua = whoOf(a).toLowerCase()
        const ub = whoOf(b).toLowerCase()
        if (ua && ub) return ua === ub
        return undefined
      },

      async refresh(auth) {
        if (!oauthOf(auth)) return undefined
        if (auth.expires && auth.expires - Date.now() > EARLY_MS) return undefined
        const next = await renewAuth(auth, true)
        if (!next) return undefined
        return { access: next.access, refresh: next.refresh, expires: next.expires }
      },

      async loader(getAuth) {
        const auth = await getAuth()
        const key = apiKeyOf(auth)
        if (!key) return {}
        const gateway = gatewayUrlOf(options, auth)
        // 登录态可用时顺便刷新价目表（15 分钟一次，失败保持旧表）
        if (auth.type === "oauth") refreshPricing(consoleUrlOf(options, auth))
        // 记录/改写响应的 usage.credit（按控制台账单价目算每次调用的积分消耗）
        const modelOfBody = (body) => {
          if (typeof body !== "string" || !body) return ""
          try { return String(JSON.parse(body)?.model || "") } catch { return "" }
        }
        const patchJson = (jsonText, model) => {
          try {
            const j = JSON.parse(jsonText)
            const u = j?.usage
            if (u && model) {
              const credit = creditsOf(model, u)
              if (credit !== undefined) {
                u.credit = credit
                return JSON.stringify(j)
              }
            }
          } catch {}
          return jsonText
        }
        const patchSseLine = (line, model) => {
          if (!line.startsWith("data:")) return line
          const payload = line.slice(5).trim()
          if (!payload || payload === "[DONE]") return line
          try {
            const j = JSON.parse(payload)
            const u = j?.usage
            if (u && model) {
              const credit = creditsOf(model, u)
              if (credit !== undefined) {
                u.credit = credit
                return "data: " + JSON.stringify(j)
              }
            }
          } catch {}
          return line
        }
        const wrapResponse = async (res, model) => {
          if (!res.ok || !model) return res
          const ct = (res.headers.get("content-type") || "").toLowerCase()
          if (ct.includes("text/event-stream")) {
            if (!res.body) return res
            const decoder = new TextDecoder()
            const encoder = new TextEncoder()
            let buf = ""
            const transform = new TransformStream({
              transform(chunk, controller) {
                buf += decoder.decode(chunk, { stream: true })
                let idx
                while ((idx = buf.indexOf("\n")) >= 0) {
                  const line = buf.slice(0, idx)
                  buf = buf.slice(idx + 1)
                  controller.enqueue(encoder.encode(patchSseLine(line, model) + "\n"))
                }
              },
              flush(controller) {
                buf += decoder.decode()
                if (buf) controller.enqueue(encoder.encode(patchSseLine(buf, model)))
              },
            })
            const headers = new Headers(res.headers)
            headers.delete("content-length")
            return new Response(res.body.pipeThrough(transform), { status: res.status, statusText: res.statusText, headers })
          }
          if (ct.includes("application/json")) {
            const text = await res.text()
            const patched = patchJson(text, model)
            const headers = new Headers(res.headers)
            headers.set("content-length", String(new TextEncoder().encode(patched).length))
            return new Response(patched, { status: res.status, statusText: res.statusText, headers })
          }
          return res
        }
        const doFetch = async (input, init) => {
          const res = await fetch(input, init)
          if (res.status !== 401 || auth.type !== "oauth") return res
          try {
            const body = init.body
            const rewindable = body == null || typeof body === "string" || body instanceof ArrayBuffer || ArrayBuffer.isView(body)
            if (!rewindable) return res
            const latest = (await readStoredAuth(auth)) || auth
            const fresh = await freshAuth(latest)
            const next = await rotateKey(fresh)
            if (!next?.apiKey || next.apiKey === key) return res
            await saveAuth(next)
            const h = new Headers(init.headers || {})
            h.set("Authorization", `Bearer ${next.apiKey}`)
            return await fetch(input, { ...init, headers: h })
          } catch {
            return res
          }
        }
        return {
          baseURL: `${gateway}/v1`,
          apiKey: key,
          async fetch(input, init = {}) {
            const model = modelOfBody(init.body)
            // 请求里带模型名（用于补 usage.credit）；若 input 是 Request 对象则也尝试读取
            let extraModel = model
            if (!extraModel && typeof input !== "string" && input?.clone) {
              try {
                const clone = input.clone()
                const txt = await clone.text()
                extraModel = modelOfBody(txt)
              } catch {}
            }
            const res = await doFetch(input, init)
            return await wrapResponse(res, extraModel)
          },
        }
      },

      async usage(getAuth) {
        const auth = await getAuth()
        if (!auth) return { error: "尚未登录 APIQIK", signIn: "kept" }
        const actions = actionsFor(auth)
        if (auth.type === "api") {
          return {
            kind: "balance",
            plan: "API Key",
            user: auth.accountId || maskKey(apiKeyOf(auth)),
            windows: [],
            error: "API Key 登录只用于调用模型；积分余额需要控制台账号登录",
            signIn: "kept",
            actions,
          }
        }
        if (!oauthOf(auth)) {
          return { error: "登录信息不完整，请重新登录 APIQIK 控制台", signIn: "expired", actions }
        }
        try {
          let a = auth
          let renewed = false
          if (a.expires && a.expires - Date.now() <= EARLY_MS) {
            const n = await renewAuth(a, false)
            if (n && n.access) {
              if (n.access !== a.access) renewed = true
              a = n
            }
          }
          let res = await consoleCall(a, "/api/console/wallet/balance")
          if (res.renewed) renewed = true
          a = res.auth
          const w = res.body?.data?.wallet
          if (!w) throw new Error("APIQIK 控制台没有返回钱包数据")
          const left = microsPoints(w.balanceMicros)
          const used = microsPoints(w.consumedMicros)
          const total = left + used
          // 一个「积分」窗口：已用 / 总量，magpie 自己算占比、画进度条和历史曲线
          const windows =
            total > 0
              ? [
                  {
                    name: "Credits",
                    used: (used / total) * 100,
                    amount: used,
                    limit: total,
                    unit: "credits",
                  },
                ]
              : []
          return {
            kind: "balance",
            plan: keyDisplay(a),
            user: whoOf(a) || a.userId || "",
            windows,
            ...(total > 0 ? {} : { balance: `剩余 ${left} credits` }),
            signIn: renewed ? "renewed" : "kept",
            actions,
          }
        } catch (e) {
          return {
            error: e?.message || String(e),
            user: whoOf(auth) || auth.userId || "",
            plan: keyDisplay(auth),
            signIn: e?.signIn === "expired" ? "expired" : "kept",
            actions,
          }
        }
      },

      async action(getAuth, provider, { id } = {}) {
        const auth = await getAuth()
        if (id === "keys") {
          const consoleUrl = consoleUrlOf(options, auth)
          return { url: `${consoleUrl}/console/token` }
        }
        if (id !== "rotatekey") throw new Error(`APIQIK 卡片没有操作 ${JSON.stringify(String(id))}`)
        if (!oauthOf(auth)) throw new Error("只有控制台账号登录才能创建 API Key")
        try {
          const fresh = await freshAuth(auth)
          const next = await rotateKey(fresh)
          if (!(await saveAuth(next))) throw new Error("新 API Key 已生成，但保存到 magpie 失败；请在控制台令牌页查看")
          return {
            message: `已切换到 ${keyDisplay(next)}${next.keyName ? `（${next.keyName}）` : ""}`,
            messages: { zh: `已切换到 ${keyDisplay(next)}${next.keyName ? `（${next.keyName}）` : ""}` },
          }
        } catch (e) {
          throw e?.signIn === "expired" ? Object.assign(e, { message: "APIQIK 控制台登录已失效，请重新登录" }) : e
        }
      },

      methods: [
        {
          type: "oauth",
          label: "APIQIK 控制台账号密码登录（自动创建 API Key）",
          prompts: [
            { type: "text", key: "username", message: "控制台用户名", validate: (v) => (String(v ?? "").trim() ? undefined : "需要用户名") },
            { type: "password", key: "password", message: "控制台密码（只用于本次登录，不会保存）", validate: (v) => (String(v ?? "").trim() ? undefined : "需要密码") },
            { type: "password", key: "apiKey", message: "已有 API Key（可选；留空则登录后自动创建或复用）", placeholder: "sk-..." },
          ],
          authorize: async (inputs) => {
            const username = String(inputs?.username ?? "").trim()
            const pw = String(inputs?.password ?? "")
            const apiKeyInput = String(inputs?.apiKey ?? "").trim()
            if (!username || !pw) throw new Error("请填写控制台用户名和密码")
            return {
              url: "",
              instructions: "正在用 APIQIK 控制台账号密码登录…",
              method: "auto",
              opened: true,
              callback: async () => {
                try {
                  const consoleUrl = consoleUrlOf(options, {})
                  const tokens = await loginPassword(consoleUrl, username, pw)
                  const a = await finishLogin(consoleUrl, tokens, username, apiKeyInput)
                  return { ...a, type: "success" }
                } catch (e) {
                  return { type: "failed", error: e?.message || String(e) }
                }
              },
            }
          },
        },
        {
          type: "oauth",
          label: "APIQIK 邮箱/手机验证码登录（插件内完成滑块和验证码）",
          prompts: [
            { type: "text", key: "target", message: "注册邮箱或手机号", validate: (v) => (String(v ?? "").trim() ? undefined : "需要邮箱或手机号") },
            {
              type: "select",
              key: "accountType",
              message: "账号类型",
              options: [
                { label: "普通用户", value: "1" },
                { label: "企业管理员", value: "4" },
                { label: "企业成员", value: "5" },
              ],
            },
            { type: "password", key: "apiKey", message: "已有 API Key（可选；留空则登录后自动创建或复用）", placeholder: "sk-..." },
          ],
          authorize: async (inputs) => {
            const target = String(inputs?.target ?? "").trim()
            const accountType = Number(inputs?.accountType || 1)
            const apiKeyInput = String(inputs?.apiKey ?? "").trim()
            if (!target) throw new Error("请填写邮箱或手机号")
            const consoleUrl = consoleUrlOf(options, {})
            const settings = await fetchSiteInfo(consoleUrl)
            const page = await startCodeLoginPage(consoleUrl, settings, { target, accountType, apiKey: apiKeyInput })
            return {
              url: page.url,
              instructions: "已打开本机登录页：完成滑块验证、获取并填入验证码后会自动完成登录。页面只监听 127.0.0.1，完成后关闭。",
              method: "auto",
              opened: false,
              cancel: () => page.cancel(),
              callback: async () => {
                try {
                  const a = await page.wait()
                  return { ...a, type: "success" }
                } catch (e) {
                  if (e?.cancelled) throw new DOMException("the sign-in was cancelled", "AbortError")
                  return { type: "failed", error: e?.message || String(e) }
                } finally {
                  page.close()
                }
              },
            }
          },
        },
        {
          type: "api",
          label: "API Key（只调用模型，不查积分）",
          prompts: [
            { type: "text", key: "name", message: "给这把 Key 起个名字（可选，用于区分多把 Key）", placeholder: "例如：公司-主力" },
            { type: "password", key: "apiKey", message: "APIQIK API Key", placeholder: "sk-...", validate: (v) => (String(v ?? "").trim() ? undefined : "需要 API Key") },
          ],
          authorize: async (inputs) => {
            const apiKey = String(inputs?.apiKey ?? "").trim()
            const name = String(inputs?.name ?? "").trim()
            if (!apiKey) return { type: "failed", error: "请填写 API Key" }
            const cu = consoleUrlOf(options, {})
            const gw = (await fetchGatewayUrl(cu)) || DEFAULT_GATEWAY
            const p = await probeKey(gw, apiKey)
            if (!p.ok) return { type: "failed", error: `APIQIK 拒绝了这把 API Key（HTTP ${p.status}）` }
            const label = name || maskKey(apiKey)
            return {
              type: "success",
              key: apiKey,
              accountId: label,
              metadata: { label, email: label, gatewayUrl: gw },
            }
          },
        },
      ],
    },

    provider: {
      id: ID,
      async models(provider, { auth } = {}) {
        let key = apiKeyOf(auth)
        if (!key) return fellBack(provider.models)
        const gateway = gatewayUrlOf(options, auth)
        const listModels = async (k) => {
          const res = await fetch(`${gateway}/v1/models`, {
            headers: { Authorization: `Bearer ${k}`, accept: "application/json" },
            signal: AbortSignal.timeout(15000),
          })
          if (!res.ok) return { status: res.status, list: null }
          const body = await res.json().catch(() => null)
          const list = Array.isArray(body?.data) ? body.data : []
          return { status: res.status, list }
        }
        let result = await listModels(key).catch(() => ({ status: 0, list: null }))
        if (result.status === 401 && auth?.type === "oauth") {
          // 这把 Key 被拒了，但控制台登录还在：自动切另一把/新建一把再列
          try {
            const fresh = await freshAuth(auth)
            const next = await rotateKey(fresh)
            if (next?.apiKey && next.apiKey !== key) {
              await saveAuth(next)
              key = next.apiKey
              result = await listModels(key).catch(() => ({ status: 0, list: null }))
            }
          } catch {}
        }
        if (result.status === 401 || result.status === 403) {
          const err = new Error(`APIQIK 拒绝了这把 API Key（HTTP ${result.status}）`)
          err.signIn = "expired"
          throw err
        }
        if (!result.list || !result.list.length) return fellBack(provider.models)
        const out = {}
        for (const m of result.list) {
          const id = String(m?.id ?? "")
          if (!id) continue
          const builtin = BUILTIN_MODELS[id]
          const row = builtin || modelRow(id, m.name || id)
          out[id] = {
            ...row,
            id,
            name: builtin?.name || m.name || id,
            api: { id, url: `${gateway}/v1`, npm: NPM },
          }
        }
        return out
      },
    },
  }
}

export default ApiqikAuthPlugin
