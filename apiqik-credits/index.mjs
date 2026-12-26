// APIQIK（公司网关）控制台积分查询：总积分、已用、剩余。
//
// 运行在 magpie 的插件宿主里，起一个只监听 127.0.0.1 的小服务：
//   GET  /balance          给 magpie 的「Balance URL / Balance field」用，返回钱包 JSON
//   GET  /                 登录页（用户名 + 密码，换取控制台令牌）
//   POST /api/login        登录
//   POST /api/logout       退出
//   GET  /apiqik-credits/status  当前登录与余额
//
// 控制台令牌（access 30 分钟过期，refresh 一次性轮换）保存在 magpie 配置目录的
// apiqik-credits.json（0600），过期前自动用 refresh 续期；续期失败时卡片提示重新登录。

import { createServer } from "node:http"
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, chmodSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const SERVICE = "apiqik-credits"
const DEFAULT_PORT = 3496
const DEFAULT_CONSOLE = "https://test.apiqik-next-web.apiqik.com"

// ---- 配置目录与状态文件 ------------------------------------------------------

function configDir() {
  if (process.env.MAGPIE_CONFIG_DIR) return process.env.MAGPIE_CONFIG_DIR
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg) return join(xdg, "magpie")
  return join(homedir(), ".config", "magpie")
}

const STATE_FILE = () => join(configDir(), "apiqik-credits.json")
const LOCK_FILE = () => join(configDir(), "apiqik-credits.lock")

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE(), "utf8"))
  } catch {
    return {}
  }
}

function writeState(next) {
  const file = STATE_FILE()
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + ".tmp"
  writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 })
  chmodSync(tmp, 0o600)
  renameSync(tmp, file)
}

const consoleUrl = (st) => String(process.env.APIQIK_CONSOLE_URL || st.consoleUrl || DEFAULT_CONSOLE).replace(/\/+$/, "")

// ---- 令牌检查与续期 ---------------------------------------------------------

function jwtExpMs(token) {
  try {
    const part = String(token).split(".")[1]
    if (!part) return 0
    const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (part.length % 4)) % 4)
    const payload = JSON.parse(Buffer.from(b64, "base64").toString("utf8"))
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0
  } catch {
    return 0
  }
}

const expiryFrom = (auth, fallbackAccess) => {
  let ms = 0
  if (typeof auth.expiresAt === "string") ms = Date.parse(auth.expiresAt) || 0
  if (!ms) ms = Date.parse(auth.expires_at || "") || 0
  if (!ms) ms = jwtExpMs(auth.accessToken || auth.access_token || fallbackAccess || "")
  return ms || Date.now() + 25 * 60 * 1000
}

class LoginRequired extends Error {}
class ConsoleError extends Error {}

async function httpJson(url, init, ms = 15000) {
  let res
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(ms) })
  } catch (e) {
    throw new ConsoleError(`无法连接 APIQIK 控制台（${url}）：${e?.message || e}`)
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

// acquireLock：跨进程互斥（magpie 的 app 与 CLI 各有一个插件宿主）。
async function acquireLock(ms = 12000) {
  const file = LOCK_FILE()
  mkdirSync(dirname(file), { recursive: true })
  const deadline = Date.now() + ms
  for (;;) {
    try {
      const fd = openSync(file, "wx", 0o600)
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
      closeSync(fd)
      return () => {
        try { unlinkSync(file) } catch {}
      }
    } catch (e) {
      if (e?.code !== "EEXIST") throw e
      try {
        const st = statSync(file)
        if (Date.now() - st.mtimeMs > 60000) { unlinkSync(file); continue }
      } catch {}
      if (Date.now() > deadline) throw new ConsoleError("控制台令牌锁超时，请稍后再试")
      await new Promise((r) => setTimeout(r, 150 + Math.random() * 150))
    }
  }
}

let refreshing = null

// refreshToken：在线程内合并并发，跨进程用锁文件。force 为 true 时忽略当前 access 是否仍有效。
async function ensureAccess(force = false) {
  const st = readState()
  if (!st.accessToken || !st.refreshToken) throw new LoginRequired("尚未登录 APIQIK 控制台")
  const now = Date.now()
  const at = Number(st.expiresAt || 0) || jwtExpMs(st.accessToken)
  if (!force && at - now > 60000) return st.accessToken
  if (refreshing) return refreshing
  refreshing = (async () => {
    const unlock = await acquireLock()
    try {
      const cur = readState()
      const curAt = Number(cur.expiresAt || 0) || jwtExpMs(cur.accessToken || "")
      // 另一个进程已经续期过
      if (cur.accessToken && curAt - Date.now() > 60000 && !(force && cur.accessToken === st.accessToken)) {
        return cur.accessToken
      }
      if (!cur.refreshToken) throw new LoginRequired("登录已过期，请重新登录 APIQIK 控制台")
      const r = await httpJson(consoleUrl(cur) + "/api/account/token/refresh", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ refresh_token: cur.refreshToken }),
      })
      const auth = r.body?.data?.auth
      if (r.status !== 200 || !r.body?.success || !auth?.accessToken || !auth?.refreshToken) {
        throw new LoginRequired(`登录已失效（${r.body?.message || "HTTP " + r.status}），请重新登录 APIQIK 控制台`)
      }
      const next = {
        ...cur,
        accessToken: auth.accessToken,
        refreshToken: auth.refreshToken,
        expiresAt: expiryFrom(auth, auth.accessToken),
        updatedAt: new Date().toISOString(),
      }
      writeState(next)
      return next.accessToken
    } finally {
      unlock()
    }
  })().finally(() => { refreshing = null })
  return refreshing
}

// ---- APIQIK 控制台 ----------------------------------------------------------

async function login(username, password) {
  if (!username || !password) throw new ConsoleError("请输入用户名和密码")
  const unlock = await acquireLock()
  try {
    const cur = readState()
    const base = consoleUrl(cur)
    const r = await httpJson(base + "/api/account/login", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json", "x-page-path": "/auth/login" },
      body: JSON.stringify({ username: String(username).trim(), password: String(password), portal: "console", rememberMe: true, accountType: 1 }),
    })
    const auth = r.body?.data?.auth
    if (r.status !== 200 || !r.body?.success || !auth?.accessToken || !auth?.refreshToken) {
      throw new ConsoleError(r.body?.message || `登录失败（HTTP ${r.status}）`)
    }
    const next = {
      consoleUrl: base,
      accessToken: auth.accessToken,
      refreshToken: auth.refreshToken,
      expiresAt: expiryFrom(auth, auth.accessToken),
      updatedAt: new Date().toISOString(),
    }
    writeState(next)
    return next
  } finally {
    unlock()
  }
}

function logout() {
  const st = readState()
  writeState({ consoleUrl: consoleUrl(st), updatedAt: new Date().toISOString() })
}

async function wallet() {
  let token = await ensureAccess(false)
  for (let attempt = 0; attempt < 2; attempt++) {
    const st = readState()
    const r = await httpJson(consoleUrl(st) + "/api/console/wallet/balance", {
      headers: { Authorization: "Bearer " + token, accept: "application/json", "x-page-path": "/console/wallet" },
    })
    if (r.status === 200 && r.body?.success && r.body?.data?.wallet) return r.body.data.wallet
    if (r.status === 401 && attempt === 0) {
      token = await ensureAccess(true)
      continue
    }
    if (r.status === 401) throw new LoginRequired("登录已失效，请重新登录 APIQIK 控制台")
    throw new ConsoleError(r.body?.message || `查询余额失败（HTTP ${r.status}）`)
  }
  throw new LoginRequired("登录已失效，请重新登录 APIQIK 控制台")
}

// microsOf：整数形式的百万分之一积分，用 BigInt 避免浮点误差。
function microsOf(v) {
  const s = String(v ?? "0").trim()
  if (/^-?\d+$/.test(s)) return BigInt(s)
  const n = Number(s)
  return Number.isFinite(n) ? BigInt(Math.round(n)) : 0n
}

const toPoints = (micros) => {
  const negative = micros < 0n
  const abs = negative ? -micros : micros
  const whole = abs / 1000000n
  const frac = (abs % 1000000n).toString().padStart(6, "0").replace(/0+$/, "")
  return (negative ? "-" : "") + whole.toString() + (frac ? "." + frac : "")
}

function balancePayload(w) {
  const leftMicros = microsOf(w.balanceMicros ?? w.balance_micros)
  const usedMicros = microsOf(w.consumedMicros ?? w.consumed_micros)
  const totalMicros = leftMicros + usedMicros
  return {
    success: true,
    data: {
      wallet: {
        ...w,
        balanceMicros: leftMicros.toString(),
        consumedMicros: usedMicros.toString(),
      },
      leftMicros: leftMicros.toString(),
      usedMicros: usedMicros.toString(),
      totalMicros: totalMicros.toString(),
      left: Number(toPoints(leftMicros)),
      used: Number(toPoints(usedMicros)),
      total: Number(toPoints(totalMicros)),
      currency: w.currency || "CRD",
    },
  }
}

// ---- 本机 HTTP 服务 ---------------------------------------------------------

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8" }

function loginPage() {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>APIQIK 积分 · 控制台登录</title>
<style>
:root{color-scheme:light dark}body{margin:0;min-height:100vh;display:grid;place-items:center;font:14px/1.6 system-ui,-apple-system,"PingFang SC",sans-serif;background:Canvas;color:CanvasText}
main{width:min(420px,92vw);padding:24px;border:1px solid color-mix(in srgb,CanvasText 14%,transparent);border-radius:12px}
h1{font-size:17px;margin:0 0 4px}p.sub{margin:0 0 18px;opacity:.65;font-size:12px}
label{display:block;font-size:12px;opacity:.75;margin:12px 0 4px}
input{box-sizing:border-box;width:100%;padding:8px 10px;border:1px solid color-mix(in srgb,CanvasText 20%,transparent);border-radius:8px;background:transparent;color:inherit;font:inherit}
button{margin-top:16px;width:100%;padding:9px 12px;border:0;border-radius:8px;background:CanvasText;color:Canvas;font:inherit;font-weight:600;cursor:pointer}
button:disabled{opacity:.5;cursor:default}
.row{display:flex;gap:10px;align-items:center;justify-content:space-between;margin-top:14px;font-size:12px}
.err{color:#d33;min-height:18px;margin-top:10px;font-size:12px;white-space:pre-wrap}
.bal{display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:16px}
.bal div{padding:10px;border-radius:8px;border:1px solid color-mix(in srgb,CanvasText 12%,transparent)}
.bal b{display:block;font-size:20px;font-variant-numeric:tabular-nums}
.bal span{font-size:11px;opacity:.65}
a{color:inherit}
</style></head>
<body><main>
<h1>APIQIK 控制台积分</h1>
<p class="sub">登录后由 magpie 插件在本机自动续期，令牌只保存在这台电脑上（~/.config/magpie/apiqik-credits.json，权限 0600）。不会保存密码。</p>
<div id="loggedOut">
  <form id="form" autocomplete="on">
    <label for="u">用户名</label><input id="u" name="username" autocomplete="username" required>
    <label for="p">密码</label><input id="p" name="password" type="password" autocomplete="current-password" required>
    <button id="go" type="submit">登录</button>
  </form>
  <div class="err" id="err"></div>
</div>
<div id="loggedIn" hidden>
  <div id="who" class="sub"></div>
  <div class="bal">
    <div><span>总积分</span><b id="total">—</b></div>
    <div><span>已用</span><b id="used">—</b></div>
    <div><span>剩余</span><b id="left">—</b></div>
  </div>
  <div class="row"><span id="updated"></span><button id="out" style="width:auto;margin:0;padding:5px 10px;font-weight:500">退出登录</button></div>
  <div class="err" id="err2"></div>
</div>
</main><script>
const $=(id)=>document.getElementById(id);
const fmt=(n)=>{ if(typeof n!=="number"||!Number.isFinite(n)) return "—"; return n.toLocaleString(undefined,{minimumFractionDigits:0,maximumFractionDigits:2}); };
async function load(){
  try{
    const r=await fetch("/apiqik-credits/status",{cache:"no-store"});
    const j=await r.json();
    if(j.loggedIn){
      $("loggedOut").hidden=true; $("loggedIn").hidden=false;
      $("total").textContent=fmt(j.total); $("used").textContent=fmt(j.used); $("left").textContent=fmt(j.left);
      $("who").textContent="控制台账号已登录（用户 ID "+(j.userId||"—")+"）";
      $("updated").textContent=j.updatedAt?"最近续期："+new Date(j.updatedAt).toLocaleString():"";
      $("err2").textContent=j.error||"";
    }else{
      $("loggedOut").hidden=false; $("loggedIn").hidden=true;
      $("err").textContent=j.error||"";
    }
  }catch(e){ $("err").textContent=String(e); }
}
$("form").addEventListener("submit", async (e)=>{
  e.preventDefault();
  const go=$("go"); go.disabled=true; $("err").textContent="";
  try{
    const r=await fetch("/api/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username:$("u").value,password:$("p").value})});
    const j=await r.json();
    if(!r.ok||!j.ok){ throw new Error(j.error||("登录失败（HTTP "+r.status+"）")); }
    $("p").value=""; await load();
  }catch(err){ $("err").textContent=err.message||String(err); }
  finally{ go.disabled=false; }
});
$("out").addEventListener("click", async ()=>{ await fetch("/api/logout",{method:"POST"}); await load(); });
load();
setInterval(load, 15000);
</script></body></html>`
}

function startServer(port, input) {
  let actualPort = 0
  const localHosts = () => [`127.0.0.1:${actualPort}`, `localhost:${actualPort}`]
  const allowedOrigins = () => [`http://127.0.0.1:${actualPort}`, `http://localhost:${actualPort}`]

  const send = (res, status, body, type = "application/json; charset=utf-8") => {
    const data = typeof body === "string" || body instanceof Uint8Array ? body : JSON.stringify(body)
    res.writeHead(status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    })
    res.end(data)
  }

  const readBody = (req, limit = 64 * 1024) =>
    new Promise((resolve, reject) => {
      let n = 0
      const chunks = []
      req.on("data", (c) => {
        n += c.length
        if (n > limit) { reject(new Error("request too large")); req.destroy(); return }
        chunks.push(c)
      })
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
      req.on("error", reject)
    })

  const server = createServer(async (req, res) => {
    try {
      const host = String(req.headers.host || "").toLowerCase()
      if (!localHosts().includes(host)) return send(res, 403, { error: "invalid host" })
      const url = new URL(req.url || "/", `http://${host}`)
      const p = url.pathname
      const origin = req.headers.origin
      if (req.method === "POST" && origin && !allowedOrigins().includes(origin)) return send(res, 403, { error: "cross-origin request refused" })

      if (p === "/" && req.method === "GET") return send(res, 200, loginPage(), MIME[".html"])
      if (p === "/apiqik-credits/ping") return send(res, 200, { ok: true, service: SERVICE, port: actualPort })
      if (p === "/apiqik-credits/status" && req.method === "GET") {
        const st = readState()
        if (!st.accessToken || !st.refreshToken) return send(res, 200, { loggedIn: false, error: "尚未登录 APIQIK 控制台，请在下方登录" })
        try {
          const w = balancePayload(await wallet())
          return send(res, 200, { loggedIn: true, total: w.data.total, used: w.data.used, left: w.data.left, userId: w.data.wallet.userId, updatedAt: st.updatedAt || "" })
        } catch (e) {
          const loggedIn = !(e instanceof LoginRequired)
          return send(res, 200, { loggedIn, error: e?.message || String(e) })
        }
      }
      if (p === "/api/login" && req.method === "POST") {
        let body
        try { body = JSON.parse((await readBody(req)) || "{}") } catch { return send(res, 400, { ok: false, error: "请求格式不对" }) }
        try {
          await login(body.username, body.password)
          return send(res, 200, { ok: true })
        } catch (e) {
          return send(res, 401, { ok: false, error: e?.message || String(e) })
        }
      }
      if (p === "/api/logout" && req.method === "POST") {
        logout()
        return send(res, 200, { ok: true })
      }
      if (p === "/balance" && req.method === "GET") {
        try {
          const w = await wallet()
          return send(res, 200, balancePayload(w))
        } catch (e) {
          // 卡片上直接显示原因，便于知道该重新登录
          return send(res, 502, { success: false, error: e?.message || String(e) })
        }
      }
      return send(res, 404, { error: "not found" })
    } catch (e) {
      if (!res.headersSent) send(res, 500, { error: e?.message || String(e) })
      else try { res.end() } catch {}
    }
  })

  const probeSelf = async (p) => {
    try {
      const r = await fetch(`http://127.0.0.1:${p}/apiqik-credits/ping`, { signal: AbortSignal.timeout(800) })
      if (!r.ok) return null
      const j = await r.json()
      return j && j.service === SERVICE ? j : null
    } catch {
      return null
    }
  }

  const bindOnce = (p) => new Promise((resolve, reject) => {
    const cleanup = () => { server.removeListener("listening", onOk); server.removeListener("error", onErr) }
    const onOk = () => { cleanup(); actualPort = server.address().port; resolve(true) }
    const onErr = (e) => {
      cleanup()
      if (e.code === "EADDRINUSE" || e.code === "EACCES") resolve(false)
      else reject(e)
    }
    server.once("listening", onOk)
    server.once("error", onErr)
    server.listen(p, "127.0.0.1")
  })

  ;(async () => {
    const target = port
    const announce = () =>
      console.log(`[${SERVICE}] listening on http://127.0.0.1:${actualPort}/  login: open http://127.0.0.1:${actualPort}/  balance: http://127.0.0.1:${actualPort}/balance`)
    if (await bindOnce(target)) {
      announce()
      return
    }
    const other = await probeSelf(target)
    if (!other) {
      // 端口被别的程序占着：短暂重试，仍不行就报错
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 250))
        if (await bindOnce(target)) { announce(); return }
        if (await probeSelf(target)) { break }
      }
      if (server.listening) return
      console.error(`[${SERVICE}] port ${target} is in use by another program; free it or set APIQIK_CREDITS_PORT`)
      return
    }
    // 另一个 magpie 宿主（app 或 CLI 的插件进程）还占着端口：等它退出后接管，
    // 这样卡片和登录页始终有服务在回答。
    console.log(`[${SERVICE}] port ${target} is served by another magpie host of this plugin; waiting to take over`)
    for (;;) {
      await new Promise((r) => setTimeout(r, 1000))
      try {
        if (await bindOnce(target)) { announce(); return }
      } catch (e) {
        console.error(`[${SERVICE}] takeover failed: ${e?.message || e}`)
        return
      }
    }
  })()
  return server
}

// magpie 插件入口：加载时起本机服务，并返回空 hook（不新增供应商）。
export default {
  id: SERVICE,
  server: async (input, options) => {
    const v = Number(options?.port ?? process.env.APIQIK_CREDITS_PORT ?? DEFAULT_PORT)
    const port = Number.isInteger(v) && v > 0 && v < 65536 ? v : DEFAULT_PORT
    startServer(port, input)
    return {}
  },
}

// 可直接运行：node index.mjs  或  APIQIK_CREDITS_PORT=3496 node index.mjs
import { fileURLToPath } from "node:url"
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const v = Number(process.env.APIQIK_CREDITS_PORT || DEFAULT_PORT)
  console.error(`[${SERVICE}] NOT loaded by magpie; starting standalone on ${v} (login page http://127.0.0.1:${v}/)`)
  startServer(Number.isInteger(v) && v > 0 ? v : DEFAULT_PORT, { directory: configDir() })
}