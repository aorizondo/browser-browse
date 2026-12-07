# solverius-browser

Navegador compartido de los agentes (y de las personas) en el VPS solverius: **una sola imagen** con Chromium + Selkies,
el relay de OpenCode Browse y los tres MCP agregados en un único endpoint. GitHub Actions la construye y la publica en
`ghcr.io/aorizondo/browser-browse`. En Easypanel corre como servicio `solverius/chromium`.

- **Chromium con ventana** (`lscr.io/linuxserver/chromium`), emitido por **Selkies** en el puerto 3000, detrás de Traefik.
  Una persona puede tomar el control para logins y 2FA. Con `CUSTOM_USER` y `PASSWORD` el acceso pide autenticación
  básica en los dos puertos, también en el websocket del stream (`SELKIES_ALLOWED_ORIGINS` debe ser el origen público).
- **CDP** en `9223`, solo en la red interna de Docker. Un nginx reescribe el Host hacia `127.0.0.1:9222`.
  Dentro del contenedor, `chrome-devtools-mcp` se conecta directamente a `127.0.0.1:9222`.
- **OpenCode Browse** ([anomalyco/browse](https://github.com/anomalyco/browse)) **dentro del mismo contenedor**:
  - `browse serve`: el relay, en `127.0.0.1:19988`, que es la dirección por defecto de la extensión. Cualquier perfil lo
    encuentra sin configurar nada. El enlace extensión↔relay no sale del contenedor.
  - La extensión se instala por política (`ExtensionInstallForcelist`) en **todos** los perfiles.
  - `browse-profiles`: al arrancar reabre los perfiles de agente emparejados. Chromium solo abre el principal, y la
    extensión de un perfil solo está conectada mientras ese perfil tiene una ventana abierta.
- **Un único MCP** en `http://<host>:18000/mcp` (Streamable HTTP, stateful, sesión de 15 min), servido por `supergateway`
  con [`config/supergateway.json`](config/supergateway.json) y con clave `SUPERGATEWAY_API_KEY`
  (Bifrost la envía como `Authorization: Bearer …`; `/healthz` no pide clave). Agrega los tres servidores:
  - `browse mcp` → herramientas sin prefijo (`navigate`, `click`, `fill`, …).
  - `src/browser-admin.mjs` → herramientas `browser_*` (perfiles y emparejamiento).
  - `chrome-devtools-mcp` sobre CDP → herramientas con prefijo `devtools_` (`devtools_take_snapshot`, `devtools_click`, …).
  - Si dos servidores ofrecen la misma herramienta gana el primero de la lista (browse); por eso `devtools_` lleva prefijo.
- Estado persistente en el volumen `/config`: perfiles en `/config/.config/chromium` y estado del relay (token, claves de
  emparejamiento) en `/config/browse`.

## Herramientas de `browser_admin`

Llegan por el mismo `/mcp`, con su nombre `browser_*`.

| Herramienta | Qué hace |
|---|---|
| `browser_profile_add {name}` | Crea el perfil `agent-<name>`, espera a que se instale la extensión, le pone el nombre y lo empareja. Después: `bf-browser` con `browser: "<name>"`. Cookies y storage aislados. |
| `browser_profile_pair {name}` | Vuelve a emparejar un perfil existente (`Default` = el principal; además restablece su dirección de relay a local). |
| `browser_profile_open {name}` | Abre un perfil y espera a que se conecte al relay. |
| `browser_profiles_list` | Perfiles en disco, navegadores conectados y emparejados. |
| `browser_pair_code {waitSeconds?}` | Devuelve al momento un código de emparejamiento para un navegador de **fuera** del contenedor (caduca a los 240 s por defecto) y la dirección del relay (`BROWSE_RELAY_PUBLIC_URL`). Solo sirve si el relay es alcanzable desde ese navegador. |
| `browser_pair_revoke {browser}` | Desempareja (no borra el perfil). Los desemparejados no se reabren al arrancar. |
| `browser_relay_status` | `browse status --json`. |
| `browser_signal_start {tab, label?, minutes?}` | Dibuja el marco de cortesía en una pestaña: borde ámbar y pastilla arriba del todo. Se mantiene al navegar dentro de esa pestaña y se quita solo a los `minutes` (15 por defecto, 120 máximo). No bloquea nada. |
| `browser_signal_stop {tab}` | Quita el marco (también el de otra sesión de MCP, si quedó). |

## Señal de cortesía

`initialize` trae `instructions` (supergateway las agrega por servidor, bajo `## browser-admin`) pidiendo al agente que
llame a `browser_signal_start {tab}` antes de actuar en una pestaña y a `browser_signal_stop {tab}` al terminar o antes
de devolvérsela a la persona. El marco es solo una señal visual para quien mira el navegador: va en la capa superior
(popover) con un shadow root cerrado y `pointer-events:none` en todo, así que no intercepta clics ni impide ninguna
llamada del agente. El servidor recuerda el target de CDP de cada pestaña para que el marco se vuelva a dibujar en cada
navegación (script registrado en un mundo aislado), y al cerrarse la sesión de MCP quita los marcos que dejó puestos.

## Construcción y publicación

`.github/workflows/build.yml`: en cada push a `main`, en tags `v*` y a mano (`workflow_dispatch`). Construye `linux/amd64`
y publica `ghcr.io/aorizondo/browser-browse:latest` y `:sha-<corto>`, con caché de GitHub Actions. Después prueba:

1. `browse version`, `chrome-devtools-mcp --version` y `supergateway --config /etc/supergateway/servers.json --checkConfig`.
2. El contenedor completo con `SUPERGATEWAY_API_KEY`: `/healthz`, `initialize` + `tools/list` en `/mcp` (deben salir
   `navigate`, `browser_pair_code` y `devtools_take_snapshot`) y `401` sin clave.
3. Un e2e de la señal de cortesía (por ahora informativo, `continue-on-error`): comprueba que las `instructions` llegan,
   empareja el Chromium del contenedor, navega, dibuja el marco, verifica que sigue tras navegar y que se quita con
   `browser_signal_stop`.

Versiones (ARGs del `Dockerfile`): `@opencode/browse` 0.3.1, `supergateway` 4.4.0, `chrome-devtools-mcp` 1.15.0.

## Despliegue (Easypanel, origen imagen)

1. Servicio App con origen **imagen** `ghcr.io/aorizondo/browser-browse:latest`. El paquete es privado: en Easypanel
   hay que dar credenciales de registro de `ghcr.io` (usuario de GitHub y un token con `read:packages`).
2. Puerto 3000 detrás de Traefik (Selkies). El 18000 solo se usa en la red interna de Docker y el 9223 también.
3. Variables de entorno del servicio:
   - `CHROME_CLI` (incluye `--remote-debugging-port=9222`).
   - `CUSTOM_USER` y `PASSWORD`: autenticación básica de Selkies (también protege el websocket). Sin ellas el navegador
     queda abierto a quien alcance el puerto 3000.
   - `SELKIES_ALLOWED_ORIGINS`: el origen público (por ejemplo `https://chromium.solverius.cloud`).
   - `SUPERGATEWAY_API_KEY`: clave del MCP; Bifrost la envía como `Authorization: Bearer …`.
4. Recursos: 1,5 CPU y 1792 MB.

Bifrost (solverius): un solo cliente MCP HTTP `browser` → `http://solverius-chromium:18000/mcp`, con auth por cabecera,
sesión fija y los virtual keys `antonio` y `opencode2`. El antiguo cliente `browser_admin` (puerto 18001) ya no existe:
sus herramientas `browser_*` llegan por ese mismo `/mcp`. Hay que borrarlo y, si hace falta, recrear `browser` con la
misma URL.
En Bifrost `connection_string` no se puede cambiar: para cambiar la URL hay que borrar el cliente y crearlo de nuevo con el
mismo `name`/`endpoint_slug`.

## Historia

- 2026-12-07: una sola imagen (GHCR, GitHub Actions) y un solo MCP en 18000 con los tres servidores agregados
  (`browse`, `browser_admin`, `chrome-devtools`). Desaparecen el segundo supergateway (18001) y el Dockerfile inline de
  Easypanel.
- 2026-11-28: el relay deja de ser el servicio aparte `solverius/browse-relay` y pasa a este contenedor. El servicio viejo
  quedó **parado, sin borrar**. Para volver atrás: restaurar el Dockerfile anterior, arrancar browse-relay, volver a crear
  el cliente `browser` de Bifrost apuntando a `http://solverius-browse-relay:8000/mcp` y volver a emparejar el perfil
  principal con ese relay.
