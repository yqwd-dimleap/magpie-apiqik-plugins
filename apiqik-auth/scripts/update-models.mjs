// 生成 models.json：控制台 /api/public/models 的目录 × 网关 /v1/models 在售清单
// 可选：用 magpie 缓存的 models.dev 目录补充 context / output / reasoning / image
// 用法: node scripts/update-models.mjs [--api-key sk-...] [--models-dev /path/to/models.json]
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const CONSOLE = (process.env.APIQIK_CONSOLE_URL || "https://test.apiqik-next-web.apiqik.com").replace(/\/+$/, "")
const GATEWAY = (process.env.APIQIK_GATEWAY_URL || "https://test.apiqik-kratos.apiqik.com").replace(/\/+$/, "")
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : "" }
const apiKey = arg("--api-key") || process.env.APIQIK_API_KEY || (() => {
  try {
    const pa = JSON.parse(readFileSync(join(homedir(), ".config/magpie/plugin-auth.json"), "utf8"))
    for (const [k, v] of Object.entries(pa)) if (k === "apiqik" || k.startsWith("apiqik#")) { if (v?.apiKey) return v.apiKey; if (v?.key) return v.key }
  } catch {}
  return ""
})()
const modelsDevPath = arg("--models-dev") || process.env.MAGPIE_MODELS_DEV || join(homedir(), ".cache/magpie/models.json")

async function json(url, init) {
  let last
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { ...init, signal: AbortSignal.timeout(30000) })
      if (!r.ok) throw new Error(`${url} HTTP ${r.status}`)
      return await r.json()
    } catch (e) {
      last = e
      await new Promise((r) => setTimeout(r, 500 * (i + 1)))
    }
  }
  throw last
}

const gw = []
if (apiKey) {
  const j = await json(`${GATEWAY}/v1/models`, { headers: { Authorization: `Bearer ${apiKey}`, accept: "application/json" } })
  for (const m of j?.data ?? []) if (m?.id) gw.push(String(m.id))
} else {
  console.error("no API key: use --api-key or APIQIK_API_KEY or a signed-in magpie")
  process.exit(1)
}

const catalog = []
for (let page = 1; page <= 50; page++) {
  const j = await json(`${CONSOLE}/api/public/models?page=${page}&pageSize=100`)
  const list = j?.data?.models ?? []
  catalog.push(...list)
  if (!list.length || catalog.length >= (j?.data?.total ?? 0)) break
}
const byName = new Map(catalog.map((m) => [m.name, m]))

// models.dev 补充：优先厂商自己的目录，其次 llmgateway（覆盖最广的聚合）
let md = null
try { md = JSON.parse(readFileSync(modelsDevPath, "utf8")) } catch {}
const mdIdx = new Map()
if (md) {
  const order = ["openai", "anthropic", "google", "deepseek", "zai", "alibaba", "moonshotai", "volcengine", "xai", "minimax", "baidu", "llmgateway"]
  for (const p of order) for (const [id, m] of Object.entries(md[p]?.models ?? {})) if (!mdIdx.has(id)) mdIdx.set(id, m)
  for (const prov of Object.values(md)) for (const [id, m] of Object.entries(prov?.models ?? {})) if (!mdIdx.has(id)) mdIdx.set(id, m)
}
const candidates = (id) => {
  const out = [id]
  const s = id.replace(/-(thinking|low|medium|high|xhigh|max|fast|pro)$/i, "")
  if (s !== id) out.push(s)
  const s2 = id.replace(/-\d{4}-\d{2}-\d{2}$/, "")
  if (s2 !== id) out.push(s2)
  const s3 = id.replace(/-(\d{4})(\d{2})(\d{2})$/, "")
  if (s3 !== id) out.push(s3)
  const s4 = id.replace(/-\d{8}$/, "")
  if (s4 !== id) out.push(s4)
  return out
}

// 把控制台定价压成运行时算积分用的紧凑表（每 1M token 价，单位为积分/CRD）
const rateNum = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
function compactPricing(p) {
  if (!p || typeof p !== "object") return undefined
  if (p.mode === "token" && p.token) {
    const t = p.token
    return {
      m: "token",
      p: rateNum(t.inputPrice),
      c: rateNum(t.outputPrice),
      cr: rateNum(t.cachedInputPrice),
      cc: rateNum(t.cacheCreationPrice),
      cc1h: rateNum(t.cacheCreation1hPrice),
    }
  }
  if (p.mode === "tiered_expr" && p.tieredExpr) {
    const te = p.tieredExpr
    const tiers = (te.tiers || []).map((t) => ({
      n: t.name || "",
      cond: (t.conditions || []).map((c) => ({ v: c.variable, op: c.operator, th: Number(c.threshold) })),
      r: Object.fromEntries((t.rates || []).map((r) => [r.dimension, rateNum(r.price)])),
    }))
    const sched = (te.timeSchedules || []).map((s) => ({
      tier: s.tierName || "",
      tz: s.timezone || "",
      w: (s.windows || []).map((w) => ({
        wd: w.weekdays,
        s: w.startMinute,
        e: w.endMinute,
      })),
    }))
    return { m: "tiered_expr", tiers, ...(sched.length ? { sched } : {}) }
  }
  return undefined
}

const out = []
for (const id of gw) {
  const m = byName.get(id)
  if (!m) continue
  const caps = Array.isArray(m.capabilities) ? m.capabilities : []
  const has = (k) => caps.some((c) => c === k || String(c).startsWith(k + ":"))
  let kind = "chat"
  if (/whisper|transcrib/i.test(id)) kind = "transcription"
  else if (/(^|-)tts(-|$)/i.test(id)) kind = "speech"
  else if (has("embedding")) kind = "embedding"
  else if (!has("chat") && has("image")) kind = "image"
  else if (!has("chat") && has("video")) kind = "video"
  else if (!has("chat") && (has("audio") || has("music"))) kind = "audio"
  const mm = mdIdx.get(id) || candidates(id).map((c) => mdIdx.get(c)).find(Boolean) || null
  const ctx = (Number.isInteger(m.contextWindow) && m.contextWindow >= 512 ? m.contextWindow : 0) || (mm?.limit?.context || 0)
  const maxOut = (Number.isInteger(m.maxOutputTokens) && m.maxOutputTokens >= 256 ? m.maxOutputTokens : 0) || (mm?.limit?.output || 0)
  const released = (typeof m.releasedAt === "string" ? m.releasedAt.slice(0, 10) : "") || (mm?.release_date || "")
  const row = { id, name: id, kind, context: ctx, released }
  if (maxOut) row.output = maxOut
  if (typeof mm?.reasoning === "boolean") row.reasoning = mm.reasoning
  if (Array.isArray(mm?.modalities?.input)) row.image = mm.modalities.input.includes("image")
  const efforts = Array.isArray(mm?.reasoning_options)
    ? mm.reasoning_options.flatMap((o) => (Array.isArray(o?.values) ? o.values : []))
    : []
  if (efforts.length) row.efforts = [...new Set(efforts)]
  if (kind === "chat") {
    const pr = compactPricing(m.pricing)
    if (pr) row.pricing = pr
  }
  out.push(row)
}
const counts = {}
for (const r of out) counts[r.kind] = (counts[r.kind] || 0) + 1
writeFileSync(join(dirname(new URL(import.meta.url).pathname), "..", "models.json"), JSON.stringify(out, null, 2) + "\n")
console.log(`models.json: ${out.length} rows`, counts, "gateway", gw.length, "catalog", catalog.length, "models.dev", md ? "used" : "none")
