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

# Navegador compartido de agentes y personas: Chromium con ventana, emitido por Selkies. El escritorio y Chromium solo
# corren mientras se usan; el relay, los MCP y browser-power están siempre.
FROM lscr.io/linuxserver/chromium:fc9708db-ls71

# La base trae Selkies 2.3.1; 2.3.2 corrige GHSA-jw9g-cp92-g9m6. Quitar cuando la base ya la incluya.
ARG SELKIES_RELEASE=2.3.2
ARG SELKIES_SHA256=781328904f983c90be4971f82d9f4202e6507c5ebc0115eda7a7620a5ef35ae1
RUN curl -fsSL -o /tmp/selkies.tar.gz "https://github.com/selkies-project/selkies/releases/download/${SELKIES_RELEASE}/selkies-${SELKIES_RELEASE}-x86_64-linux-gnu.tar.gz" \
  && echo "${SELKIES_SHA256}  /tmp/selkies.tar.gz" | sha256sum -c - \
  && rm -rf /opt/selkies && mkdir /opt/selkies && tar -xzf /tmp/selkies.tar.gz -C /opt/selkies --strip-components=1 && rm /tmp/selkies.tar.gz \
  && preload=/opt/selkies/lib/selkies/preload \
  && cp "$preload"/selkies_*_interposer*.so /usr/lib/ && cp "$preload"/libudev.so.1.0.0-fake* /opt/lib/ \
  && selkies --version | grep -F "${SELKIES_RELEASE}"

# CHROME_CLI: CDP en 127.0.0.1:9222, que usan browser-admin, chrome-devtools-mcp y el 9223. El perfil lo pone
# chromium-session. Selkies escucha solo en local: el puerto público 3000 es de browser-power.
ENV CHROME_CLI="--remote-debugging-port=9222 --renderer-process-limit=3 --hide-crash-restore-bubble --disable-features=Translate,MediaRouter,OptimizationHints" \
  S6_SERVICES_GRACETIME=9000 \
  CUSTOM_PORT=3010 \
  CUSTOM_HTTPS_PORT=3011 \
  SELKIES_ADDR=127.0.0.1 \
  START_DOCKER=false \
  NO_GAMEPAD=true \
  NO_WEBCAM=true \
  BROWSER_IDLE_MINUTES=15 \
  BROWSER_START_ON_BOOT=false \
  BROWSE_RELAY_REMOTE=false

# OpenCode Browse (anomalyco/browse): la extensión se instala sola por política en TODOS los perfiles y se empareja
# con el relay que corre en este mismo contenedor (127.0.0.1:19988, la dirección por defecto de la extensión), así que
# cualquier perfil nuevo lo encuentra sin configurar nada. Una persona puede tomar el control desde Selkies (login/2FA).
# DeveloperToolsAvailability: sin él, Chromium no deja que browser-admin ponga nombre por CDP a una extensión de política.
COPY <<'JSON' /etc/chromium/policies/managed/browse.json
{
  "ExtensionInstallForcelist": ["mfnicocicmmlkpjnaffgihfjhdgjkdjg;https://clients2.google.com/service/update2/crx"],
  "DeveloperToolsAvailability": 1
}
JSON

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

# --- El escritorio, apagado hasta que browser-power lo pida ---
# Sale del conjunto que s6 arranca (con svc-app-exit, que depende de él); sigue definido, así que `s6-rc -u` lo enciende.
# Su `run` original pasa a run.selkies, y el nuevo cierra Chromium antes de dejarlo morir.
RUN cd /etc/s6-overlay/s6-rc.d && rm user/contents.d/svc-selkies user/contents.d/svc-app-exit && mv svc-selkies/run /usr/local/bin/run-selkies
COPY --chmod=755 <<'EOF' /etc/s6-overlay/s6-rc.d/svc-selkies/run
#!/usr/bin/with-contenv bash
# Un socket de la sesión anterior haría que Chromium y Selkies no se encuentren (pantalla negra).
rm -f /config/.XDG/wayland-*
/usr/local/bin/run-selkies &
selkies=$!
killer=
stop() {
  trap '' TERM
  s6-setuidgid abc node /usr/local/lib/browser-admin/close-chromium.mjs
  kill -TERM "$selkies"
  (sleep 10; kill -KILL "$selkies") 2>/dev/null &
  killer=$!
}
trap stop TERM
while kill -0 "$selkies" 2>/dev/null; do wait "$selkies"; done
# Con KILL: el vigilante hereda que se ignore TERM.
[ -z "$killer" ] || kill -KILL "$killer" 2>/dev/null
exit 0
EOF

# Lo que Selkies lanza al empezar la sesión: Chromium con el perfil que pidió browser-power.
COPY --chmod=755 <<'EOF' /usr/local/bin/chromium-session
#!/bin/bash
profile="$(cat /run/browser-power/profile 2>/dev/null)"
# El servicio puede traer en CHROME_CLI opciones de antes: el perfil es el que se pidió, y --remote-allow-origins dejaría a
# las webs hablar con el CDP.
flags="$(printf '%s' "$CHROME_CLI" | sed -E 's/--(profile-directory|remote-allow-origins)=[^ ]*//g')"
exec /usr/bin/wrapped-chromium $flags --profile-directory="${profile:-Default}" "$@"
EOF

# Clic derecho en el escritorio: volver a abrir Chromium (con CDP) o una terminal.
COPY <<'EOF' /defaults/menu_wayland.xml
<?xml version="1.0" encoding="utf-8"?>
<openbox_menu xmlns="http://openbox.org/3.4/menu">
<menu id="root-menu" label="MENU">
<item label="Chromium" icon="/usr/share/icons/hicolor/48x48/apps/chromium.png"><action name="Execute"><command>/usr/local/bin/chromium-session</command></action></item>
<item label="Terminal" icon="/usr/share/icons/hicolor/48x48/apps/foot.png"><action name="Execute"><command>/usr/bin/foot</command></action></item>
</menu>
</openbox_menu>
EOF

COPY --chmod=755 <<'EOF' /custom-cont-init.d/10-browser
#!/bin/sh
# Singleton* lleva el nombre del contenedor anterior y Chromium rechazaría el perfil ("en uso en otro equipo").
rm -f /config/.config/chromium/Singleton*
# Sockets Wayland de un arranque anterior y ficheros de escritorio de imágenes viejas, que viven en el volumen.
rm -f /config/.XDG/wayland-* /config/.config/labwc/menu.xml /config/.config/labwc/menu.xml.bak
mkdir -p /config/.config/labwc /config/browse
printf '#!/bin/bash\nexec /usr/local/bin/chromium-session\n' > /config/.config/labwc/autostart
chown -R abc:abc /config/.config/labwc /config/browse
# Órdenes de encendido: solo abc.
install -d -o abc -g abc -m 700 /run/browser-power
EOF

# --- Servicios siempre en marcha ---
COPY --chmod=755 <<'EOF' /custom-services.d/browser-power
#!/usr/bin/with-contenv sh
exec s6-setuidgid abc /usr/local/bin/browse-env node /usr/local/lib/browser-admin/power.mjs
EOF

# El relay escucha en 127.0.0.1:19988. Con BROWSE_RELAY_REMOTE=true también en la red interna de Docker, para emparejar
# navegadores de fuera; ese enlace no va cifrado, así que tienen que llegar por un túnel (wstunnel, WireGuard).
COPY --chmod=755 <<'EOF' /custom-services.d/browse-relay
#!/usr/bin/with-contenv sh
host=127.0.0.1
[ "$BROWSE_RELAY_REMOTE" = "true" ] && host=0.0.0.0
# `browse set hostname` no vale aquí: arranca otro relay, que pelea con este por el puerto.
s6-setuidgid abc /usr/local/bin/browse-env sh -c '
  file="$XDG_CONFIG_HOME/browse/config.json"; mkdir -p "${file%/*}"
  new="$(jq --arg h "$1" ".hostname = \$h" "$file" 2>/dev/null)"
  printf "%s\n" "${new:-{\"hostname\": \"$1\"\}}" > "$file"' sh "$host"
exec s6-setuidgid abc /usr/local/bin/browse-env browse serve
EOF

# supergateway :18000/mcp: un único endpoint Streamable HTTP, con clave SUPERGATEWAY_API_KEY, que agrega `browse mcp`
# (sin prefijo), browser-admin (`browser_*`) y chrome-devtools (`devtools_`). Ver config/supergateway.json.
COPY --chmod=755 <<'EOF' /custom-services.d/mcp-gateway
#!/usr/bin/with-contenv sh
sleep 3
exec s6-setuidgid abc /usr/local/bin/browse-env supergateway --config /etc/supergateway/servers.json
EOF

COPY --chmod=755 src/browser-admin.mjs /usr/local/lib/browser-admin/server.mjs
COPY --chmod=755 src/power.mjs src/close-chromium.mjs /usr/local/lib/browser-admin/

EXPOSE 3000 9223 18000
