#!/usr/bin/env node
// browser-power: lo único del navegador que está siempre en marcha. Enciende y apaga el escritorio (servicio s6
// svc-selkies: Selkies + Chromium), lo apaga solo cuando nadie lo usa y atiende los puertos que antes eran de ellos:
//   3000  público (Traefik): con el navegador encendido pasa todo a Selkies; apagado, una página para encenderlo.
//   9223  CDP, solo red interna: reescribe el Host, que Chromium exige local. Apagado responde 503.
//   /run/browser-power/sock  órdenes de browser-admin: GET /status, POST /on, POST /off. Es un socket de fichero y no un
//         puerto para que ninguna web abierta en Chromium pueda llamarlo.
import { execFile } from "node:child_process"
import { createHash, timingSafeEqual } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import { pipeline } from "node:stream"

const env = process.env
const USER_DATA = "/config/.config/chromium"
const BACKUPS = "/config/backups"
const RUN_DIR = "/run/browser-power"
const DESKTOP_PORT = Number(env.CUSTOM_PORT || 3010)
const CDP_PORT = 9222
const IDLE_MS = Number(env.BROWSER_IDLE_MINUTES ?? 15) * 60_000
const IN_USE_MS = 5 * 60_000
const USER = env.CUSTOM_USER || "abc"
const PASSWORD = env.PASSWORD || ""

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const log = (text) => process.stderr.write(`browser-power: ${text}\n`)
const run = (cmd, args, timeout = 60_000) =>
  new Promise((resolve) =>
    execFile(cmd, args, { timeout, maxBuffer: 8_000_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? 1) : 0, out: String(stdout), err: String(stderr) }),
    ),
  )
// s6 solo obedece a root; el usuario abc de la imagen tiene sudo sin contraseña.
const s6 = (...args) => run("sudo", ["-n", "env", "PATH=/command:/usr/bin:/bin", ...args])

class Refused extends Error {}

// ---------- estado ----------
const viewers = new Set() // streams de Selkies abiertos: una persona mirando
const cdpClients = new Set() // conexiones CDP por el 9223; chrome-devtools-mcp deja la suya abierta sin usarla
let outside = new Set() // navegadores del relay que no son de este contenedor
let phase = "off" // off | starting | on | stopping
let lastActivity = Date.now()
let lastError = ""

const desktopUp = async () => (await s6("s6-svstat", "-o", "up", "/run/service/svc-selkies")).out.trim() === "true"
const cdpUp = () =>
  fetch(`http://127.0.0.1:${CDP_PORT}/json/version`, { signal: AbortSignal.timeout(2000) }).then(
    (r) => r.ok,
    () => false,
  )
const chromiumRuns = () =>
  readdirSync("/proc").some((pid) => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "chromium"
    } catch {
      return false
    }
  })
const profiles = () => {
  let names = {}
  try {
    names = JSON.parse(readFileSync(`${USER_DATA}/Local State`, "utf8")).profile?.info_cache ?? {}
  } catch {}
  try {
    return readdirSync(USER_DATA)
      .filter((dir) => existsSync(`${USER_DATA}/${dir}/Preferences`) && !/^(System|Guest) Profile$/.test(dir))
      .map((dir) => ({ dir, name: dir.startsWith("agent-") ? dir.slice(6) : names[dir]?.name || dir }))
  } catch {
    return []
  }
}

const relay = async () => {
  try {
    const { tabs, extension } = JSON.parse((await run("browse", ["status", "--json"], 15_000)).out)
    return { tabs, browsers: extension?.browsers ?? [] }
  } catch {
    return {}
  }
}
/** Pestañas de agentes en este navegador, o null si el relay no contesta: sin saberlo no se apaga nada. */
const agentTabs = async () => {
  const { tabs } = await relay()
  return Array.isArray(tabs) ? tabs.filter((tab) => !outside.has(tab.browser)) : null
}
const inUse = (tab, ms) => Boolean(tab.busy || tab.handoff || Date.now() - Number(new Date(tab.lastUsed ?? Date.now())) < ms)

/** Lo que de verdad ocupan los procesos: la cifra de Docker y Easypanel suma la caché de disco. */
const memoryMB = () => {
  for (const [file, line] of [["/sys/fs/cgroup/memory.stat", /^anon (\d+)$/m], ["/sys/fs/cgroup/memory/memory.stat", /^total_rss (\d+)$/m]]) {
    try {
      const found = line.exec(readFileSync(file, "utf8"))
      if (found) return Math.round(found[1] / 1048576)
    } catch {}
  }
}

const status = async () => ({
  state: phase,
  memoryMB: memoryMB(),
  viewers: viewers.size,
  cdpClients: cdpClients.size,
  idleMinutes: phase === "on" ? Math.floor((Date.now() - lastActivity) / 60_000) : undefined,
  turnsOffAfterMinutes: IDLE_MS / 60_000 || "nunca",
  lastError: lastError || undefined,
})

// ---------- copia de los perfiles ----------
// Un Chromium nuevo migra los perfiles y el viejo ya no los abre: antes de ese salto se guarda una copia (sin cachés).
const backupBeforeUpgrade = async () => {
  let before
  try {
    before = readFileSync(`${USER_DATA}/Last Version`, "utf8").trim()
  } catch {
    return
  }
  const now = (await run("chromium", ["--version"])).out.match(/\d+(\.\d+)+/)?.[0] ?? ""
  if (!now) throw new Error("no se pudo saber la versión de Chromium, y sin ella no se sabe si hay que copiar los perfiles")
  if (before.split(".")[0] === now.split(".")[0]) return
  mkdirSync(BACKUPS, { recursive: true, mode: 0o700 })
  const file = `${BACKUPS}/chromium-${before}-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "")}.tar.zst`
  const skip = ["Cache", "Code Cache", "GPUCache", "GrShaderCache", "ShaderCache", "GraphiteDawnCache", "DawnWebGPUCache", "DawnGraphiteCache", "CacheStorage", "ScriptCache"]
  const made = await run("tar", ["--zstd", "-cf", `${file}.part`, ...skip.map((name) => `--exclude=*/${name}`), "--exclude=Singleton*", "-C", "/config/.config", "chromium"], 15 * 60_000)
  if (made.code !== 0 || (await run("mv", [`${file}.part`, file])).code !== 0) {
    rmSync(`${file}.part`, { force: true })
    throw new Error(`no se pudo copiar los perfiles antes de pasar de Chromium ${before} a ${now}, así que no se enciende: ${made.err.slice(-300)}`)
  }
  log(`perfiles de Chromium ${before} guardados en ${file}`)
  for (const old of readdirSync(BACKUPS).filter((name) => /^chromium-.*[.]tar[.]zst$/.test(name)).sort((a, b) => a.slice(-25).localeCompare(b.slice(-25))).slice(0, -3)) rmSync(`${BACKUPS}/${old}`)
}

// ---------- encender y apagar ----------
let queue = Promise.resolve()
/** Una orden cada vez: un encendido pedido durante un apagado espera a que termine. */
const serial = (work) => {
  const next = queue.then(work)
  queue = next.catch(() => {})
  return next
}

const stopDesktop = async () => {
  phase = "stopping"
  // El servicio cierra Chromium por CDP antes de morir (services/svc-selkies): así guarda cookies y sesión.
  const done = await s6("s6-rc", "-t", "40000", "-d", "change", "svc-selkies")
  for (const socket of [...viewers, ...cdpClients]) socket.destroy()
  if (await desktopUp()) {
    phase = "on"
    throw new Error(`el escritorio no se apagó: ${done.err.trim().slice(-300)}`)
  }
  phase = "off"
}

const turnOn = (dir = "Default") =>
  serial(async () => {
    lastActivity = Date.now()
    const up = await desktopUp()
    if (up) {
      // Que tarde en contestar no significa que haya muerto: nunca se reinicia un Chromium en marcha.
      for (const end = Date.now() + 20_000; ; await sleep(500)) {
        if (await cdpUp()) {
          phase = "on"
          return { alreadyOn: true }
        }
        if (!chromiumRuns()) break
        if (Date.now() > end) throw new Error("Chromium está en marcha pero no responde; si sigue así, apágalo con force")
      }
      if (viewers.size > 0) throw new Refused("Chromium está cerrado y hay una persona en el escritorio: que lo abra con el botón derecho")
    }
    if (dir !== "Default" && !profiles().some((profile) => profile.dir === dir)) throw new Refused(`no existe el perfil ${dir}`)
    try {
      // Escritorio sin Chromium: alguien cerró su ventana. Se empieza de cero.
      if (up) await stopDesktop()
      phase = "starting"
      const started = Date.now()
      outside = new Set((await relay()).browsers?.filter((browser) => browser.connected).map((browser) => browser.id))
      await backupBeforeUpgrade()
      writeFileSync(`${RUN_DIR}/profile`, dir)
      const change = await s6("s6-rc", "-t", "40000", "-u", "change", "svc-selkies")
      // El primer arranque tras un cambio de versión migra los perfiles: cortarlo a medias sería peor que esperar.
      for (const end = Date.now() + 180_000; !(await cdpUp()); await sleep(150))
        if (Date.now() > end) throw new Error(`Chromium no arrancó en 3 min (s6-rc ${change.code}) ${change.err.trim().slice(-300)}`)
      phase = "on"
      lastError = ""
      lastActivity = Date.now()
      log(`encendido con ${dir} en ${Date.now() - started} ms`)
      return { alreadyOn: false }
    } catch (error) {
      lastError = error.message
      if (await desktopUp()) await stopDesktop().catch(() => {})
      else phase = "off"
      throw error
    }
  })

const turnOff = ({ force = false, reason = "a petición", stillIdle } = {}) =>
  serial(async () => {
    if (!(await desktopUp())) {
      phase = "off"
      return { alreadyOff: true }
    }
    if (stillIdle && !stillIdle()) return { cancelled: true }
    if (!force) {
      const tabs = await agentTabs()
      const busy = (tabs ?? []).filter((tab) => inUse(tab, IN_USE_MS))
      const why = [
        viewers.size > 0 && "hay una persona conectada al escritorio",
        tabs === null && "el relay no dice qué pestañas hay",
        busy.length > 0 && `pestañas de agentes en uso: ${busy.map((tab) => `${tab.id ?? tab.tab} (${String(tab.url ?? "").slice(0, 60)})`).join(", ")}`,
      ].filter(Boolean)
      if (why.length > 0) throw new Refused(`No se apaga: ${why.join("; ")}. Cierra tus pestañas, o usa force si no importa cortarlo.`)
    }
    await stopDesktop()
    log(`apagado (${reason})`)
    return { alreadyOff: false }
  })

const watchIdle = async () => {
  if (phase !== "on" || !IDLE_MS) return
  const tabs = await agentTabs()
  if (viewers.size > 0 || tabs === null || tabs.some((tab) => inUse(tab, IDLE_MS))) lastActivity = Date.now()
  const stillIdle = () => viewers.size === 0 && Date.now() - lastActivity >= IDLE_MS
  if (stillIdle()) await turnOff({ reason: `${IDLE_MS / 60_000} min sin uso`, stillIdle })
}

// ---------- acceso de personas ----------
const same = (a, b) => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest())
const allowed = (request) => {
  if (!PASSWORD) return true
  const [scheme, value = ""] = String(request.headers.authorization ?? "").split(" ")
  return scheme.toLowerCase() === "basic" && same(Buffer.from(value, "base64").toString(), `${USER}:${PASSWORD}`)
}
/** El navegador manda la contraseña solo, también si la petición nace en otra web: lo que cambia algo exige este origen. */
const ownOrigin = (request) => {
  try {
    return new URL(request.headers.origin).host === request.headers.host
  } catch {
    return false
  }
}

const escape = (text) => String(text).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
const page = (response, code, error = "") => {
  const on = phase === "on"
  const waiting = phase === "starting" || phase === "stopping"
  const list = profiles().map(({ dir, name }) => `<label><input type="radio" name="profile" value="${escape(dir)}"${dir === "Default" ? " checked" : ""}> ${escape(name)}</label>`)
  const body = waiting
    ? `<p>${phase === "starting" ? "Encendiendo…" : "Apagando…"}</p>`
    : on
      ? `<p>Encendido.</p><p><a class="button" href="/">Abrir el escritorio</a></p><form method="post" action="/__power/off"><button class="quiet">Apagar</button></form>`
      : `<p>Apagado. No gasta memoria; los perfiles se conservan.</p><form method="post" action="/__power/on">${list.length > 1 ? `<fieldset><legend>Perfil</legend>${list.join("")}</fieldset>` : ""}<button>Encender</button></form>`
  response.writeHead(code, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  })
  response.end(`<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">${waiting ? '<meta http-equiv="refresh" content="2">' : ""}<title>Navegador</title>
<style>body{font:16px/1.5 system-ui,sans-serif;max-width:26rem;margin:15vh auto;padding:0 1rem;background:#111;color:#eee}button,.button{font:inherit;display:inline-block;padding:.7rem 1.4rem;border:0;border-radius:.5rem;background:#f59e0b;color:#111;text-decoration:none;cursor:pointer}.quiet{background:#333;color:#eee}fieldset{border:1px solid #333;border-radius:.5rem;margin:0 0 1rem}label{display:block;padding:.35rem 0}.error{color:#fca5a5}</style>
<h1>Navegador</h1>${error ? `<p class="error">${escape(error)}</p>` : ""}${body}</html>`)
}

const bodyOf = async (request, limit = 10_000) => {
  let text = ""
  for await (const chunk of request) if ((text += chunk).length > limit) throw new Refused("petición demasiado grande")
  return text
}

// ---------- proxies ----------
const HOP = new Set(["connection", "keep-alive", "proxy-connection", "transfer-encoding", "upgrade", "te", "trailer"])
const clean = (headers) => Object.fromEntries(Object.entries(headers).filter(([name]) => !HOP.has(name)))

const forward = (request, response, port, headers, onDown) => {
  const upstream = http.request({ host: "127.0.0.1", port, method: request.method, path: request.url, headers: clean(headers) }, (answer) => {
    response.writeHead(answer.statusCode, clean(answer.headers))
    pipeline(answer, response, () => {})
  })
  upstream.on("error", () => (response.headersSent ? response.destroy() : onDown()))
  response.on("close", () => upstream.destroy())
  request.pipe(upstream)
}

const refuse = (socket, line, extra = "") => socket.end(`HTTP/1.1 ${line}\r\n${extra}connection: close\r\ncontent-length: 0\r\n\r\n`, () => socket.destroy())
/**
 * Pasa un WebSocket. Solo se convierte en tubo cuando el otro lado dice 101: antes, Traefik podría reutilizar la conexión
 * para peticiones de otros, que llegarían sin pasar por la contraseña.
 */
const tunnel = (request, socket, head, port, headers, group) => {
  const upstream = http.request({ host: "127.0.0.1", port, method: "GET", path: request.url, headers: { ...clean(headers), connection: "Upgrade", upgrade: "websocket" } })
  upstream.on("upgrade", (answer, other, first) => {
    const end = () => {
      if (group.delete(socket)) lastActivity = Date.now()
      socket.destroy()
      other.destroy()
    }
    for (const side of [socket, other]) for (const event of ["error", "close"]) side.on(event, end)
    if (socket.destroyed) return end()
    group.add(socket)
    const lines = answer.rawHeaders.reduce((text, value, i) => text + (i % 2 ? `${value}\r\n` : `${value}: `), "")
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines}\r\n`)
    socket.write(first)
    other.write(head)
    socket.on("data", () => (lastActivity = Date.now()))
    socket.pipe(other).pipe(socket)
  })
  upstream.on("response", (answer) => {
    answer.resume()
    refuse(socket, `${answer.statusCode} ${answer.statusMessage || "Error"}`)
  })
  upstream.on("error", () => refuse(socket, "502 Bad Gateway"))
  socket.on("close", () => upstream.destroy())
  upstream.end()
}

const people = http.createServer(async (request, response) => {
  try {
    if (!allowed(request)) return void response.writeHead(401, { "www-authenticate": 'Basic realm="browser"', "content-length": 0 }).end()
    const path = request.url.split("?")[0]
    if (path === "/__power/on" || path === "/__power/off") {
      if (request.method !== "POST" || !ownOrigin(request)) return page(response, 403, "Usa los botones de esta página.")
      const form = new URLSearchParams(await bodyOf(request))
      if (path === "/__power/on") await turnOn(form.get("profile") || "Default")
      else await turnOff()
      return void response.writeHead(303, { location: path === "/__power/on" ? "/" : "/__power" }).end()
    }
    if (path === "/__power") return page(response, 200)
    if (phase !== "on") return path === "/" ? page(response, 200, lastError) : void response.writeHead(503, { "content-length": 0 }).end()
    forward(request, response, DESKTOP_PORT, request.headers, () => page(response, 503, "El escritorio aún no responde."))
  } catch (error) {
    log(error.message)
    if (!response.headersSent) page(response, error instanceof Refused ? 409 : 500, error.message)
  }
})
people.on("upgrade", (request, socket, head) => {
  socket.on("error", () => {})
  if (!allowed(request)) return refuse(socket, "401 Unauthorized", 'www-authenticate: Basic realm="browser"\r\n')
  if (request.headers.origin && !ownOrigin(request)) return refuse(socket, "403 Forbidden")
  if (phase !== "on") return refuse(socket, "503 Service Unavailable")
  tunnel(request, socket, head, DESKTOP_PORT, request.headers, viewers)
})

const OFF = "El navegador está apagado: enciéndelo con browser_power_on"
/**
 * El CDP manda en todo y no tiene contraseña: solo para programas de la red interna. Una web abierta en Chromium llegaría
 * con Origin, o con un dominio suyo que apunte aquí (DNS rebinding).
 */
const program = (request) => !request.headers.origin && /^(\d+(\.\d+){3}|[\w-]+)(:\d+)?$/.test(request.headers.host ?? "")
const cdp = http.createServer((request, response) => {
  if (!program(request)) return void response.writeHead(403, { "content-length": 0 }).end()
  const down = () => void response.writeHead(503, { "content-type": "text/plain; charset=utf-8" }).end(OFF)
  const upstream = http.request(
    { host: "127.0.0.1", port: CDP_PORT, method: request.method, path: request.url, headers: { ...clean(request.headers), host: `127.0.0.1:${CDP_PORT}`, "accept-encoding": "identity" } },
    async (answer) => {
      try {
        let text = ""
        for await (const chunk of answer.setEncoding("utf8")) text += chunk
        const { "content-length": _, ...headers } = clean(answer.headers)
        response.writeHead(answer.statusCode, headers).end(text.replaceAll(`127.0.0.1:${CDP_PORT}`, request.headers.host))
      } catch {
        // Chromium se cerró a media respuesta.
        down()
      }
    },
  )
  upstream.on("error", down)
  request.pipe(upstream)
})
cdp.on("upgrade", (request, socket, head) => {
  socket.on("error", () => {})
  if (!program(request)) return refuse(socket, "403 Forbidden")
  if (phase !== "on") return refuse(socket, "503 Service Unavailable")
  tunnel(request, socket, head, CDP_PORT, { ...request.headers, host: `127.0.0.1:${CDP_PORT}` }, cdpClients)
})

const control = http.createServer(async (request, response) => {
  const answer = (code, value) => response.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(value))
  try {
    if (request.method === "GET" && request.url === "/status") return answer(200, await status())
    const input = JSON.parse((await bodyOf(request)) || "{}")
    if (request.method === "POST" && request.url === "/on") return answer(200, { ...(await turnOn(input.profile)), ...(await status()) })
    if (request.method === "POST" && request.url === "/off") return answer(200, { ...(await turnOff({ force: input.force === true })), ...(await status()) })
    answer(404, { error: "no existe" })
  } catch (error) {
    answer(error instanceof Refused ? 409 : 500, { error: error.message })
  }
})

// ---------- arranque ----------
// Un fallo suelto no puede tirar el puerto público ni cortar a quien esté conectado.
process.on("unhandledRejection", (error) => log(`sin atender: ${error?.stack ?? error}`))
process.on("uncaughtException", (error) => {
  log(`sin atender: ${error.stack}`)
  if (error.syscall === "listen") process.exit(1)
})
rmSync(`${RUN_DIR}/sock`, { force: true })
phase = (await desktopUp()) ? "on" : "off" // este proceso pudo reiniciarse con el navegador encendido
control.listen(`${RUN_DIR}/sock`)
people.listen(3000)
cdp.listen(9223)
setInterval(() => void watchIdle().catch((error) => log(error.message)), 30_000)
if (!PASSWORD) log("sin PASSWORD: cualquiera que llegue al puerto 3000 controla el navegador")
log(`en marcha; navegador ${phase === "on" ? "encendido" : "apagado"}`)
if (/^true$/i.test(env.BROWSER_START_ON_BOOT ?? "") && phase === "off") turnOn().catch((error) => log(error.message))
