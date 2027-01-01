# browser-browse

Navegador compartido de los agentes (y de las personas): **una sola imagen** con Chromium + Selkies, el relay de OpenCode
Browse y los tres MCP agregados en un único endpoint. **El relay y el MCP están siempre en marcha; el escritorio y Chromium
solo mientras se usan.** GitHub Actions la construye, la prueba y la publica en `ghcr.io/aorizondo/browser-browse`. En
Easypanel corre como servicio `solverius/chromium`, en yukikaze.

| Pieza | Puerto | Siempre en marcha |
|---|---|---|
| `browser-power` ([`src/power.mjs`](src/power.mjs)): enciende, apaga y hace de puerta a las personas | 3000, público | sí |
| MCP único (`supergateway`) | 18000 | sí |
| Relay de [OpenCode Browse](https://github.com/anomalyco/browse) | 19988, local | sí |
| CDP para otros contenedores, sin autenticación | 9223, red interna | sí; con el navegador apagado responde 503 |
| Escritorio (Selkies) y Chromium: servicio s6 `svc-selkies` | 3010 y 9222, locales | **no** |

## Encender y apagar

| Cómo | Encender | Apagar |
|---|---|---|
| Agente | `browser_power_on {profiles?}` | `browser_power_off {force?}` |
| Persona | la dirección de siempre muestra un botón y los perfiles | `/__power` |
| Solo | nunca, salvo `BROWSER_START_ON_BOOT=true` | tras `BROWSER_IDLE_MINUTES` (15) sin uso; `0` = nunca |

- Abre solo los perfiles pedidos; sin decir ninguno, el principal (`Default`).
- No se apaga con una persona conectada ni con pestañas de agentes usadas en los últimos 5 minutos, salvo `force`. Una pestaña
  del navegador de una persona que se queda abierta en el escritorio cuenta como persona conectada.
- **Chromium se cierra por CDP antes de parar el escritorio**, también al redesplegar: matarlo perdía las cookies de los
  últimos segundos. Lo hace el propio servicio ([`src/close-chromium.mjs`](src/close-chromium.mjs)).
- Antes de encender con un Chromium de otra versión mayor se copian los perfiles, sin cachés, a `/config/backups` (se guardan las
  3 últimas copias): el nuevo los migra y el viejo ya no los abriría. Para volver atrás hay que restaurar esa copia.

## Herramientas de `browser-admin`

Llegan por el mismo `/mcp`, junto a las de `browse` (sin prefijo) y las de `chrome-devtools-mcp` (`devtools_`).

| Herramienta | Qué hace |
|---|---|
| `browser_power_on {profiles?}` | Enciende y espera a que los perfiles se conecten al relay. |
| `browser_power_off {force?}` | Apaga, si nadie lo usa. |
| `browser_power_status` | Encendido o no, personas conectadas, minutos sin uso y memoria real (la de Easypanel suma la caché de disco). |
| `browser_profile_add {name}` | Crea el perfil `agent-<name>`, espera a que se instale la extensión, le pone el nombre y lo empareja. Cookies y storage aislados. |
| `browser_profile_pair {name}` | Vuelve a emparejar un perfil existente (`Default` = el principal). |
| `browser_profile_open {name}` | Abre un perfil más y espera a que se conecte. |
| `browser_profiles_list` | Perfiles en disco, navegadores conectados y emparejados. |
| `browser_pair_code {waitSeconds?}` | Código para emparejar un navegador de **fuera** (abajo). |
| `browser_pair_revoke {browser}` | Desempareja. No borra el perfil. |
| `browser_relay_status` | `browse status --json`. |
| `browser_signal_start {tab, label?, minutes?}` / `browser_signal_stop {tab}` | Marco de cortesía en una pestaña: solo una señal visual, no bloquea nada. |

Las que necesitan el navegador lo encienden solas, salvo las de `browse` y `devtools_`. El orden de los servidores en
[`config/supergateway.json`](config/supergateway.json) decide quién gana si dos ofrecen la misma herramienta.

## Emparejar un navegador de fuera

El relay admite varios navegadores a la vez, también con el de este contenedor apagado. El enlace de la extensión es `ws://`, **sin
cifrar**, así que no se publica: se llega por un túnel.

1. `BROWSE_RELAY_REMOTE=true` en el servicio: el relay escucha también en la red interna de Docker (solo el enlace de la
   extensión; su API sigue siendo local).
2. En el otro equipo, un túnel que deje el relay en su `127.0.0.1:19988`, que es donde la extensión lo busca. Por ejemplo, con
   wstunnel: `wstunnel client -L tcp://127.0.0.1:19988:solverius_chromium:19988 wss://<servidor>`.
3. La extensión [OpenCode Browse](https://opencode.ai/browse) en ese navegador, y el código de `browser_pair_code`.

Quien tenga la clave del MCP podrá abrir pestañas con las sesiones de ese navegador: mejor un perfil aparte que el personal.

## Variables del servicio

| Variable | Para qué |
|---|---|
| `CUSTOM_USER`, `PASSWORD` | Contraseña del puerto 3000. Sin `PASSWORD` queda abierto a quien llegue. |
| `SUPERGATEWAY_API_KEY` | Clave del MCP (`Authorization: Bearer …`). |
| `BROWSER_IDLE_MINUTES`, `BROWSER_START_ON_BOOT`, `BROWSE_RELAY_REMOTE` | Arriba. |
| `CHROME_CLI` | Opciones de Chromium. Tiene que llevar `--remote-debugging-port=9222`. |
| `SELKIES_*` | Calidad del escritorio: `SELKIES_ENCODER`, `SELKIES_FRAMERATE`, `SELKIES_VIDEO_CRF`… ([documentación](https://docs.selkies.io)). |

El volumen `/config` guarda los perfiles (`.config/chromium`), el estado y los emparejamientos del relay (`browse`) y las copias
(`backups`).

## Construcción, pruebas y despliegue

`.github/workflows/build.yml` construye `linux/amd64`, publica `:latest` y `:sha-<corto>` y después comprueba el MCP y el marco
de cortesía. La prueba completa, [`test/e2e.mjs`](test/e2e.mjs), se pasa a mano antes de subir:
`docker build -t browser-browse:test . && node test/e2e.mjs`.

En Easypanel: servicio App con origen **imagen** `ghcr.io/aorizondo/browser-browse:sha-<corto>` (el paquete es público), dominio al
puerto 3000 y otro al 18000, 1,5 CPU y 1792 MB.

La base `linuxserver/chromium` y Selkies van fijados en el `Dockerfile`; Selkies se sustituye por el 2.3.2 porque la base trae
el 2.3.1, con un aviso de seguridad.

## Historia

- 2027-01-01: el navegador se enciende y se apaga; relay y MCP siempre en marcha. Base nueva con Selkies 2.x, sin nginx ni
  labwc: el puerto 9223 y el 3000 son de `browser-power`.
- 2026-12-07: una sola imagen (GHCR, GitHub Actions) y un solo MCP en 18000 con los tres servidores agregados.
- 2026-11-28: el relay deja de ser el servicio aparte `solverius/browse-relay` y pasa a este contenedor.
