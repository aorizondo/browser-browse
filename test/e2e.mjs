#!/usr/bin/env node
// Prueba la imagen entera con un volumen nuevo: node test/e2e.mjs <imagen>. Necesita docker y Node 22 o posterior.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import http from "node:http"

const image = process.argv[2] ?? "browser-browse:test"
const BOX = "browser-browse-e2e"
const KEY = "clave-de-prueba"
const AUTH = `Basic ${Buffer.from("persona:secreta").toString("base64")}`
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8", maxBuffer: 16_000_000 }).trim()
const inside = (command) => docker("exec", BOX, "sh", "-c", command)
const step = (text) => console.log(`\n== ${text}`)
const until = async (what, check, seconds = 60) => {
  for (const end = Date.now() + seconds * 1000; ; await sleep(300)) {
    const value = await check().catch(() => undefined)
    if (value) return value
    if (Date.now() > end) throw new Error(`no llegó a tiempo: ${what}`)
  }
}
const memory = () => docker("stats", "--no-stream", "--format", "{{.MemUsage}}", BOX).split(" / ")[0]

const start = async (extra = []) => {
  spawnSync("docker", ["rm", "-f", BOX])
  docker("run", "-d", "--name", BOX, "--shm-size=512m", "-p", "3000:3000", "-p", "9223:9223", "-p", "18000:18000", "-v", `${BOX}:/config`,
    "-e", `SUPERGATEWAY_API_KEY=${KEY}`, "-e", "CUSTOM_USER=persona", "-e", "PASSWORD=secreta",
    // Opciones heredadas de un servicio de antes: la imagen tiene que aguantarlas.
    "-e", "CHROME_CLI=--profile-directory=Default --remote-debugging-port=9222 --remote-allow-origins=* --renderer-process-limit=3 --hide-crash-restore-bubble --disable-features=Translate,MediaRouter,OptimizationHints",
    ...extra, image)
  await until("el MCP responde", async () => (await fetch("http://127.0.0.1:18000/healthz")).ok)
}

const session = async () => {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${KEY}` }
  const rpc = async (method, params, id) => {
    const response = await fetch("http://127.0.0.1:18000/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method, params, ...(id ? { id } : {}) }) })
    const text = await response.text()
    if (response.headers.get("mcp-session-id")) headers["mcp-session-id"] = response.headers.get("mcp-session-id")
    const data = text.split("\n").filter((line) => line.startsWith("data: ")).at(-1)?.slice(6) ?? text
    return data ? JSON.parse(data) : undefined
  }
  const hello = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } }, 1)
  await rpc("notifications/initialized", {})
  const call = async (name, args = {}) => {
    const { result, error } = await rpc("tools/call", { name, arguments: args }, 2)
    if (error) throw new Error(error.message)
    const text = result.content?.find((item) => item.type === "text")?.text ?? ""
    if (result.isError) throw new Error(text)
    if (result.structuredContent) return result.structuredContent
    try {
      return JSON.parse(text)
    } catch {
      return text
    }
  }
  return { call, tools: async () => (await rpc("tools/list", {}, 3)).result.tools.map((tool) => tool.name), instructions: hello.result.instructions }
}

/** Una petición de persona, con cabeceras que fetch no deja poner. */
const person = (method, path, headers = {}, body) =>
  new Promise((resolve, reject) => {
    const request = http.request({ host: "127.0.0.1", port: 3000, method, path, headers: { authorization: AUTH, ...headers } }, async (response) => {
      let text = ""
      for await (const chunk of response) text += chunk
      resolve({ code: response.statusCode, headers: response.headers, text })
    })
    request.on("upgrade", (response, socket) => resolve({ code: 101, socket }))
    request.on("error", reject)
    request.end(body)
  })
const upgrade = (headers = {}) => person("GET", "/api/websockets", { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers })
const OWN = { origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000", "content-type": "application/x-www-form-urlencoded" }

const cookies = async (value) => {
  const { webSocketDebuggerUrl } = await (await fetch("http://127.0.0.1:9223/json/version")).json()
  const ws = new WebSocket(webSocketDebuggerUrl)
  await new Promise((done, fail) => ((ws.onopen = done), (ws.onerror = fail)))
  const send = (method, params = {}) => new Promise((done) => ((ws.onmessage = (event) => done(JSON.parse(event.data).result)), ws.send(JSON.stringify({ id: 1, method, params }))))
  if (value) await send("Storage.setCookies", { cookies: [{ name: "probe", value, domain: "example.com", path: "/", expires: Date.now() / 1000 + 86400 }] })
  const found = (await send("Storage.getCookies")).cookies.find((cookie) => cookie.name === "probe")?.value
  ws.close()
  await sleep(200)
  return found
}

try {
  spawnSync("docker", ["rm", "-f", BOX])
  spawnSync("docker", ["volume", "rm", BOX])

  step("arranca apagado, con el MCP completo")
  await start()
  const mcp = await session()
  const tools = await until("las herramientas", async () => {
    const names = await mcp.tools()
    return names.includes("navigate") && names.includes("devtools_take_snapshot") && names
  })
  for (const name of ["browser_power_on", "browser_power_off", "browser_power_status", "browser_pair_code"]) assert.ok(tools.includes(name), name)
  assert.match(mcp.instructions, /browser_power_on/)
  assert.match(mcp.instructions, /browser_signal_start/)
  assert.equal((await mcp.call("browser_power_status")).state, "off")
  assert.equal(inside("pgrep -c 'chromium|selkies' || true"), "0")
  console.log(`memoria apagado, con una sesión de MCP: ${memory()}; procesos: ${(await mcp.call("browser_power_status")).memoryMB} MB`)
  assert.equal((await fetch("http://127.0.0.1:18000/mcp", { method: "POST" })).status, 401)
  assert.equal((await fetch("http://127.0.0.1:9223/json/version")).status, 503)
  await assert.rejects(mcp.call("devtools_list_pages"))

  step("la página de encendido pide contraseña y no obedece a otras webs")
  assert.equal((await person("GET", "/", { authorization: "" })).code, 401)
  assert.equal((await person("GET", "/", { authorization: `Basic ${Buffer.from("persona:otra").toString("base64")}` })).code, 401)
  assert.match((await person("GET", "/")).text, /Encender/)
  assert.equal((await person("POST", "/__power/on")).code, 403)
  assert.equal((await person("POST", "/__power/on", { ...OWN, origin: "https://evil.example" })).code, 403)
  assert.equal((await person("GET", "/__power/on", OWN)).code, 403)
  assert.equal((await person("POST", "/__power/on", OWN, "profile=../../etc")).code, 409)
  assert.equal((await upgrade()).code, 503)
  assert.equal((await mcp.call("browser_power_status")).state, "off")

  step("una persona lo enciende y ve Selkies")
  let started = Date.now()
  const on = await person("POST", "/__power/on", OWN, "profile=Default")
  assert.deepEqual([on.code, on.headers.location], [303, "/"])
  console.log(`encendido en ${Date.now() - started} ms`)
  await until("Selkies responde", async () => (await person("GET", "/")).text.includes("<script"))
  assert.equal((await upgrade({ authorization: "" })).code, 401)
  assert.equal((await upgrade({ origin: "https://evil.example" })).code, 403)
  const viewer = await upgrade({ origin: "http://127.0.0.1:3000", host: "127.0.0.1:3000" })
  assert.equal(viewer.code, 101)
  assert.equal((await person("GET", "/no-es-un-websocket", { connection: "Upgrade", upgrade: "websocket" })).code >= 400, true)
  // Desde dentro, una web no puede saltarse la puerta: Selkies pide la misma contraseña y el CDP no atiende a webs.
  assert.equal(inside("curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3010/"), "401")
  assert.equal((await fetch("http://127.0.0.1:9223/json/version", { headers: { origin: "https://evil.example" } })).status, 403)
  assert.equal(inside("curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example:9223' http://127.0.0.1:9223/json/version"), "403")
  assert.equal((await mcp.call("browser_power_status")).viewers, 1)
  await assert.rejects(mcp.call("browser_power_off"), /persona conectada/)
  viewer.socket.destroy()
  // Encenderlo otra vez no toca un navegador en marcha, aunque tarde en contestar.
  const pid = inside("pgrep -o chromium")
  inside("pkill -STOP -o chromium")
  const slow = mcp.call("browser_power_on")
  await sleep(6000)
  inside("pkill -CONT -o chromium")
  assert.equal((await slow).state, "on")
  assert.equal(inside("pgrep -o chromium"), pid)
  await until("se va la persona", async () => (await mcp.call("browser_power_status")).viewers === 0)

  step("el agente empareja, navega y usa DevTools")
  assert.equal((await mcp.call("browser_profile_pair", { name: "Default" })).paired, true)
  const { tab } = await until("navegar", () => mcp.call("navigate", { url: "https://example.com" }))
  assert.equal((await mcp.call("eval", { tab, expression: "document.title" })).value, "Example Domain")
  assert.match(JSON.stringify(await mcp.call("devtools_list_pages")), /example\.com/)
  console.log("ventana sin nadie mirando:", (await mcp.call("eval", { tab, expression: "[outerWidth, outerHeight, innerWidth, innerHeight].join()" })).value)
  assert.equal((await mcp.call("browser_signal_start", { tab })).on, true)
  const framed = async () => (await mcp.call("eval", { tab, expression: "!!document.getElementById('opencode-browse-agent-signal')" })).value
  assert.equal(await framed(), true)
  await mcp.call("navigate", { url: "https://example.org", tab })
  await until("el marco sigue tras navegar", framed, 10)
  assert.equal((await mcp.call("browser_signal_stop", { tab })).on, false)
  assert.equal(await framed(), false)
  console.log(`memoria encendido, con una página: ${memory()}; procesos: ${(await mcp.call("browser_power_status")).memoryMB} MB`)

  step("no se apaga con una pestaña en uso; cerrada, sí, y guarda las cookies")
  await assert.rejects(mcp.call("browser_power_off"), /pestañas de agentes en uso/)
  await mcp.call("tabs", { action: "close", tab })
  for (const round of ["uno", "dos", "tres"]) {
    assert.equal(await cookies(round), round)
    started = Date.now()
    assert.equal((await mcp.call("browser_power_off")).state, "off")
    const off = Date.now() - started
    assert.equal(inside("pgrep -c 'chromium|selkies' || true"), "0")
    assert.match(inside("cat /config/.config/chromium/Default/Preferences"), /"exit_type":"Normal"/)
    started = Date.now()
    const back = await mcp.call("browser_power_on")
    console.log(`apagado ${off} ms, encendido y conectado al relay ${Date.now() - started} ms`)
    assert.deepEqual([back.state, back.browsers.length], ["on", 1])
    assert.equal(await cookies(), round)
  }
  assert.ok((await until("navegar tras volver", () => mcp.call("navigate", { url: "https://example.com" }))).tab)
  await until("DevTools tras volver", () => mcp.call("devtools_list_pages"))

  step("otro perfil, aislado y solo cuando se pide")
  assert.equal((await mcp.call("browser_profile_add", { name: "Otro" })).paired, true)
  await mcp.call("browser_power_off", { force: true })
  const only = await mcp.call("browser_power_on", { profiles: ["Otro"] })
  assert.deepEqual(only.browsers.map((id) => id.toLowerCase()), ["otro"])
  const both = await mcp.call("browser_profile_open", { name: "Default" })
  await until("los dos perfiles", async () => (await mcp.call("browser_profiles_list")).connected.filter((browser) => browser.connected).length === 2)
  assert.equal(both.profileDirectory, "Default")
  await assert.rejects(mcp.call("browser_power_on", { profiles: ["nadie"] }), /No existe el perfil/)
  // Con el navegador ya encendido también espera al perfil que se añade.
  await mcp.call("browser_power_off", { force: true })
  await mcp.call("browser_power_on")
  const added = await mcp.call("browser_power_on", { profiles: ["Otro"] })
  assert.ok(added.browsers.some((id) => id.toLowerCase() === "otro") && !added.note, JSON.stringify(added))

  step("un Chromium colgado no impide apagar")
  inside("pkill -STOP chromium")
  started = Date.now()
  assert.equal((await mcp.call("browser_power_off", { force: true })).state, "off")
  console.log(`apagado a la fuerza en ${Date.now() - started} ms`)
  assert.equal(inside("pgrep -c 'chromium|selkies' || true"), "0")
  await mcp.call("browser_power_on")

  step("redesplegar cierra bien; los emparejamientos siguen; se apaga solo")
  await mcp.call("browser_power_off", { force: true })
  await mcp.call("browser_power_on")
  assert.equal(await cookies("redeploy"), "redeploy")
  docker("stop", "-t", "10", BOX)
  await start(["-e", "BROWSER_IDLE_MINUTES=0.5", "-e", "BROWSE_RELAY_REMOTE=true"])
  const later = await session()
  assert.equal((await later.call("browser_power_on")).browsers.length, 1)
  assert.equal(await cookies(), "redeploy")
  await until("se apaga solo", async () => (await later.call("browser_power_status")).state === "off", 120)

  step("el relay admite navegadores de la red interna, y solo su enlace")
  const remote = (path) => spawnSync("docker", ["run", "--rm", "--network", `container:${BOX}`, "--entrypoint", "sh", image, "-c", `curl -s -o /dev/null -m 5 -w '%{http_code}' -H 'Host: 127.0.0.1:19988' http://$(hostname -i | cut -d' ' -f1):19988${path}`], { encoding: "utf8" }).stdout.trim()
  console.log(`relay desde fuera: /extension ${remote("/extension")}, / ${remote("/")}`)
  assert.match(inside("ss -ltn || netstat -ltn"), /(0\.0\.0\.0|\*):19988/)

  step("antes de cambiar de versión de Chromium se copian los perfiles")
  inside("printf 100.0.0.0 > '/config/.config/chromium/Last Version'")
  assert.equal((await later.call("browser_power_on")).state, "on")
  const copy = inside("ls /config/backups")
  assert.match(copy, /^chromium-100\.0\.0\.0-[\d-]+\.tar\.zst$/)
  assert.match(inside(`tar --zstd -tf /config/backups/${copy}`), /chromium\/Default\/Cookies/)

  console.log("\nTODO BIEN")
} catch (error) {
  console.error("\nFALLO:", error)
  console.error(spawnSync("docker", ["logs", "--tail", "80", BOX], { encoding: "utf8" }).stderr)
  process.exitCode = 1
} finally {
  if (!process.env.KEEP) {
    spawnSync("docker", ["rm", "-f", BOX])
    spawnSync("docker", ["volume", "rm", BOX])
  }
}
