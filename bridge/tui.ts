import { Plugin } from "@opencode/plugin/tui"

// Loaded only into the TUI that ctrl embeds (via OPENCODE_CLI_CONFIG_CONTENT).
// It connects back to ctrl over a local WebSocket so ctrl can drive navigation
// without restarting the TUI, and reports route changes back to ctrl.

type Inbound =
  | { type: "navigate"; sessionID: string }
  | { type: "home" }
  | { type: "reply"; id: number; ok: boolean; error?: string; spaces?: Space[]; current?: string | null }

type Space = { id: string; name: string }
type Reply = Extract<Inbound, { type: "reply" }>

export default Plugin.define({
  id: "ctrl.bridge",
  setup(ctx) {
    const url = process.env.CTRL_BRIDGE_URL
    if (!url) return

    let ws: WebSocket | undefined
    let closed = false
    let lastRoute = ""
    let retry: ReturnType<typeof setTimeout> | undefined

    const currentSession = () => {
      const route = ctx.ui.router.current()
      return route.type === "session" ? route.sessionID : null
    }

    const send = (msg: unknown) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
    }

    // Requests to ctrl, answered by a "reply" with the same id.
    let nextID = 0
    const waiting = new Map<number, (reply: Reply) => void>()
    const request = (msg: Record<string, unknown>) =>
      new Promise<Reply>((resolve) => {
        if (ws?.readyState !== WebSocket.OPEN) return resolve({ type: "reply", id: -1, ok: false, error: "ctrl isn't connected" })
        const id = ++nextID
        waiting.set(id, resolve)
        send({ ...msg, id })
      })
    const fail = (message: string) => ctx.ui.toast.show({ variant: "error", message })

    /** Runs one of ctrl's commands (src/main/slash.ts) on the session on screen. */
    const run = async (name: string, args = "") => {
      const sessionID = currentSession()
      if (!sessionID) return
      const reply = await request({ type: "command", sessionID, name, args })
      if (!reply.ok) fail(reply.error ?? `/${name} failed`)
    }

    /** /move: pick one of ctrl's spaces. */
    const move = async () => {
      const sessionID = currentSession()
      if (!sessionID) return
      const reply = await request({ type: "spaces", sessionID })
      if (!reply.ok) return fail(reply.error ?? "Couldn't list the spaces")
      const spaces = (reply.spaces ?? []).filter((s) => s.id !== reply.current)
      if (!spaces.length) return fail("No other space to move it to: create one in ctrl's sidebar")
      const picked = await ctx.ui.dialog.select({
        title: "Move to space",
        placeholder: "Search spaces",
        options: spaces.map((s) => ({ title: s.name, value: s.id })),
      })
      if (picked) await run("move", picked)
    }

    // ctrl's commands in the TUI's prompt (SLASH_COMMANDS in src/main/slash.ts). None takes arguments here: one
    // Enter runs it (opencode puts an argument command's name in the prompt first). /rename is opencode's own,
    // which renames the same session. opencode keeps its /new and /quit in the list too: this layer's low
    // priority puts ctrl's first, so they're the ones Enter picks.
    const inSession = () => ctx.ui.router.current().type === "session"
    ctx.keymap.layer(() => ({
      mode: "global",
      priority: -100,
      enabled: inSession,
      commands: [
        {
          id: "ctrl.archive",
          title: "Archive session",
          description: "Archive this session",
          group: "ctrl",
          palette: true,
          slash: { name: "archive", aliases: ["quit"] },
          run: () => run("archive"),
        },
        {
          id: "ctrl.move",
          title: "Move session to space",
          description: "Move this session to another space",
          group: "ctrl",
          palette: true,
          slash: { name: "move" },
          run: () => move(),
        },
        {
          id: "ctrl.spawn",
          title: "New child session",
          description: "New child session, opened",
          group: "ctrl",
          palette: true,
          slash: { name: "spawn" },
          run: () => run("spawn"),
        },
        {
          id: "ctrl.new",
          title: "New session here",
          description: "New session next to this one (same space and parent), opened",
          group: "ctrl",
          palette: true,
          slash: { name: "new" },
          run: () => run("new"),
        },
      ],
    }))

    const connect = () => {
      if (closed) return
      ws = new WebSocket(url)
      ws.onopen = () => {
        lastRoute = ""
        send({ type: "hello" })
      }
      ws.onmessage = (event) => {
        let msg: Inbound
        try {
          msg = JSON.parse(String(event.data))
        } catch {
          return
        }
        if (msg.type === "navigate") {
          if (!ctx.ui.tabs.enabled() || !ctx.ui.tabs.focus(msg.sessionID)) {
            ctx.ui.router.navigate({ type: "session", sessionID: msg.sessionID })
          }
        } else if (msg.type === "home") {
          ctx.ui.router.navigate({ type: "home" })
        } else if (msg.type === "reply") {
          waiting.get(msg.id)?.(msg)
          waiting.delete(msg.id)
        }
      }
      ws.onclose = () => {
        ws = undefined
        for (const resolve of waiting.values()) resolve({ type: "reply", id: -1, ok: false, error: "ctrl went away" })
        waiting.clear()
        if (!closed) retry = setTimeout(connect, 500)
      }
      ws.onerror = () => ws?.close()
    }

    // Polling keeps this independent of whether setup runs in a reactive root.
    const poll = setInterval(() => {
      const id = currentSession()
      const key = id ?? "home"
      if (key === lastRoute) return
      lastRoute = key
      send({ type: "route", sessionID: id })
    }, 150)

    connect()

    return () => {
      closed = true
      clearInterval(poll)
      clearTimeout(retry)
      ws?.close()
    }
  },
})
