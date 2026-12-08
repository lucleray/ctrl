import { app, type BrowserWindow, type WebContents } from "electron"
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs"
import { join } from "node:path"

// Keeps the window alive when its renderer dies or hangs: without this, a crashed renderer leaves an empty
// window (just the background and the traffic lights) until ctrl is quit. Everything it sees goes to
// <userData>/logs/renderer.log, with the renderer's memory every few minutes, so a blank window can be traced.

const MEMORY_EVERY_MS = 5 * 60_000
const HEARTBEAT_MS = 10_000
const HANG_GRACE_MS = 30_000
const LOG_MAX_BYTES = 2 * 1024 * 1024
// Reloads back off when the renderer keeps dying, so a crash loop doesn't spin the CPU.
const RELOAD_DELAYS_MS = [500, 5_000, 30_000, 120_000]
const CRASH_WINDOW_MS = 10 * 60_000

let logFile = ""

export function rendererLog(line: string) {
  if (!logFile) {
    const dir = join(app.getPath("userData"), "logs")
    mkdirSync(dir, { recursive: true })
    logFile = join(dir, "renderer.log")
  }
  try {
    if ((statSync(logFile, { throwIfNoEntry: false })?.size ?? 0) > LOG_MAX_BYTES) renameSync(logFile, `${logFile}.1`)
    appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`)
  } catch {}
  console.log(`[ctrl] renderer: ${line}`)
}

const mb = (kb: number) => `${Math.round(kb / 1024)}MB`

/** Memory of the window's renderer and the GPU process, from Electron's process metrics. */
function memoryLine(contents: WebContents) {
  const pid = contents.isDestroyed() ? -1 : contents.getOSProcessId()
  const metrics = app.getAppMetrics()
  const renderer = metrics.find((m) => m.pid === pid)
  const gpu = metrics.find((m) => m.type === "GPU")
  const total = metrics.reduce((sum, m) => sum + m.memory.workingSetSize, 0)
  return [
    `renderer=${renderer ? mb(renderer.memory.workingSetSize) : "gone"}`,
    `gpu=${gpu ? mb(gpu.memory.workingSetSize) : "-"}`,
    `all=${mb(total)}`,
    `processes=${metrics.length}`,
  ].join(" ")
}

export function watchRenderer(win: BrowserWindow, opts: { onRecovered(reason: string): void }) {
  const contents = win.webContents
  const crashes: number[] = []
  let loaded = false
  let probeSince = 0
  let reloadTimer: ReturnType<typeof setTimeout> | undefined
  let pendingReason = ""

  const reload = (reason: string) => {
    if (win.isDestroyed() || reloadTimer) return
    const now = Date.now()
    while (crashes.length && now - crashes[0] > CRASH_WINDOW_MS) crashes.shift()
    crashes.push(now)
    const delay = RELOAD_DELAYS_MS[Math.min(crashes.length - 1, RELOAD_DELAYS_MS.length - 1)]
    rendererLog(`reloading in ${delay}ms (${crashes.length} in the last ${CRASH_WINDOW_MS / 60_000}min)`)
    pendingReason = reason
    reloadTimer = setTimeout(() => {
      reloadTimer = undefined
      if (!win.isDestroyed()) contents.reload()
    }, delay)
  }

  contents.on("render-process-gone", (_event, details) => {
    loaded = false
    probeSince = 0
    rendererLog(`gone reason=${details.reason} exitCode=${details.exitCode} ${memoryLine(contents)}`)
    if (details.reason === "clean-exit") return
    reload(details.reason === "oom" ? "ran out of memory" : details.reason)
  })

  // Electron's unresponsive event only fires for unanswered input, so a hang nobody clicks on goes unseen:
  // a heartbeat runs a no-op script in the page, and a page that doesn't answer in time is restarted.
  const heartbeat = () => {
    if (win.isDestroyed() || !loaded || reloadTimer) return
    if (probeSince) {
      if (Date.now() - probeSince < HANG_GRACE_MS) return
      probeSince = 0
      loaded = false
      rendererLog(`no answer for ${HANG_GRACE_MS / 1000}s, restarting it ${memoryLine(contents)}`)
      // Crashing it hands over to render-process-gone, which reloads.
      contents.forcefullyCrashRenderer()
      return
    }
    const since = Date.now()
    probeSince = since
    contents
      .executeJavaScript("1")
      .catch(() => {})
      .finally(() => {
        if (probeSince !== since) return
        if (Date.now() - since > HEARTBEAT_MS) rendererLog(`answered after ${Math.round((Date.now() - since) / 1000)}s`)
        probeSince = 0
      })
  }

  contents.on("unresponsive", () => rendererLog(`unresponsive ${memoryLine(contents)}`))
  contents.on("responsive", () => rendererLog("responsive again"))
  contents.on("did-start-loading", () => {
    loaded = false
    probeSince = 0
  })

  contents.on("did-fail-load", (_event, code, description, url, isMainFrame) => {
    if (isMainFrame) rendererLog(`load failed code=${code} ${description} ${url}`)
  })

  contents.once("did-finish-load", () => rendererLog(`started ${memoryLine(contents)}`))
  contents.on("did-finish-load", () => {
    loaded = true
    if (!pendingReason) return
    const reason = pendingReason
    pendingReason = ""
    rendererLog(`reloaded ${memoryLine(contents)}`)
    opts.onRecovered(reason)
  })

  const heartbeatTimer = setInterval(heartbeat, HEARTBEAT_MS)
  const memoryTimer = setInterval(() => {
    if (!win.isDestroyed()) rendererLog(`memory ${memoryLine(contents)}`)
  }, MEMORY_EVERY_MS)
  win.on("closed", () => (clearInterval(memoryTimer), clearInterval(heartbeatTimer)))
}

/** The GPU and utility processes: a dead GPU process can blank the window too. */
export function watchChildProcesses() {
  app.on("child-process-gone", (_event, details) => {
    rendererLog(
      `child gone type=${details.type} reason=${details.reason} exitCode=${details.exitCode}${details.name ? ` name=${details.name}` : ""}`,
    )
  })
}
