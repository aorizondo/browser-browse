# syntax=docker/dockerfile:1
# --- OpenCode Browse (relay + MCP) y supergateway, preparados en una etapa aparte ---
FROM node:24-bookworm-slim AS browse
ARG BROWSE_VERSION=0.1.5
ARG SUPERGATEWAY_VERSION=4.2.0
RUN npm install -g --omit=dev --no-audit --no-fund @opencode/browse@${BROWSE_VERSION} supergateway@${SUPERGATEWAY_VERSION} \
  && npm cache clean --force \
  && mkdir -p /opt/browse \
  && cp -L "$(find /usr/local/lib/node_modules/@opencode -path '*browse-linux-x64/bin/browse' | head -1)" /opt/browse/browse \
  && /opt/browse/browse version

# Shared browser for agents and people: Chromium with a window (not headless), streamed by Selkies over HTTPS (port 3000,
# behind Traefik). Agents drive it by CDP on 9223, on the internal Docker network only (CDP has no authentication).
FROM lscr.io/linuxserver/chromium:version-1aac4eaa

# Chromium with a window only listens on 127.0.0.1:9222 and rejects Host headers that are not an IP or localhost, so
# containers calling it by service name got "Host header is specified and is not an IP address or localhost" (socat only
# worked by IP, which changes on every deploy). The image's own nginx serves 9223: it sends Host 127.0.0.1:9222 and
# rewrites the ws:// URLs in /json back to the host the client used.
COPY <<'EOF' /etc/nginx/conf.d/cdp.conf
map $http_upgrade $cdp_connection_upgrade {
  default upgrade;
  ''      close;
}
server {
  listen 9223;
  access_log off;
  location / {
    proxy_pass http://127.0.0.1:9222;
    proxy_http_version 1.1;
    proxy_set_header Host 127.0.0.1:9222;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $cdp_connection_upgrade;
    proxy_set_header Accept-Encoding "";
    proxy_read_timeout 1d;
    proxy_send_timeout 1d;
    sub_filter_types application/json;
    sub_filter_once off;
    sub_filter "127.0.0.1:9222" "$http_host";
  }
}
EOF

# Singleton* files carry the old container's hostname and, after a redeploy, make Chromium refuse the profile
# ("in use by another computer"), which looked like the browser hanging or restarting.
COPY --chmod=755 <<'EOF' /custom-cont-init.d/10-chromium-singleton
#!/bin/sh
rm -f /config/.config/chromium/Singleton*
# Sockets Wayland viejos en /config/.XDG (volumen): si sobreviven a un redespliegue, el compositor nuevo arranca en
# wayland-2/3 mientras labwc y Selkies esperan wayland-0/1, y la pantalla sale negra (2026-11-25).
rm -f /config/.XDG/wayland-*
# menu.xml is only copied when missing, so an existing profile volume would keep the old menu
mkdir -p /config/.config/labwc
cp /defaults/menu_wayland.xml /config/.config/labwc/menu.xml
chown -R abc:abc /config/.config/labwc
EOF

# Reopening Chromium from the menu must keep CDP: the stock entry starts it without $CHROME_CLI, and labwc does not
# expand variables in Execute.
COPY --chmod=755 <<'EOF' /usr/local/bin/chromium-cdp
#!/bin/sh
exec /usr/bin/wrapped-chromium --enable-features=UseOzonePlatform --ozone-platform=wayland $CHROME_CLI "$@"
EOF

# Right-click on the desktop: Chromium, the window list (to restore minimized windows: there is no taskbar) and a terminal.
COPY <<'EOF' /defaults/menu_wayland.xml
<?xml version="1.0" encoding="utf-8"?>
<openbox_menu xmlns="http://openbox.org/3.4/menu">
<menu id="root-menu" label="MENU">
<item label="Chromium" icon="/usr/share/icons/hicolor/48x48/apps/chromium.png"><action name="Execute"><command>/usr/local/bin/chromium-cdp</command></action></item>
<menu id="client-list-combined-menu" />
<item label="Terminal" icon="/usr/share/icons/hicolor/48x48/apps/foot.png"><action name="Execute"><command>/usr/bin/foot</command></action></item>
</menu>
</openbox_menu>
EOF


# OpenCode Browse (anomalyco/browse): la extensión se instala sola por política en TODOS los perfiles y se empareja
# con el relay que corre en este mismo contenedor (127.0.0.1:19988, la dirección por defecto de la extensión), así que
# cualquier perfil nuevo lo encuentra sin configurar nada. Una persona puede tomar el control desde Selkies (login/2FA).
COPY <<'JSON' /etc/chromium/policies/managed/browse.json
{
  "ExtensionInstallForcelist": ["mfnicocicmmlkpjnaffgihfjhdgjkdjg;https://clients2.google.com/service/update2/crx"]
}
JSON

# --- Relay de OpenCode Browse dentro del contenedor (2026-11-28; antes era el servicio solverius/browse-relay) ---
# - `browse serve`: relay en 127.0.0.1:19988 (solo local; el enlace con la extensión no sale del contenedor).
# - supergateway :18000 -> `browse mcp` (MCP `browser` de Bifrost: bf-browser), con clave SUPERGATEWAY_API_KEY.
# - supergateway :18001 -> browser-admin (MCP `browser_admin` de Bifrost): crear/emparejar/abrir perfiles, listar, revocar.
# - browse-profiles: al arrancar reabre los perfiles de agente emparejados.
# Estado del relay (token, claves de emparejamiento) en /config/browse (volumen). CDP 9222/9223 no cambia.
COPY --from=browse /usr/local/bin/node /usr/local/bin/node
COPY --from=browse /usr/local/lib/node_modules/supergateway /usr/local/lib/node_modules/supergateway
COPY --from=browse /opt/browse/browse /usr/local/bin/browse
RUN ln -sf /usr/local/lib/node_modules/supergateway/dist/index.js /usr/local/bin/supergateway \
  && chmod 755 /usr/local/lib/node_modules/supergateway/dist/index.js

COPY --chmod=755 <<'EOF' /usr/local/bin/browse-env
#!/bin/sh
# Entorno común del relay, del MCP y de browser-admin: todos leen el mismo relay-token.
export HOME=/config/browse XDG_CONFIG_HOME=/config/browse/.config XDG_DATA_HOME=/config/browse/.local/share \
  XDG_STATE_HOME=/config/browse/.local/state XDG_CACHE_HOME=/config/browse/.cache \
  OPENCODE_BROWSER_AUTO_UPDATE=off OPENCODE_BROWSER_TOOLS=plain
mkdir -p "$XDG_CONFIG_HOME" "$XDG_DATA_HOME" "$XDG_STATE_HOME" "$XDG_CACHE_HOME"
exec "$@"
EOF

COPY --chmod=755 <<'EOF' /custom-cont-init.d/20-browse-dirs
#!/bin/sh
mkdir -p /config/browse
chown -R abc:abc /config/browse
EOF

COPY --chmod=755 <<'EOF' /custom-services.d/browse-relay
#!/usr/bin/with-contenv sh
exec s6-setuidgid abc /usr/local/bin/browse-env browse serve
EOF

COPY --chmod=755 <<'EOF' /custom-services.d/browse-mcp
#!/usr/bin/with-contenv sh
sleep 3
exec s6-setuidgid abc /usr/local/bin/browse-env supergateway --stdio "browse mcp" --outputTransport streamableHttp \
  --stateful --sessionTimeout 900000 --port 18000 --healthEndpoint /healthz
EOF

COPY --chmod=755 <<'EOF' /custom-services.d/browser-admin
#!/usr/bin/with-contenv sh
sleep 3
exec s6-setuidgid abc /usr/local/bin/browse-env supergateway --stdio "node /usr/local/lib/browser-admin/server.mjs" \
  --outputTransport streamableHttp --stateful --sessionTimeout 900000 --port 18001 --healthEndpoint /healthz
EOF

COPY --chmod=755 <<'EOF' /custom-services.d/browse-profiles
#!/usr/bin/with-contenv sh
# Una vez por arranque: reabre los perfiles de agente emparejados (Chromium solo abre el principal).
s6-setuidgid abc /usr/local/bin/browse-env node /usr/local/lib/browser-admin/server.mjs --open-all
exec sleep infinity
EOF

COPY --chmod=755 <<'ADMINJS' /usr/local/lib/browser-admin/server.mjs
#!/usr/bin/env node
// browser-admin: MCP (stdio) para administrar los perfiles del Chromium compartido y su emparejamiento con el relay de
// OpenCode Browse que corre en este mismo contenedor (127.0.0.1:19988). Lo sirve supergateway por HTTP a Bifrost.
// Herramientas: browser_profile_add, browser_profile_pair, browser_profiles_list, browser_pair_revoke, browser_relay_status.
import { spawn, execFile } from "node:child_process"
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { createInterface } from "node:readline"

const EXT_ID = "mfnicocicmmlkpjnaffgihfjhdgjkdjg"
const CHROME_HOME = "/config"
const USER_DATA = `${CHROME_HOME}/.config/chromium`
const CDP = "http://127.0.0.1:9222"
const PAIR_WAIT_S = 240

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
const profileDir = (name) => (name === "Default" ? "Default" : `agent-${slug(name)}`)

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

async function evalInWorker(c, targetId, expression) {
  const { sessionId } = await c.send("Target.attachToTarget", { targetId, flatten: true })
  try {
    const r = await c.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || "error al evaluar")
    return r.result?.value
  } finally {
    await c.send("Target.detachFromTarget", { sessionId }).catch(() => {})
  }
}

// ---------- emparejamiento ----------
function startPair() {
  return new Promise((resolve, reject) => {
    const p = spawn("browse", ["pair", "--wait-seconds", String(PAIR_WAIT_S)], { stdio: ["ignore", "pipe", "pipe"] })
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
  const c = await cdp()
  try {
    const workers = await extensionWorkers(c)
    const before = new Set(workers.map((t) => t.browserContextId))
    if (dir === "Default") {
      // El perfil principal pudo quedar apuntando a un relay remoto: se vuelve al de este contenedor (127.0.0.1).
      const { defaultBrowserContextId } = await c.send("Target.getBrowserContexts")
      const main = workers.find((t) => t.browserContextId === defaultBrowserContextId)
      if (main) await evalInWorker(c, main.targetId, `chrome.storage.local.remove("agentRelayAddress").then(() => true)`)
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

async function relayBrowsers() {
  const r = await run("browse", ["status", "--json"])
  try {
    return JSON.parse(r.stdout).extension?.browsers ?? []
  } catch {
    return []
  }
}

async function pairedNames() {
  // `browse pair --list`: una línea "<id>  <nombre>" por navegador, seguida de líneas sangradas con detalles.
  const r = await run("browse", ["pair", "--list"])
  return r.stdout.split("\n").filter((l) => l && !/^\s/.test(l)).map((l) => l.trim().split(/\s{2,}/).pop())
}

async function openProfile(name, { wait = true } = {}) {
  const dir = profileDir(name)
  if (!existsSync(`${USER_DATA}/${dir}/Preferences`)) throw new Error(`No existe el perfil ${dir}; créalo con browser_profile_add`)
  openInProfile(dir, "about:blank")
  if (!wait) return { profileDirectory: dir }
  for (let i = 0; i < 60; i++) {
    await sleep(1000)
    const b = (await relayBrowsers()).find((x) => x.name === name || x.id === name)
    if (b?.connected) return { profileDirectory: dir, browser: b.id, connected: true }
  }
  return { profileDirectory: dir, connected: false, note: "Se abrió pero no se conectó al relay en 60 s; prueba browser_profile_pair" }
}

async function openAllPaired() {
  // Al arrancar el contenedor Chromium solo abre el perfil principal: se reabren los perfiles de agente emparejados.
  for (let i = 0; i < 120 && !chromeEnv(); i++) await sleep(2000)
  await sleep(10000)
  for (const name of await pairedNames()) {
    const dir = profileDir(name)
    if (dir !== "Default" && existsSync(`${USER_DATA}/${dir}/Preferences`)) {
      try {
        openInProfile(dir, "about:blank")
        await sleep(3000)
      } catch {}
    }
  }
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
      "Abre un perfil existente (su extensión solo está conectada al relay mientras el perfil tiene una ventana abierta) y espera a que aparezca en bf-browser. Los perfiles emparejados se reabren solos al reiniciar el contenedor.",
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
    name: "browser_relay_status",
    description: "Estado del relay de browse de este contenedor (`browse status --json`).",
    inputSchema: { type: "object", properties: {} },
  },
]

async function callTool(name, args = {}) {
  switch (name) {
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
    case "browser_relay_status": {
      const r = await run("browse", ["status", "--json"])
      try {
        return JSON.parse(r.stdout)
      } catch {
        return { output: (r.stdout + r.stderr).trim() }
      }
    }
    default:
      throw new Error(`Herramienta desconocida: ${name}`)
  }
}

if (process.argv.includes("--open-all")) {
  await openAllPaired()
  process.exit(0)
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
          serverInfo: { name: "browser-admin", version: "1.0.0" },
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
ADMINJS
