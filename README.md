# solverius-browser

Navegador compartido de los agentes (y de las personas) en el VPS solverius: servicio de Easypanel `solverius/chromium`.

- **Chromium con ventana** (imagen `lscr.io/linuxserver/chromium`), emitido por **Selkies** en el puerto 3000, detrás de Traefik.
  Una persona puede tomar el control para logins y 2FA.
- **CDP** en `9223`, solo en la red interna de Docker. Un nginx reescribe el Host hacia `127.0.0.1:9222`.
  Lo usa la herramienta `chromium` (chrome-devtools MCP).
- **OpenCode Browse** ([anomalyco/browse](https://github.com/anomalyco/browse)) **dentro del mismo contenedor**:
  - `browse serve`: el relay, en `127.0.0.1:19988`, que es la dirección por defecto de la extensión. Cualquier perfil lo
    encuentra sin configurar nada. El enlace extensión↔relay no sale del contenedor.
  - La extensión se instala por política (`ExtensionInstallForcelist`) en **todos** los perfiles.
  - `supergateway :18000` → `browse mcp`: el MCP `browser` de Bifrost (herramientas `bf-browser`).
  - `supergateway :18001` → `src/browser-admin.mjs`: el MCP `browser_admin` de Bifrost, para gestionar perfiles.
  - `browse-profiles`: al arrancar reabre los perfiles de agente emparejados. Chromium solo abre el principal, y la
    extensión de un perfil solo está conectada mientras ese perfil tiene una ventana abierta.
- Estado persistente en el volumen `/config`: perfiles en `/config/.config/chromium` y estado del relay (token, claves de
  emparejamiento) en `/config/browse`.

## Herramientas de `browser_admin`

| Herramienta | Qué hace |
|---|---|
| `browser_profile_add {name}` | Crea el perfil `agent-<name>`, espera a que se instale la extensión, le pone el nombre y lo empareja. Después: `bf-browser` con `browser: "<name>"`. Cookies y storage aislados. |
| `browser_profile_pair {name}` | Vuelve a emparejar un perfil existente (`Default` = el principal; además restablece su dirección de relay a local). |
| `browser_profile_open {name}` | Abre un perfil y espera a que se conecte al relay. |
| `browser_profiles_list` | Perfiles en disco, navegadores conectados y emparejados. |
| `browser_pair_revoke {browser}` | Desempareja (no borra el perfil). Los desemparejados no se reabren al arrancar. |
| `browser_relay_status` | `browse status --json`. |

## Despliegue (Easypanel, servicio App con Dockerfile inline)

1. Edita `Dockerfile.template` o `src/browser-admin.mjs` y ejecuta `python3 scripts/build-dockerfile.py`.
2. Pega `Dockerfile` en Easypanel (`updateAppSourceDockerfile` en solverius/chromium) y despliega.
3. Variables de entorno del servicio: `CHROME_CLI` (incluye `--remote-debugging-port=9222`), `SELKIES_*` y
   `SUPERGATEWAY_API_KEY` (clave de los dos MCP; Bifrost la envía como `Authorization: Bearer …`).
4. Recursos: 1,5 CPU y 1792 MB.

Bifrost (solverius): clientes MCP HTTP `browser` → `http://solverius-chromium:18000/mcp` y `browser_admin` →
`http://solverius-chromium:18001/mcp`, con auth por cabecera, sesión fija y los virtual keys `antonio` y `opencode2`.
En Bifrost `connection_string` no se puede cambiar: para cambiar la URL hay que borrar el cliente y crearlo de nuevo con el
mismo `name`/`endpoint_slug`.

## Historia

- 2026-11-28: el relay deja de ser el servicio aparte `solverius/browse-relay` y pasa a este contenedor. El servicio viejo
  quedó **parado, sin borrar**. Para volver atrás: restaurar el Dockerfile anterior, arrancar browse-relay, volver a crear
  el cliente `browser` de Bifrost apuntando a `http://solverius-browse-relay:8000/mcp` y volver a emparejar el perfil
  principal con ese relay.
