#!/usr/bin/env node
// Cierra Chromium como lo haría una persona y espera a que termine. Matarlo con el escritorio perdía las cookies de los
// últimos segundos (2 de cada 3 veces, medido el 2027-01-01). Lo llama svc-selkies al parar, también al redesplegar: todo
// tiene que caber en los 10 s que Docker espera antes de matar el contenedor.
import { readFileSync, readdirSync } from "node:fs"

const processes = () =>
  readdirSync("/proc").filter((pid) => {
    try {
      return /^\d+$/.test(pid) && readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "chromium"
    } catch {
      return false
    }
  })
const gone = async (ms) => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) if (processes().length === 0) return true
  return false
}

if (processes().length === 0) process.exit(0)
try {
  const { webSocketDebuggerUrl } = await (await fetch("http://127.0.0.1:9222/json/version", { signal: AbortSignal.timeout(1000) })).json()
  const ws = new WebSocket(webSocketDebuggerUrl)
  ws.onopen = () => ws.send('{"id":1,"method":"Browser.close"}')
  ws.onerror = () => {}
  if (await gone(5000)) process.exit(0)
} catch {}
// No contesta: se le pide con una señal al proceso principal (los hijos llevan --type=), mejor que quitarle el escritorio.
for (const pid of processes()) {
  try {
    if (!readFileSync(`/proc/${pid}/cmdline`, "utf8").includes("--type=")) process.kill(Number(pid), "SIGTERM")
  } catch {}
}
process.exit((await gone(2000)) ? 0 : 1)
