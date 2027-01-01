#!/usr/bin/env node
// browser-admin: MCP (stdio) para administrar los perfiles del Chromium compartido y su emparejamiento con el relay de
// OpenCode Browse que corre en este mismo contenedor (127.0.0.1:19988). Lo sirve supergateway por HTTP a Bifrost.
// El navegador puede estar apagado: browser-power (power.mjs) lo enciende y apaga, y aquí se le pide por su socket.
// Herramientas: browser_power_on, browser_power_off, browser_power_status, browser_profile_add, browser_profile_pair, browser_profiles_list, browser_pair_code, browser_pair_revoke,
// browser_relay_status, browser_signal_start, browser_signal_stop.
import { spawn, execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { request as httpRequest } from "node:http"
import { createInterface } from "node:readline"

const EXT_ID = "mfnicocicmmlkpjnaffgihfjhdgjkdjg"
const CHROME_HOME = "/config"
const USER_DATA = `${CHROME_HOME}/.config/chromium`
const CDP = "http://127.0.0.1:9222"
const PAIR_WAIT_S = 240
// Señal de cortesía: marco por pestaña. El atributo es solo el testigo para casar el id de pestaña del relay con su
// target de CDP; el marco en sí va en un mundo aislado para que la página no lo vea.
const SIGNAL_ATTR = "agentSignal"
const SIGNAL_ID = "opencode-browse-agent-signal"
const SIGNAL_WORLD = "browser-admin-signal"
const SIGNAL_DEFAULT_MIN = 15
const SIGNAL_MAX_MIN = 120
const SIGNAL_LABEL = "🤖 Agente trabajando en esta pestaña · para recuperarla pulsa el icono de OpenCode Browse"

// ---------- utilidades ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const run = (cmd, args, opts = {}) =>
  new Promise((resolve) => {
    execFile(cmd, args, { timeout: 60_000, ...opts }, (err, stdout, stderr) =>
      resolve({ code: err ? (err.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr) }),
    )
  })
const slug = (name) =>
  String(name).normalize("NFKD").replace(/[^\w-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 40)
// Un perfil se nombra como se creó ("ghl-agente") o por su carpeta ("Profile 1").
const hasProfile = (dir) => existsSync(`${USER_DATA}/${dir}/Preferences`)
const profileDir = (name) => {
  if (name === "Default") return "Default"
  const own = `agent-${slug(name)}`
  return !hasProfile(own) && /^[\w][\w .-]*$/.test(name) && hasProfile(name) ? name : own
}

// ---------- encendido ----------
const power = (method, path, body) =>
  new Promise((resolve, reject) => {
    const req = httpRequest({ socketPath: "/run/browser-power/sock", method, path }, async (res) => {
      try {
        let text = ""
        for await (const chunk of res) text += chunk
        const value = JSON.parse(text || "{}")
        res.statusCode === 200 ? resolve(value) : reject(new Error(value.error || `browser-power respondió ${res.statusCode}`))
      } catch (e) {
        reject(new Error(`browser-power se cortó: ${e.message}`))
      }
    })
    req.on("error", (e) => reject(new Error(`browser-power no responde: ${e.message}`)))
    req.end(body ? JSON.stringify(body) : undefined)
  })
/** Enciende si hace falta. Dice si acaba de arrancar con `dir`, que entonces ya tiene ventana. */
const ensureOn = async (dir = "Default") => !(await power("POST", "/on", { profile: dir })).alreadyOn

async function powerOn(names) {
  const wanted = [...new Set((Array.isArray(names) && names.length ? names : ["Default"]).map(String))]
  const dirs = wanted.map(profileDir)
  const missing = wanted.filter((_, i) => dirs[i] !== "Default" && !hasProfile(dirs[i]))
  if (missing.length)
    throw new Error(`No existe el perfil ${missing.join(", ")}. Hay: ${listProfiles().map((p) => p.dir.replace(/^agent-/, "")).join(", ")}. Créalo con browser_profile_add`)
  const fresh = await ensureOn(dirs[0])
  for (const dir of fresh ? dirs.slice(1) : dirs) openInProfile(dir, "about:blank")
  // Un perfil de agente se conecta con su nombre; el principal, con uno que no es de ninguno de ellos.
  const agents = new Set(listProfiles().map((p) => p.dir).filter((dir) => dir.startsWith("agent-")))
  const isHere = (dir) => connected.some((b) => (dir === "Default" ? !agents.has(`agent-${slug(b.name)}`) : [b.name, b.id].some((n) => `agent-${slug(n)}` === dir)))
  let connected = []
  for (let i = 0; i < 40; i++) {
    connected = (await relayBrowsers()).filter((b) => b.connected)
    if (dirs.every(isHere)) break
    await sleep(500)
  }
  return {
    ...(await power("GET", "/status")),
    browsers: connected.map((b) => b.id),
    ...(dirs.every(isHere) ? {} : { note: `Sin conectar al relay: ${wanted.filter((_, i) => !isHere(dirs[i])).join(", ")}. Si nunca se emparejó, usa browser_profile_pair` }),
  }
}

function chromeEnv() {
  // El entorno gráfico (Wayland) del Chromium en marcha: se reutiliza para que el segundo proceso le pase la orden.
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8")
      if (!/chromium/.test(cmd) || /--type=/.test(cmd)) continue
      const env = Object.fromEntries(
        readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").filter(Boolean).map((l) => {
          const i = l.indexOf("=")
          return [l.slice(0, i), l.slice(i + 1)]
        }),
      )
      if (env.WAYLAND_DISPLAY || env.DISPLAY) return env
    } catch {}
  }
  return null
}

function openInProfile(dir, url) {
  const base = chromeEnv()
  if (!base) throw new Error("No encuentro el proceso principal de Chromium (¿está abierto?)")
  const env = { ...base, HOME: CHROME_HOME }
  const child = spawn(
    "/usr/bin/wrapped-chromium",
    ["--enable-features=UseOzonePlatform", "--ozone-platform=wayland", `--profile-directory=${dir}`, url],
    { env, detached: true, stdio: "ignore" },
  )
  child.unref()
}

// ---------- CDP mínimo ----------
async function cdp() {
  const { webSocketDebuggerUrl } = await (await fetch(`${CDP}/json/version`)).json()
  const ws = new WebSocket(webSocketDebuggerUrl)
  await new Promise((res, rej) => {
    ws.onopen = res
    ws.onerror = () => rej(new Error("CDP no responde en 9222"))
  })
  let id = 0
  const pending = new Map()
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data)
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id)
      pending.delete(msg.id)
      msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result)
    }
  }
  const send = (method, params = {}, sessionId) =>
    new Promise((resolve, reject) => {
      const mid = ++id
      pending.set(mid, { resolve, reject })
      ws.send(JSON.stringify({ id: mid, method, params, ...(sessionId ? { sessionId } : {}) }))
    })
  return { send, close: () => ws.close() }
}

async function extensionWorkers(c) {
  const { targetInfos } = await c.send("Target.getTargets")
  return targetInfos.filter((t) => t.type === "service_worker" && t.url.startsWith(`chrome-extension://${EXT_ID}/`))
}

async function evaluate(c, sessionId, expression) {
  const r = await c.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "error al evaluar")
  return r.result?.value
}

async function evalInWorker(c, targetId, expression) {
  const { sessionId } = await c.send("Target.attachToTarget", { targetId, flatten: true })
  try {
    return await evaluate(c, sessionId, expression)
  } finally {
    await c.send("Target.detachFromTarget", { sessionId }).catch(() => {})
  }
}

// ---------- señal de cortesía (marco por pestaña) ----------
// El agente dibuja un marco ámbar antes de actuar en una pestaña y lo quita al terminar. No bloquea nada: todo lleva
// pointer-events:none, así que los clics de browse pasan de largo. El marco va en la capa superior (popover) para que
// ninguna web lo tape, y en un shadow root cerrado para que la página no lo toque.
const signals = new Map()
const removeFrame = `document.getElementById(${JSON.stringify(SIGNAL_ID)})?.remove(); true`
const hostStyle = [
  "margin:0", "padding:0", "border:0", "background:transparent", "overflow:visible",
  "position:fixed", "inset:0", "width:auto", "height:auto", "max-width:none", "max-height:none",
  "z-index:2147483647", "pointer-events:none",
].join(";")
const frameCss = [
  ":host{all:initial}",
  ".frame,.pill{pointer-events:none!important}",
  ".frame{position:fixed;inset:0;box-sizing:border-box;border:3px solid #f59e0b;border-radius:8px;box-shadow:inset 0 0 24px rgba(245,158,11,.35),0 0 12px rgba(245,158,11,.55)}",
  ".pill{position:fixed;top:10px;left:50%;transform:translateX(-50%);max-width:90vw;padding:6px 12px;border-radius:999px;background:#1f1300;color:#fde68a;border:1px solid #f59e0b;box-shadow:0 2px 10px rgba(0,0,0,.35);font:500 13px/1.35 system-ui,-apple-system,'Segoe UI',sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
].join("")

function frameScript(label) {
  const html = `<style>${frameCss}</style><div class="frame"></div><div class="pill"></div>`
  return [
    "(() => {",
    `const ID = ${JSON.stringify(SIGNAL_ID)};`,
    `const LABEL = ${JSON.stringify(label)};`,
    "const draw = () => {",
    "  const old = document.getElementById(ID);",
    "  if (old) old.remove();",
    '  const el = document.createElement("div");',
    "  el.id = ID;",
    '  el.setAttribute("aria-hidden", "true");',
    '  el.setAttribute("popover", "manual");',
    `  el.style.cssText = ${JSON.stringify(hostStyle)};`,
    '  const root = el.attachShadow({ mode: "closed" });',
    `  root.innerHTML = ${JSON.stringify(html)};`,
    '  root.querySelector(".pill").textContent = LABEL;',
    "  (document.body || document.documentElement).append(el);",
    "  try { el.showPopover && el.showPopover() } catch {}",
    "};",
    // Registrado con addScriptToEvaluateOnNewDocument corre al crearse el documento, antes de que haya <html>/<body>:
    // se dibuja cuando el DOM esté listo (y no antes, o el parser lo dejaría fuera de <body>).
    'if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", draw, { once: true });',
    "else draw();",
    "return true;",
    "})()",
  ].join("\n")
}

// Pestaña del relay -> target de CDP: browse eval deja un testigo en el DOM (lo ve también el mundo principal) y se
// busca la página que lo tiene. El testigo se borra en cuanto se encuentra.
async function findSignalledPage(c, nonce) {
  const { targetInfos } = await c.send("Target.getTargets")
  for (const info of targetInfos) {
    if (info.type !== "page") continue
    let sessionId
    try {
      ;({ sessionId } = await c.send("Target.attachToTarget", { targetId: info.targetId, flatten: true }))
    } catch {
      continue
    }
    const value = await evaluate(c, sessionId, `document.documentElement.dataset.${SIGNAL_ATTR} || null`).catch(() => null)
    if (value === nonce) return { targetId: info.targetId, sessionId }
    await c.send("Target.detachFromTarget", { sessionId }).catch(() => {})
  }
  return null
}

async function startSignal(tab, { label, minutes } = {}) {
  const key = String(tab)
  const mins = Math.min(Math.max(Number(minutes) || SIGNAL_DEFAULT_MIN, 1), SIGNAL_MAX_MIN)
  const text = String(label ?? "").trim().slice(0, 200) || SIGNAL_LABEL
  if (signals.has(key)) await stopSignal(key) // repetir start renueva el plazo y cambia la etiqueta
  let c
  try {
    c = await cdp()
  } catch {
    throw new Error("CDP no responde en 9222: no puedo dibujar el marco (¿está abierto Chromium?)")
  }
  try {
    const nonce = randomUUID()
    const r = await run("browse", ["eval", key, `document.documentElement.dataset.${SIGNAL_ATTR} = ${JSON.stringify(nonce)}; true`])
    if (r.code !== 0) throw new Error(`browse eval no pudo marcar la pestaña ${key}: ${(r.stderr || r.stdout).trim().slice(0, 300)}`)
    const found = await findSignalledPage(c, nonce)
    if (!found) throw new Error(`No encuentro en CDP la pestaña ${key} (¿está cerrada?)`)
    await evaluate(c, found.sessionId, `delete document.documentElement.dataset.${SIGNAL_ATTR}`).catch(() => {})
    const source = frameScript(text)
    // El script queda registrado para que el marco vuelva a salir en cada navegación de esa pestaña.
    await c.send("Page.enable", {}, found.sessionId).catch(() => {})
    let identifier = null
    try {
      ;({ identifier } = await c.send(
        "Page.addScriptToEvaluateOnNewDocument",
        { source, worldName: SIGNAL_WORLD, runImmediately: true },
        found.sessionId,
      ))
    } catch {
      // Chromium antiguo o parámetro no soportado: se registra sin mundo/ejecución inmediata.
      ;({ identifier } = await c.send("Page.addScriptToEvaluateOnNewDocument", { source }, found.sessionId).catch(() => ({})))
    }
    await evaluate(c, found.sessionId, source).catch(() => {}) // y también en la página de ahora
    const timer = setTimeout(() => void stopSignal(key).catch(() => {}), mins * 60_000)
    signals.set(key, { c, sessionId: found.sessionId, targetId: found.targetId, identifier, timer })
    return { tab: key, target: found.targetId, on: true, expiresInMinutes: mins, label: text }
  } catch (e) {
    try {
      c.close()
    } catch {}
    throw e
  }
}

async function stopSignal(tab) {
  const key = String(tab)
  const entry = signals.get(key)
  if (!entry) {
    // Lo pudo dibujar otra sesión de MCP que ya no está: se intenta quitar igualmente (idempotente).
    await run("browse", ["eval", key, removeFrame])
    return { tab: key, on: false }
  }
  signals.delete(key)
  clearTimeout(entry.timer)
  try {
    await evaluate(entry.c, entry.sessionId, removeFrame).catch(() => {})
    if (entry.identifier)
      await entry.c.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: entry.identifier }, entry.sessionId).catch(() => {})
  } finally {
    try {
      entry.c.close()
    } catch {}
  }
  return { tab: key, on: false }
}

// ---------- emparejamiento ----------
function startPair(waitSeconds = PAIR_WAIT_S) {
  return new Promise((resolve, reject) => {
    const p = spawn("browse", ["pair", "--wait-seconds", String(waitSeconds)], { stdio: ["ignore", "pipe", "pipe"] })
    let out = ""
    const done = new Promise((r) => p.on("exit", (code) => r({ code, out })))
    const onData = (d) => {
      out += d
      const m = out.match(/Pairing code:\s*([0-9A-Za-z]{4}-[0-9A-Za-z]{4})/)
      if (m) resolve({ code: m[1], done })
    }
    p.stdout.on("data", onData)
    p.stderr.on("data", onData)
    p.on("error", reject)
    setTimeout(() => reject(new Error(`browse pair no dio código: ${out.slice(0, 300)}`)), 20_000)
  })
}

async function pairProfile(name, { setName = true } = {}) {
  const dir = profileDir(name)
  await ensureOn(hasProfile(dir) ? dir : "Default")
  const c = await cdp()
  try {
    const workers = await extensionWorkers(c)
    const before = new Set(workers.map((t) => t.browserContextId))
    if (dir === "Default") {
      const { defaultBrowserContextId } = await c.send("Target.getBrowserContexts")
      const find = async () => (await extensionWorkers(c)).find((t) => !defaultBrowserContextId || t.browserContextId === defaultBrowserContextId)
      let main = await find()
      // Volumen recién creado: la extensión aún se está instalando, y un código abierto antes no se canjea. Si ya estaba,
      // su service worker puede estar dormido: entonces basta con esperar un poco.
      if (!main) {
        for (let i = 0; i < 30 && !main; i++) {
          await sleep(1000)
          main = await find()
        }
        await sleep(5000)
      }
      // El perfil principal pudo quedar apuntando a un relay remoto: se vuelve al de este contenedor (127.0.0.1).
      if (main) await evalInWorker(c, main.targetId, `chrome.storage.local.remove("agentRelayAddress").then(() => true)`).catch(() => {})
    }
    // Perfil nuevo: se abre primero y se espera a que Chrome instale la extensión (política) y arranque su service
    // worker; si el enlace con el código se abre antes, la extensión aún no existe y el código no se canjea.
    const isNew = dir !== "Default" && !existsSync(`${USER_DATA}/${dir}/Preferences`)
    let worker
    if (isNew) {
      openInProfile(dir, "about:blank")
      for (let i = 0; i < 120 && !worker; i++) {
        await sleep(1000)
        worker = (await extensionWorkers(c)).find((t) => !before.has(t.browserContextId))
      }
      if (!worker) throw new Error(`El perfil ${dir} se abrió pero la extensión no arrancó en 2 minutos`)
      if (setName)
        await evalInWorker(c, worker.targetId, `chrome.storage.local.set({ browserName: ${JSON.stringify(name)} }).then(() => true)`)
      await sleep(5000) // que la extensión descubra el relay local antes de canjear el código
    }
    const { code, done } = await startPair()
    openInProfile(dir, `chrome-extension://${EXT_ID}/welcome.html#code=${code}`)
    const res = await done
    return {
      profileDirectory: dir,
      created: isNew,
      paired: res.code === 0,
      named: Boolean(worker && setName),
      output: res.out.trim().split("\n").slice(-1).join("\n"),
    }
  } finally {
    c.close()
  }
}

// Código para emparejar un navegador de fuera del contenedor: se devuelve en cuanto `browse pair` lo imprime y el
// canje se espera en segundo plano. El relay tiene que ser alcanzable desde ese navegador (BROWSE_RELAY_PUBLIC_URL).
let pendingPair = null
async function pairCode(waitSeconds) {
  const wait = Math.min(Math.max(Number(waitSeconds) || PAIR_WAIT_S, 30), 900)
  if (pendingPair && Date.now() < pendingPair.expiresAt) {
    return { code: pendingPair.code, expiresInSeconds: Math.round((pendingPair.expiresAt - Date.now()) / 1000), reused: true, relay: relayPublicUrl() }
  }
  const { code, done } = await startPair(wait)
  const entry = { code, expiresAt: Date.now() + wait * 1000 }
  pendingPair = entry
  done.then((r) => {
    if (pendingPair === entry) pendingPair = null
    process.stderr.write(`browser-admin: pair ${code} ${r.code === 0 ? "canjeado" : `sin canjear (exit ${r.code})`}\n`)
  })
  return { code, expiresInSeconds: wait, relay: relayPublicUrl() }
}
const relayPublicUrl = () =>
  process.env.BROWSE_RELAY_PUBLIC_URL || "sin publicar: el relay escucha en 127.0.0.1:19988 dentro del contenedor"

async function relayBrowsers() {
  const r = await run("browse", ["status", "--json"])
  try {
    return JSON.parse(r.stdout).extension?.browsers ?? []
  } catch {
    return []
  }
}

async function openProfile(name, { wait = true } = {}) {
  const dir = profileDir(name)
  if (!hasProfile(dir)) throw new Error(`No existe el perfil ${dir}; créalo con browser_profile_add`)
  if (!(await ensureOn(dir))) openInProfile(dir, "about:blank")
  if (!wait) return { profileDirectory: dir }
  for (let i = 0; i < 60; i++) {
    await sleep(1000)
    const b = (await relayBrowsers()).find((x) => x.name === name || x.id === name)
    if (b?.connected) return { profileDirectory: dir, browser: b.id, connected: true }
  }
  return { profileDirectory: dir, connected: false, note: "Se abrió pero no se conectó al relay en 60 s; prueba browser_profile_pair" }
}

function listProfiles() {
  try {
    const state = JSON.parse(readFileSync(`${USER_DATA}/Local State`, "utf8"))
    const cache = state.profile?.info_cache ?? {}
    return Object.entries(cache).map(([dir, info]) => ({ dir, name: info.name }))
  } catch {
    return readdirSync(USER_DATA).filter((d) => existsSync(`${USER_DATA}/${d}/Preferences`)).map((dir) => ({ dir }))
  }
}

// ---------- herramientas ----------
const TOOLS = [
  {
    name: "browser_power_on",
    description:
      "Enciende el navegador (escritorio y Chromium), que está apagado cuando nadie lo usa, y espera a que se conecte al relay. Tarda unos segundos. Abre solo los perfiles pedidos; si ya estaba encendido, abre los que falten. Devuelve los ids para el parámetro `browser`.",
    inputSchema: {
      type: "object",
      properties: {
        profiles: { type: "array", items: { type: "string" }, description: "Perfiles que abrir, por nombre (browser_profiles_list). Por defecto, el principal ('Default')" },
      },
    },
  },
  {
    name: "browser_power_off",
    description:
      "Apaga el navegador para liberar memoria; los perfiles y sus sesiones se conservan. No lo apaga si hay una persona conectada o pestañas de agentes usadas en los últimos 5 minutos: cierra antes las tuyas. El navegador es compartido: no uses `force` salvo que la persona lo pida.",
    inputSchema: { type: "object", properties: { force: { type: "boolean", description: "Apagarlo aunque esté en uso" } } },
  },
  {
    name: "browser_power_status",
    description: "Dice si el navegador está encendido, si hay personas conectadas, cuánto lleva sin uso y la memoria que ocupa el contenedor (sin contar la caché de disco).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_profile_add",
    description:
      "Crea (o abre) un perfil persistente de Chromium con ese nombre y lo empareja con el relay: queda como otro navegador en bf-browser (parámetro `browser` = el nombre o el id que muestre browser-status). Cookies y sesiones aisladas del resto de perfiles. Tarda hasta ~1 min.",
    inputSchema: {
      type: "object",
      properties: { name: { type: "string", description: "Nombre del perfil, p. ej. 'ghl-agente' (letras, números y guiones)" } },
      required: ["name"],
    },
  },
  {
    name: "browser_profile_pair",
    description:
      "Vuelve a emparejar con el relay un perfil que ya existe (p. ej. tras revocarlo o si la extensión perdió la clave). Usa 'Default' para el perfil principal.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "browser_profile_open",
    description:
      "Abre un perfil existente (su extensión solo está conectada al relay mientras el perfil tiene una ventana abierta) y espera a que aparezca en bf-browser. Enciende el navegador si está apagado.",
    inputSchema: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
  },
  {
    name: "browser_profiles_list",
    description: "Lista los perfiles de Chromium (carpeta y nombre) y los navegadores emparejados con el relay.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_pair_revoke",
    description: "Desempareja un navegador del relay (por id, nombre o perfil de `browser_profiles_list`). No borra el perfil ni sus cookies.",
    inputSchema: { type: "object", properties: { browser: { type: "string" } }, required: ["browser"] },
  },
  {
    name: "browser_pair_code",
    description:
      "Genera un código de emparejamiento (XXXX-XXXX) para conectar al relay un navegador de fuera de este contenedor y lo devuelve al momento, junto con la dirección del relay. El código caduca a los `waitSeconds` (240 por defecto); mientras siga vivo, se devuelve el mismo. Mételo en la extensión de browse de ese navegador.",
    inputSchema: {
      type: "object",
      properties: { waitSeconds: { type: "number", description: "Validez del código en segundos (30-900, por defecto 240)" } },
    },
  },
  {
    name: "browser_relay_status",
    description: "Estado del relay de browse de este contenedor (`browse status --json`).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "browser_signal_start",
    description:
      "Dibuja el marco de cortesía en una pestaña: borde ámbar alrededor de la ventana y una pastilla arriba con el aviso. Llámalo al empezar a trabajar en una pestaña. No bloquea nada (todo el marco es pointer-events:none) y se mantiene al navegar dentro de esa pestaña. Se quita solo al cumplirse `minutes`.",
    inputSchema: {
      type: "object",
      properties: {
        tab: { type: ["string", "number"], description: "Id de pestaña de browse (el que devuelve navigate)" },
        label: { type: "string", description: "Texto de la pastilla (por defecto, el aviso estándar)" },
        minutes: { type: "number", description: `Minutos antes de quitarse solo (1-${SIGNAL_MAX_MIN}, por defecto ${SIGNAL_DEFAULT_MIN})` },
      },
      required: ["tab"],
    },
  },
  {
    name: "browser_signal_stop",
    description:
      "Quita el marco de cortesía de una pestaña (también el que haya puesto otra sesión). Llámalo al terminar en esa pestaña o antes de devolvérsela a la persona.",
    inputSchema: {
      type: "object",
      properties: { tab: { type: ["string", "number"], description: "Id de pestaña de browse" } },
      required: ["tab"],
    },
  },
]

// Instrucciones del servidor: supergateway las antepone (## browser-admin) a las del resto de servidores agregados.
const INSTRUCTIONS = [
  "El navegador de este servidor está apagado mientras nadie lo usa. Antes de navegar, llama a browser_power_on (con",
  "`profiles` si necesitas un perfil concreto); al terminar, cierra tus pestañas y llama a browser_power_off. Si se te",
  "olvida, se apaga solo. Un navegador de fuera emparejado con el relay no necesita encenderse.\n",
  "Señal de cortesía (no bloquea nada): antes de actuar en una pestaña (navigate, click, fill, type…), llama a",
  "browser_signal_start {tab}; al terminar en esa pestaña, o antes de devolvérsela a la persona (handoff), llama a",
  "browser_signal_stop {tab}. El marco se mantiene al navegar dentro de la pestaña, así que no lo repitas tras navegar.",
  "Es solo una señal visual para la persona: no cancela ni frena tus llamadas, y sale en las capturas.",
].join(" ")

async function callTool(name, args = {}) {
  switch (name) {
    case "browser_power_on":
      return powerOn(args.profiles)
    case "browser_power_off":
      return power("POST", "/off", { force: args.force === true })
    case "browser_power_status":
      return power("GET", "/status")
    case "browser_profile_add": {
      if (!args.name || !slug(args.name)) throw new Error("Falta un nombre válido")
      if (args.name === "Default") throw new Error("Para el perfil principal usa browser_profile_pair")
      return pairProfile(args.name)
    }
    case "browser_profile_pair":
      return pairProfile(args.name || "Default", { setName: args.name && args.name !== "Default" })
    case "browser_profile_open":
      return openProfile(String(args.name))
    case "browser_profiles_list": {
      const paired = await run("browse", ["pair", "--list"])
      const connected = (await relayBrowsers()).map((b) => ({ id: b.id, name: b.name, connected: b.connected }))
      return { profiles: listProfiles(), connected, paired: paired.stdout.trim() || paired.stderr.trim() }
    }
    case "browser_pair_revoke": {
      const r = await run("browse", ["pair", "--revoke", String(args.browser)])
      return { ok: r.code === 0, output: (r.stdout + r.stderr).trim() }
    }
    case "browser_pair_code":
      return pairCode(args.waitSeconds)
    case "browser_relay_status": {
      const r = await run("browse", ["status", "--json"])
      try {
        return JSON.parse(r.stdout)
      } catch {
        return { output: (r.stdout + r.stderr).trim() }
      }
    }
    case "browser_signal_start":
      if (!args.tab) throw new Error("Falta el id de la pestaña")
      return startSignal(args.tab, { label: args.label, minutes: args.minutes })
    case "browser_signal_stop":
      if (!args.tab) throw new Error("Falta el id de la pestaña")
      return stopSignal(args.tab)
    default:
      throw new Error(`Herramienta desconocida: ${name}`)
  }
}

// ---------- MCP stdio (JSON-RPC por líneas) ----------
const reply = (msg) => process.stdout.write(JSON.stringify(msg) + "\n")
createInterface({ input: process.stdin }).on("line", async (line) => {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params } = req
  if (id === undefined) return // notificaciones
  try {
    if (method === "initialize")
      return reply({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion ?? "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "browser-admin", version: "2.0.0" },
          instructions: INSTRUCTIONS,
        },
      })
    if (method === "ping") return reply({ jsonrpc: "2.0", id, result: {} })
    if (method === "tools/list") return reply({ jsonrpc: "2.0", id, result: { tools: TOOLS } })
    if (method === "tools/call") {
      try {
        const out = await callTool(params?.name, params?.arguments)
        return reply({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify(out, null, 2) }] } })
      } catch (e) {
        return reply({ jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: String(e.message || e) }] } })
      }
    }
    reply({ jsonrpc: "2.0", id, error: { code: -32601, message: `Método no soportado: ${method}` } })
  } catch (e) {
    reply({ jsonrpc: "2.0", id, error: { code: -32603, message: String(e.message || e) } })
  }
})

// supergateway arranca un browser-admin por sesión de MCP: al cerrarse, se quitan los marcos que dejó puestos.
let shuttingDown = false
async function shutdown(reason) {
  if (shuttingDown) return
  shuttingDown = true
  if (signals.size) process.stderr.write(`browser-admin: salida (${reason}); quito ${signals.size} marco(s)\n`)
  await Promise.allSettled([...signals.keys()].map((tab) => Promise.race([stopSignal(tab).catch(() => {}), sleep(2500)])))
  process.exit(0)
}
process.stdin.on("end", () => void shutdown("stdin end"))
process.stdin.on("close", () => void shutdown("stdin close"))
process.on("SIGTERM", () => void shutdown("SIGTERM"))
process.on("SIGINT", () => void shutdown("SIGINT"))
