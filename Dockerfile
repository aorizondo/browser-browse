# syntax=docker/dockerfile:1
# --- OpenCode Browse (relay + MCP), supergateway y chrome-devtools MCP, preparados en una etapa aparte ---
FROM node:24-bookworm-slim AS browse
ARG BROWSE_VERSION=0.3.1
ARG SUPERGATEWAY_VERSION=4.4.0
ARG CHROME_DEVTOOLS_VERSION=1.15.0
RUN npm install -g --omit=dev --no-audit --no-fund @opencode/browse@${BROWSE_VERSION} supergateway@${SUPERGATEWAY_VERSION} chrome-devtools-mcp@${CHROME_DEVTOOLS_VERSION} \
  && npm cache clean --force \
  && mkdir -p /opt/browse \
  && cp -L "$(find /usr/local/lib/node_modules/@opencode -path '*browse-linux-x64/bin/browse' | head -1)" /opt/browse/browse \
  && /opt/browse/browse version

# Shared browser for agents and people: Chromium with a window (not headless), streamed by Selkies over HTTPS (port 3000,
# behind Traefik). Agents drive it by CDP on 9223, on the internal Docker network only (CDP has no authentication).
FROM lscr.io/linuxserver/chromium:version-1aac4eaa

# Default Chromium flags (same as the solverius/chromium service): CDP on 127.0.0.1:9222 is required by browser-admin,
# chrome-devtools-mcp and the 9223 proxy. The service env can override it.
ENV CHROME_CLI="--profile-directory=Default --remote-debugging-port=9222 --remote-allow-origins=* --renderer-process-limit=3 --hide-crash-restore-bubble --disable-features=Translate,MediaRouter,OptimizationHints"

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
# - supergateway :18000/mcp: un único endpoint Streamable HTTP que agrega los tres MCP, con clave SUPERGATEWAY_API_KEY:
#   `browse mcp` (herramientas sin prefijo: `browser` de Bifrost), browser-admin (`browser_*`: perfiles y emparejamiento)
#   y chrome-devtools sobre CDP 127.0.0.1:9222 (prefijo `devtools_`). Configuración en /etc/supergateway/servers.json.
# - browse-profiles: al arrancar reabre los perfiles de agente emparejados.
# Estado del relay (token, claves de emparejamiento) en /config/browse (volumen). CDP 9222/9223 no cambia.
COPY --from=browse /usr/local/bin/node /usr/local/bin/node
COPY --from=browse /usr/local/lib/node_modules/supergateway /usr/local/lib/node_modules/supergateway
COPY --from=browse /usr/local/lib/node_modules/chrome-devtools-mcp /usr/local/lib/node_modules/chrome-devtools-mcp
COPY --from=browse /opt/browse/browse /usr/local/bin/browse

# chrome-devtools-mcp: el bin lo dice su package.json y lo ejecuta el node 24 copiado (shebang /usr/bin/env node).
RUN ln -sf /usr/local/lib/node_modules/supergateway/dist/index.js /usr/local/bin/supergateway \
  && chmod 755 /usr/local/lib/node_modules/supergateway/dist/index.js \
  && cdm_bin="$(node -p "require('/usr/local/lib/node_modules/chrome-devtools-mcp/package.json').bin['chrome-devtools-mcp']")" \
  && chmod 755 "/usr/local/lib/node_modules/chrome-devtools-mcp/$cdm_bin" \
  && ln -sf "/usr/local/lib/node_modules/chrome-devtools-mcp/$cdm_bin" /usr/local/bin/chrome-devtools-mcp

COPY config/supergateway.json /etc/supergateway/servers.json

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

COPY --chmod=755 <<'EOF' /custom-services.d/mcp-gateway
#!/usr/bin/with-contenv sh
sleep 3
exec s6-setuidgid abc /usr/local/bin/browse-env supergateway --config /etc/supergateway/servers.json
EOF

COPY --chmod=755 <<'EOF' /custom-services.d/browse-profiles
#!/usr/bin/with-contenv sh
# Una vez por arranque: reabre los perfiles de agente emparejados (Chromium solo abre el principal).
s6-setuidgid abc /usr/local/bin/browse-env node /usr/local/lib/browser-admin/server.mjs --open-all
exec sleep infinity
EOF

COPY --chmod=755 src/browser-admin.mjs /usr/local/lib/browser-admin/server.mjs
