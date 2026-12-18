import { OpenCode, type ModelInfo, type PermissionRequest, type SessionInfo } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { homedir } from "node:os"
import { join } from "node:path"
import { findOpencode } from "./opencode-bin"
import { CTRL_INSTRUCTIONS } from "../shared/ctrl-instructions"
import { CliError } from "../shared/cli/protocol"
import type { CreateOptions, HarnessSource } from "./harness"
import { OpenCodeChat } from "./opencode-chat"
import type {
  McpServerConfig,
  McpServerItem,
  ModelChoices,
  ModelOption,
  ModelRef,
  HarnessService,
  RunningWork,
  SessionActivity,
  SessionItem,
} from "../shared/types"
import { OPENCODE_INSTALL } from "../shared/types"
import { ASK_SERVER, memoryAskedForms, type AskedForms } from "./questions"
import type { GatewayModelInfo } from "./gateway/prices"
import type { ChatPending, FormAnswer, FormField } from "./remote"

const SPACE_INSTRUCTIONS_KEY = "ctrl.space"
const CTRL_INSTRUCTIONS_KEY = "ctrl.cli"
/** MCP servers count as set up in ~, where global config applies. CTRL_MCP_DIR is a debug hook (docs/DEVELOPMENT.md). */
const MCP_DIR = process.env.CTRL_MCP_DIR || homedir()

type Client = ReturnType<typeof OpenCode.make>
type Event = { type: string; created?: number; data?: Record<string, unknown>; location?: { directory?: string } }
/** directory: the folder opencode files the shell under, which removing it asks for */
type Shell = { sessionID: string; command: string; directory: string; started: number }

/** Cap for the full sync on launch plus loadOlder(); sessions created afterwards are added on top. */
const MAX_SESSIONS = 1000
/** Page size for session.list, on every page (cursor pages fall back to 50 without it). */
const PAGE_SIZE = 300
/**
 * The full sync only loads sessions updated this recently; older ones wait for loadOlder() (Archived
 * section, palette search, CLI). Keeps launch and reconnects proportional to recent activity, not history.
 */
const RECENT_MS = 30 * 24 * 60 * 60_000
/** Coalesce a burst of events for one session (execution end + idle) into one fetch. */
const FETCH_DEBOUNCE_MS = 100
/**
 * Shells are listed per folder, and asking a folder makes opencode load it. So the full sync only asks the
 * folders of sessions updated this recently (a session that starts a shell gets updated), at most
 * SHELL_FOLDERS of them. Shells started later arrive as events wherever they run.
 */
const SHELL_RECENT_MS = 6 * 60 * 60_000
const SHELL_FOLDERS = 12
/** Subagents nest; walking up to the root stops here. */
const MAX_DEPTH = 16
const MAX_SUBAGENTS = 2000

/**
 * Runs inside the service. Fails once it lost its macOS login session (e.g. the terminal that
 * spawned it went away): user lookups then return the bare uid.
 */
const HEALTH_PROBE = `[ "$(/usr/bin/id -un)" != "$(/usr/bin/id -u)" ]`
const HEALTH_INTERVAL_MS = 5 * 60_000
/** How long a dropped connection only looks for the service before starting one (rediscover()). */
const REDISCOVER_MS = 30_000
const HEALTH_TIMEOUT_MS = 15_000

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function message(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

function describePermission(p: Pick<PermissionRequest, "action" | "resources">) {
  const target = p.resources[0] ? ` ${p.resources[0]}` : ""
  const text = `Waiting for permission: ${p.action}${target}`
  return text.length > 90 ? `${text.slice(0, 89)}…` : text
}

/** Events whose payload lacks what the sidebar shows (idle time, outcome, updated): re-read that one session. */
const FETCH_EVENTS = new Set([
  "session.created",
  "session.forked",
  "session.idle",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
])

/** A pending permission or question, keyed by its request/form id. Questions keep their form for the phone. */
type Form = { id: string; sessionID: string; title: string; fields?: FormField[]; metadata?: { tool?: unknown } }
const question = (form: Form, asked: number): Pending => ({
  sessionID: form.sessionID,
  detail: `Question: ${form.title}`,
  kind: "question",
  title: form.title,
  fields: form.fields ?? [],
  tool: !!form.metadata?.tool,
  asked,
})

type Pending =
  | { sessionID: string; detail: string; kind: "permission" }
  | {
      sessionID: string
      detail: string
      kind: "question"
      title: string
      fields: FormField[]
      /** Asked by the agent's `question` tool (`metadata.tool`), whose call keeps it in the transcript */
      tool: boolean
      /** When ctrl first saw it (the form.created event's time) */
      asked: number
    }

/**
 * Keeps the sidebar's session list in sync with opencode.
 *
 * One full sync on launch and after the event stream reconnects (events may
 * have been missed), of the sessions updated in the last RECENT_MS; older ones
 * load on demand (loadOlder). After that, events patch the in-memory state
 * directly, or re-read just the session they're about, so the cost of an update
 * doesn't grow with the number of sessions.
 */
export class OpenCodeService implements HarnessSource {
  readonly harness = "opencode" as const

  /** opencode's own folder (CTRL_SKILLS_DIR in tests and previews, like src/main/skill.ts), then Claude's and the shared one. */
  skillFolders() {
    const config = process.env.XDG_CONFIG_HOME || join(homedir(), ".config")
    return [process.env.CTRL_SKILLS_DIR || join(config, "opencode", "skills"), join(homedir(), ".claude", "skills"), join(homedir(), ".agents", "skills")]
  }
  client?: Client
  sessions: SessionItem[] = []
  /** MCP servers for ~, where global config applies. */
  mcp: McpServerItem[] = []
  private mcpTimer?: ReturnType<typeof setTimeout>
  private setReady!: (client: Client) => void
  /** Resolves once the opencode service is reachable. */
  ready = new Promise<Client>((resolve) => (this.setReady = resolve))

  /** Root, non-archived sessions as opencode reports them. */
  private infos = new Map<string, SessionInfo>()
  /** Running sessions, subagents included. */
  private running = new Set<string>()
  /** Subagent → the session that started it (opencode's parentID), learned as subagents start. */
  private subagentParents = new Map<string, string>()
  /** Running shells, with the session that started them (`metadata.sessionID`). */
  private shells = new Map<string, Shell>()
  /** Background activity per root session, derived in rebuild(). */
  private activityByRoot = new Map<string, SessionActivity>()
  private pending = new Map<string, Pending>()
  /** Events that arrive during a full sync are applied after it, so the snapshot can't overwrite them. */
  private buffered: Event[] | null = null
  private fetchTimers = new Map<string, ReturnType<typeof setTimeout>>()
  /**
   * Runs that ended but whose idle time/outcome haven't been fetched yet. They stay "running" until then:
   * flipping to idle first would hide the running → unread transition that sounds rely on.
   */
  private ending = new Set<string>()
  /** Deleted while a fetch was in flight: don't let the fetch bring it back. */
  private deleted = new Set<string>()
  /** Where the recent sync stopped: the older sessions it already got, and the cursor for the rest. */
  private olderStart: { head: SessionInfo[]; cursor: string | null } | null = null
  private olderLoad: Promise<void> | null = null
  /** loadOlder() was asked for: a re-sync loads the older sessions again. */
  private wantOlder = false
  /** Bumped by every full sync, so an older-load started before it doesn't merge stale data. */
  private generation = 0

  /**
   * `askedForms`: where forms posted on their own (not the `question` tool's) are kept once they settle, so
   * the chat still shows them (src/main/questions.ts). main passes the Store's.
   */
  constructor(
    private onChange: () => void,
    private askedForms: AskedForms = memoryAskedForms(),
    /** AI Gateway's price and context window for a model (src/main/gateway/prices.ts) */
    private modelInfo?: (providerID: string, id: string) => GatewayModelInfo | undefined,
  ) {}

  /** Set while the opencode service can't be reached or sessions can't be loaded. */
  problem: string | null = null

  server: HarnessService = { state: "checking" }
  private checking = false

  /** Found installed: start() ran. */
  started = false

  async start() {
    this.started = true
    await this.connect()
    void this.listen()
    setInterval(() => void this.checkHealth(), HEALTH_INTERVAL_MS)
  }

  private connecting: Promise<void> | null = null

  /** Shared while it runs: listen() and restart() can both ask at once. */
  private connect() {
    this.connecting ??= this.ensure().finally(() => (this.connecting = null))
    return this.connecting
  }

  /**
   * After the event stream drops: the service may have restarted or been replaced (crash, an opencode
   * upgrade) on a new port and password. Only looks for it at first: ensure() takes a service that's busy
   * for a few seconds for a hung one and kills it. Starts one only once none showed up for a while.
   */
  private async rediscover() {
    const deadline = Date.now() + REDISCOVER_MS
    while (Date.now() < deadline) {
      const endpoint = await Service.discover().catch(() => undefined)
      if (endpoint) {
        this.client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
        return
      }
      await sleep(1000)
    }
    await this.connect()
  }

  private async ensure() {
    // Keep retrying: the service may still be starting, or come back later.
    while (true) {
      try {
        // The default command is `opencode` from PATH, which a Finder launch may not have.
        const bin = findOpencode()
        const endpoint = await Service.ensure(bin ? { command: [bin, "serve", "--service"] } : {})
        this.client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
        return
      } catch (err) {
        this.setProblem(`Can't reach opencode: ${message(err)}`)
        await sleep(3000)
      }
    }
  }

  private setProblem(problem: string | null) {
    if (problem === this.problem) return
    this.problem = problem
    this.onChange()
  }

  private setServer(server: HarnessService) {
    if (JSON.stringify(server) === JSON.stringify(this.server)) return
    this.server = server
    this.onChange()
  }

  /** Runs HEALTH_PROBE inside the service. Only a clean failure counts: an unreachable or slow service isn't this. */
  async checkHealth() {
    const client = this.client
    if (!client || this.checking || this.server.state === "restarting") return
    this.checking = true
    try {
      const info = await client.server.info()
      const healthy = await this.probe(client)
      this.setServer({ state: healthy ? "ok" : "broken", version: info.version, pid: info.pid })
    } catch (err) {
      console.error("[ctrl] opencode health check failed", err)
    } finally {
      this.checking = false
    }
  }

  private async probe(client: Client) {
    const location = { directory: homedir() }
    const { data } = await client.shell.create({ location, command: HEALTH_PROBE, timeout: HEALTH_TIMEOUT_MS })
    try {
      let shell = data
      const deadline = Date.now() + HEALTH_TIMEOUT_MS
      while (shell.status === "running" && Date.now() < deadline) {
        await sleep(250)
        shell = (await client.shell.get({ id: shell.id, location })).data
      }
      return !(shell.status === "exited" && shell.exit !== 0)
    } finally {
      void client.shell.remove({ id: data.id, location }).catch(() => {})
    }
  }

  /** Stops the registered service (whoever started it) and starts a fresh one from ctrl. Runs in progress stop. */
  async restart() {
    if (this.server.state === "restarting") return
    this.setServer({ state: "restarting" })
    try {
      await Service.stop({ pty: "handoff" })
      // listen() picks up the new client on its next reconnect.
      await this.connect()
    } finally {
      this.server = { state: "checking" }
      this.onChange()
      await this.checkHealth()
    }
  }

  /** Snapshot of recently updated root sessions, which ones run, and what's waiting on you. */
  private async sync() {
    const client = this.client!
    const generation = ++this.generation
    // Older sessions load again once this sync is done (wantOlder); asking before then waits for nothing.
    this.olderStart = null
    this.olderLoad = null
    const [{ recent, older }, active] = await Promise.all([
      this.listRecent(),
      client.session.active().catch(() => ({}) as Record<string, unknown>),
    ])
    const roots = recent.filter((s) => !s.parentID && !s.time.archived)
    const byID = new Map(roots.map((s) => [s.id, s]))
    // Only a running session can wait on you, so only their folders are asked. Asking a folder makes
    // opencode load it (config, plugins, MCP), and every folder that ever had a session adds up.
    const running = Object.keys(active)
    const shellCutoff = Date.now() - SHELL_RECENT_MS
    const shellFolders = [
      ...new Set(roots.filter((s) => s.time.updated >= shellCutoff).map((s) => s.location.directory)),
    ].slice(0, SHELL_FOLDERS)
    // A form can also be posted to an idle session (orch ask): ask the folders of the sessions already waiting,
    // and the recent ones the shells are asked for anyway.
    const waiting = [...this.pending.values()].map((p) => p.sessionID)
    const pendingFolders = [...running, ...waiting].flatMap((id) => byID.get(id)?.location.directory ?? [])
    const [pending, shells, parents] = await Promise.all([
      this.pendingInput([...new Set([...pendingFolders, ...shellFolders])]),
      this.listShells(shellFolders),
      // Running sessions the root list doesn't have are subagents (bounded by what runs right now).
      this.parentsOf(running.filter((id) => !byID.has(id))),
    ])
    if (generation !== this.generation) return
    this.infos = byID
    this.olderStart = older
    this.olderLoad = null
    this.running = new Set(running)
    this.pending = pending
    this.shells = shells
    for (const [id, parentID] of parents) this.subagentParents.set(id, parentID)
    this.rebuild()
    this.refreshMcpSoon()
    console.log(`[ctrl] full sync: ${roots.length} recent sessions`)
    if (this.wantOlder) void this.loadOlder()
  }

  /**
   * Adds the sessions the full sync left out (not updated in RECENT_MS). Called when they're about to be
   * shown or looked up; cheap once loaded, and a no-op before the first sync.
   */
  loadOlder(): Promise<void> {
    this.wantOlder = true
    const start = this.olderStart
    if (!start || !this.client) return Promise.resolve()
    this.olderLoad ??= (async () => {
      const generation = this.generation
      const found = [...start.head]
      let cursor = start.cursor
      try {
        while (cursor && this.infos.size + found.length < MAX_SESSIONS) {
          const res = await this.client!.session.list({ cursor, limit: PAGE_SIZE })
          found.push(...res.data)
          cursor = (res.data.length ? res.cursor.next : null) ?? null
        }
      } catch (err) {
        console.error("[ctrl] loading older sessions failed", err)
      }
      if (generation !== this.generation) return
      this.olderStart = null
      let added = 0
      for (const s of found) {
        if (s.parentID || s.time.archived || this.infos.has(s.id) || this.deleted.has(s.id)) continue
        this.infos.set(s.id, s)
        added++
      }
      if (added) this.rebuild()
      console.log(`[ctrl] loaded ${added} older sessions`)
    })()
    return this.olderLoad
  }

  /** Status changes arrive one server at a time (and per folder); re-list once per burst. */
  private refreshMcpSoon() {
    clearTimeout(this.mcpTimer)
    this.mcpTimer = setTimeout(() => void this.refreshMcp(), FETCH_DEBOUNCE_MS)
  }

  private async refreshMcp() {
    try {
      const res = await this.client!.mcp.list({ location: { directory: MCP_DIR } })
      // ctrl's own server (src/main/ask.ts) isn't one of yours to watch.
      this.mcp = res.data.filter((s) => s.name !== ASK_SERVER).map((s) => ({
        name: s.name,
        status: s.status.status,
        error: "error" in s.status ? s.status.error : undefined,
      }))
      this.onChange()
    } catch (err) {
      console.error("[ctrl] mcp list failed", err)
    }
  }

  /** MCP servers as opencode's config defines them for ~ (later documents win), disabled ones left out. */
  async mcpConfigs(): Promise<McpServerConfig[]> {
    if (!this.client) return []
    const entries = await this.client.config.get({ location: { directory: MCP_DIR } })
    const servers = new Map<string, McpServerConfig | null>()
    for (const entry of entries) {
      if (entry.type !== "document") continue
      for (const [name, s] of Object.entries(entry.info.mcp?.servers ?? {})) {
        if (name === ASK_SERVER) continue
        if (s.disabled) servers.set(name, null)
        else if (s.type === "remote") servers.set(name, { name, type: "remote", url: s.url, ...(s.headers ? { headers: s.headers } : {}) })
        else servers.set(name, { name, type: "local", command: s.command, ...(s.environment ? { env: s.environment } : {}) })
      }
    }
    return [...servers.values()].filter((s): s is McpServerConfig => !!s)
  }

  /** Adds an MCP server to opencode's config for ~ and connects it. */
  async addMcp(server: McpServerConfig) {
    const config =
      server.type === "remote"
        ? { type: "remote" as const, url: server.url, ...(server.headers ? { headers: server.headers } : {}) }
        : { type: "local" as const, command: server.command, ...(server.env ? { environment: server.env } : {}) }
    await this.client!.mcp.add({ server: server.name, location: { directory: MCP_DIR }, config })
    await this.refreshMcp()
  }

  /** opencode's saved credentials (provider keys, MCP logins), once the service is up: AI Gateway keys go here (src/main/gateway). */
  async credentials() {
    return (await this.ready).credential
  }

  async reconnectMcp(server: string) {
    await this.client!.mcp.connect({ server, location: { directory: MCP_DIR } })
    await this.refreshMcp()
  }

  /**
   * Root sessions updated in the last RECENT_MS, newest first (opencode lists by update time). Stops at the
   * first page that reaches older ones, and returns where it stopped so loadOlder() can pick up from there.
   */
  private async listRecent() {
    const cutoff = Date.now() - RECENT_MS
    const recent: SessionInfo[] = []
    let res = await this.client!.session.list({ parentID: "null", limit: PAGE_SIZE })
    while (true) {
      const fresh = res.data.filter((s) => s.time.updated >= cutoff)
      recent.push(...fresh)
      const next = (res.data.length ? res.cursor.next : null) ?? null
      if (fresh.length < res.data.length || !next || recent.length >= MAX_SESSIONS) {
        const older = res.data.filter((s) => s.time.updated < cutoff)
        return { recent, older: older.length || next ? { head: older, cursor: next } : null }
      }
      res = await this.client!.session.list({ cursor: next, limit: PAGE_SIZE })
    }
  }

  /** Running shells in these folders, by shell id. */
  private async listShells(directories: string[]) {
    const out = new Map<string, Shell>()
    const results = await Promise.allSettled(
      directories.map((directory) => this.client!.shell.list({ location: { directory } })),
    )
    results.forEach((r, i) => {
      if (r.status !== "fulfilled") return
      for (const shell of r.value.data) {
        const sessionID = shell.metadata?.sessionID
        if (shell.status !== "running" || typeof sessionID !== "string") continue
        out.set(shell.id, { sessionID, command: shell.command ?? "", directory: directories[i], started: shell.time?.started ?? Date.now() })
      }
    })
    return out
  }

  /** Parent of each subagent session. */
  private async parentsOf(ids: string[]) {
    const out = new Map<string, string>()
    const results = await Promise.allSettled(ids.map((sessionID) => this.client!.session.get({ sessionID })))
    for (const r of results) if (r.status === "fulfilled" && r.value.parentID) out.set(r.value.id, r.value.parentID)
    return out
  }

  private async pendingInput(directories: string[]) {
    const out = new Map<string, Pending>()
    const results = await Promise.allSettled(
      directories.flatMap((directory) => [
        this.client!.permission.request.list({ location: { directory } }),
        this.client!.form.list({ location: { directory } }),
      ]),
    )
    for (const r of results) {
      if (r.status !== "fulfilled") continue
      for (const item of r.value.data) {
        if ("action" in item) out.set(item.id, { sessionID: item.sessionID, detail: describePermission(item), kind: "permission" })
        else {
          // Seen before this sync: it keeps the time it was asked.
          const known = this.pending.get(item.id)
          out.set(item.id, question(item as unknown as Form, known?.kind === "question" ? known.asked : Date.now()))
        }
      }
    }
    return out
  }

  private async listen() {
    while (true) {
      try {
        const events = this.client!.event.subscribe()[Symbol.asyncIterator]()
        // Open the stream before the snapshot, so nothing between the two is lost.
        const first = events.next()
        this.buffered = []
        const synced = this.sync().then(
          () => {
            this.setProblem(null)
            this.setReady(this.client!)
            void this.checkHealth()
          },
          (err) => this.setProblem(`Couldn't load sessions: ${message(err)}`),
        )
        void synced.finally(() => {
          const queued = this.buffered ?? []
          this.buffered = null
          for (const event of queued) this.apply(event)
        })
        for (let next = await first; !next.done; next = await events.next()) {
          const event = next.value as Event
          if (this.buffered) this.buffered.push(event)
          else this.apply(event)
        }
      } catch (error) {
        console.error("[ctrl] event stream failed", error)
        this.setProblem("Lost connection to opencode · retrying")
      }
      await new Promise((r) => setTimeout(r, 1000))
      if (this.server.state !== "restarting") await this.rediscover()
    }
  }

  private apply(event: Event) {
    const d = event.data ?? {}
    const id = typeof d.sessionID === "string" ? d.sessionID : undefined
    if (id) this.chat.onChange?.(id, event.type === "session.model.selected")
    switch (event.type) {
      case "permission.asked":
        this.pending.set(String(d.id), {
          sessionID: id!,
          detail: describePermission(d as unknown as PermissionRequest),
          kind: "permission",
        })
        return this.rebuild()
      case "permission.replied":
        this.pending.delete(String(d.requestID))
        return this.rebuild()
      case "form.created": {
        const form = d.form as unknown as Form
        this.pending.set(form.id, question(form, event.created ?? Date.now()))
        return this.rebuild()
      }
      case "form.replied":
        return this.settle(String(d.id), (d.answer as FormAnswer | undefined) ?? {})
      case "form.cancelled":
        return this.settle(String(d.id), null)
      case "mcp.status.changed":
        return this.refreshMcpSoon()
      case "shell.created": {
        const info = d.info as {
          id: string
          status: string
          command?: string
          cwd?: string
          time?: { started?: number }
          metadata?: Record<string, unknown>
        }
        const sessionID = info.metadata?.sessionID
        if (info.status !== "running" || typeof sessionID !== "string") return
        this.shells.set(info.id, {
          sessionID,
          command: info.command ?? "",
          directory: event.location?.directory ?? info.cwd ?? "",
          started: info.time?.started ?? Date.now(),
        })
        return this.rebuild()
      }
      case "shell.exited":
      case "shell.deleted":
        if (this.shells.delete(String(d.id))) this.rebuild()
        return
    }
    if (!id) return
    const info = this.infos.get(id)
    switch (event.type) {
      case "session.deleted":
        this.deleted.add(id)
        this.infos.delete(id)
        this.running.delete(id)
        this.subagentParents.delete(id)
        return this.rebuild()
      case "session.renamed":
        if (info) this.infos.set(id, { ...info, title: String(d.title) })
        return this.rebuild()
      case "session.moved":
        if (info) this.infos.set(id, { ...info, location: d.location as SessionInfo["location"] })
        return this.rebuild()
      case "session.viewed":
        if (info) this.infos.set(id, { ...info, time: { ...info.time, viewed: Number(d.idle) } })
        return this.rebuild()
    }
    if (event.type === "session.execution.started") {
      this.ending.delete(id)
      this.running.add(id)
      this.rebuild()
    } else if (event.type.startsWith("session.execution.")) {
      this.ending.add(id)
    }
    if (FETCH_EVENTS.has(event.type)) this.fetchSoon(id)
  }

  private fetchSoon(id: string) {
    clearTimeout(this.fetchTimers.get(id))
    this.fetchTimers.set(
      id,
      setTimeout(() => {
        this.fetchTimers.delete(id)
        void this.fetchSession(id)
      }, FETCH_DEBOUNCE_MS),
    )
  }

  /** Re-reads one session. Subagent and archived sessions stay out of the sidebar. */
  private async fetchSession(id: string) {
    let info: SessionInfo | undefined
    try {
      info = await this.client!.session.get({ sessionID: id })
    } catch {
      // Deleted meanwhile, or a transient failure the next event or sync will fix.
    }
    if (this.ending.delete(id)) this.running.delete(id)
    if (info?.parentID) this.subagentParents.set(id, info.parentID)
    if (info && !this.deleted.has(id) && !info.parentID) {
      if (info.time.archived) this.infos.delete(id)
      else this.infos.set(id, info)
    }
    this.rebuild()
  }

  /** The root session a subagent (at any depth) belongs to. */
  private rootOf(id: string) {
    let root = id
    for (let i = 0; i < MAX_DEPTH; i++) {
      const parent = this.subagentParents.get(root)
      if (!parent) break
      root = parent
    }
    return root
  }

  /**
   * The root session of a subagent session, asking opencode for parents it hasn't seen run. So a subagent
   * that runs `ctrl worktree up` gets a worktree for the session you see in the sidebar. null: no such session.
   */
  async rootSession(id: string): Promise<string | null> {
    let root = id
    for (let i = 0; i < MAX_DEPTH; i++) {
      let parent = this.subagentParents.get(root)
      if (!parent) {
        if (!this.client) return i ? root : null
        try {
          parent = (await this.client.session.get({ sessionID: root })).parentID ?? undefined
        } catch {
          return i ? root : null
        }
      }
      if (!parent) break
      root = parent
    }
    return root
  }

  /** Whether opencode still has this session (archived on its side counts as archived). undefined: can't tell right now. */
  async sessionState(id: string): Promise<"active" | "archived" | "gone" | undefined> {
    if (this.deleted.has(id)) return "gone"
    if (!this.client) return undefined
    try {
      const info = await this.client.session.get({ sessionID: id })
      return info.time.archived ? "archived" : "active"
    } catch (err) {
      const text = `${(err as { name?: string })?.name ?? ""} ${err instanceof Error ? err.message : String(err)}`
      return /not.?found|404/i.test(text) ? "gone" : undefined
    }
  }

  /** Shells and running subagents per root session. Proportional to what runs, not to how many sessions exist. */
  private rebuildActivity() {
    const out = new Map<string, SessionActivity>()
    const entry = (root: string) => {
      let a = out.get(root)
      if (!a) out.set(root, (a = { shells: 0, subagents: 0 }))
      return a
    }
    for (const { sessionID } of this.shells.values()) entry(this.rootOf(sessionID)).shells++
    for (const id of this.running) {
      if (!this.subagentParents.has(id)) continue
      entry(this.rootOf(id)).subagents++
    }
    this.activityByRoot = out
    // Every subagent ever seen would pile up: past a bound, forget the ones nothing runs in anymore.
    if (this.subagentParents.size > MAX_SUBAGENTS) {
      const shellSessions = new Set([...this.shells.values()].map((s) => s.sessionID))
      for (const id of this.subagentParents.keys())
        if (!this.running.has(id) && !shellSessions.has(id)) this.subagentParents.delete(id)
    }
  }

  activity(sessionID: string) {
    return this.activityByRoot.get(sessionID)
  }

  /** What activity() counts for a root session: its shells and running subagents, and those of its subagents. */
  work = {
    list: async (sessionID: string) => {
      const out: RunningWork[] = []
      for (const [id, shell] of this.shells)
        if (this.rootOf(shell.sessionID) === sessionID) out.push({ id, kind: "shell", title: shell.command, started: shell.started })
      const subagents = [...this.running].filter((id) => this.subagentParents.has(id) && this.rootOf(id) === sessionID)
      const infos = await Promise.allSettled(subagents.map((id) => this.client!.session.get({ sessionID: id })))
      infos.forEach((r, i) => {
        const info = r.status === "fulfilled" ? r.value : undefined
        out.push({ id: subagents[i], kind: "subagent", title: info?.title ?? "", started: info?.time?.created ?? Date.now() })
      })
      return out.sort((a, b) => a.started - b.started)
    },
    // Only what belongs to the session: the id comes from the view.
    stop: async (sessionID: string, id: string) => {
      const shell = this.shells.get(id)
      if (shell) {
        if (this.rootOf(shell.sessionID) !== sessionID) return
        await this.client?.shell.remove({ id, location: { directory: shell.directory } })
      } else if (this.subagentParents.has(id) && this.rootOf(id) === sessionID) {
        await this.client?.session.interrupt({ sessionID: id })
      }
    },
  }

  /** opencode's ⌃B: shells and subagents the turn waits for go on in the background (a no-op when there's none). */
  async background(sessionID: string) {
    await this.client?.session.background({ sessionID })
  }

  /** Derives the sidebar list from in-memory state, without touching the network. */
  private rebuild() {
    this.rebuildActivity()
    const waiting = new Map<string, string>()
    for (const p of this.pending.values()) if (!waiting.has(p.sessionID)) waiting.set(p.sessionID, p.detail)
    this.sessions = [...this.infos.values()]
      .sort((a, b) => b.time.updated - a.time.updated)
      .map((s) => ({
        id: s.id,
        harness: "opencode" as const,
        title: s.title || "New session",
        directory: s.location.directory,
        updated: s.time.updated,
        ...this.statusOf(s, this.running.has(s.id), waiting.get(s.id)),
      }))
    this.onChange()
  }

  private statusOf(
    s: SessionInfo,
    running: boolean,
    waiting: string | undefined,
  ): Pick<SessionItem, "status" | "statusDetail"> {
    if (waiting) return { status: "needs-input", statusDetail: waiting }
    if (running) return { status: "running", statusDetail: "Running" }
    const idle = s.time.idle
    const unread = idle !== undefined && (s.time.viewed === undefined || idle > s.time.viewed)
    if (!unread) return { status: "idle" }
    // You're looking at it right now, so it isn't unread: tell opencode too.
    if (s.id === this.currentSessionID) {
      void this.markViewed(s.id, idle)
      return { status: "idle" }
    }
    if (s.outcome === "failed") return { status: "failed", statusDetail: "Failed" }
    return { status: "unread", statusDetail: "Finished · unread" }
  }

  currentSessionID: string | null = null

  /** Its sessions as a chat (src/main/opencode-chat.ts); told about every event about a session. */
  readonly chat = new OpenCodeChat({
    client: () => {
      if (!this.client) throw new Error("The opencode service isn't connected")
      return this.client
    },
    connected: () => this.ready,
    pending: (sessionID) => this.pendingFor(sessionID),
    asked: (sessionID) => this.askedForms.list(sessionID),
    settled: (id, answer) => this.settle(id, answer),
    gone: (id) => {
      if (this.pending.delete(id)) this.rebuild()
    },
    model: (providerID, id) => this.modelInfo?.(providerID, id),
  })

  /**
   * A form was answered (answer null: dismissed), here or anywhere else. One posted on its own is kept, so it
   * stays in the chat where it was asked; the `question` tool's stays through its tool call. Called once per
   * way ctrl hears about it (its own answer, then the event): only the first one finds it pending.
   */
  private settle(id: string, answer: FormAnswer | null) {
    const p = this.pending.get(id)
    if (!p) return
    this.pending.delete(id)
    if (p.kind === "question" && !p.tool) {
      this.askedForms.add({ id, sessionID: p.sessionID, title: p.title, fields: p.fields, answer, asked: p.asked })
      this.chat.onChange?.(p.sessionID, false)
    }
    this.rebuild()
  }

  /** Permissions and questions waiting on you in this session, with their request/form ids. */
  pendingFor(sessionID: string): ChatPending[] {
    return [...this.pending].flatMap(([id, p]): ChatPending[] => {
      if (p.sessionID !== sessionID) return []
      if (p.kind === "permission") return [{ id, kind: p.kind, detail: p.detail }]
      return [{ id, kind: p.kind, detail: p.detail, title: p.title, fields: p.fields }]
    })
  }

  /** Optimistically clears unread/failed for a session you just opened. */
  setCurrent(sessionID: string | null) {
    this.currentSessionID = sessionID
    if (!sessionID) return
    const s = this.sessions.find((x) => x.id === sessionID)
    if (s && (s.status === "unread" || s.status === "failed")) {
      s.status = "idle"
      s.statusDetail = undefined
      void this.markViewed(sessionID)
      this.onChange()
    }
  }

  async markViewed(sessionID: string, idle?: number) {
    const at = idle ?? this.infos.get(sessionID)?.time.idle
    if (at === undefined) return
    await this.client?.session.view({ sessionID, idle: at }).catch(() => {})
  }

  async create(directory: string, opts: CreateOptions) {
    if (!this.started) throw new CliError("HARNESS_MISSING", `opencode isn't installed. Install it with: ${OPENCODE_INSTALL}`)
    if (!this.client) throw new Error("opencode isn't reachable yet, try again in a moment")
    const session = await this.client.session.create({ location: { directory }, model: opts.model })
    if (opts.instructions?.trim()) {
      // Durable and invisible in the transcript: opencode adds it to the system context of every turn.
      await this.client!.session.instructions.entry.put({
        sessionID: session.id,
        key: SPACE_INSTRUCTIONS_KEY,
        value: opts.instructions.trim(),
      })
    }
    if (opts.ctrl) await this.syncCtrlInstructions(session.id, true)
    await this.fetchSession(session.id)
    return session.id
  }

  /** What ctrl last set per session this run, so syncing the session on screen on every push is free. */
  private ctrlApplied = new Map<string, boolean>()

  /**
   * Adds or removes the ctrl instruction. Called for new sessions and for the one on screen, so sessions ctrl
   * didn't create (TUI `/new`, older ones) pick it up when opened, and setting changes reach them the same way.
   */
  async syncCtrlInstructions(sessionID: string, on: boolean) {
    if (!this.client || this.ctrlApplied.get(sessionID) === on) return
    this.ctrlApplied.set(sessionID, on)
    const entry = this.client.session.instructions.entry
    const key = CTRL_INSTRUCTIONS_KEY
    // No retry on failure: this runs on every push, and removing an entry that was never set fails too.
    await (on ? entry.put({ sessionID, key, value: CTRL_INSTRUCTIONS }) : entry.remove({ sessionID, key })).catch(
      (err) => on && console.error("[ctrl] ctrl instruction", sessionID, message(err)),
    )
  }

  /** Makes the service load its config files again (after ctrl edits opencode.json), then gives it a moment (`settle`). */
  async reloadConfig(settle = true) {
    const client = this.client
    if (client) await client.location.reload().catch((err) => console.error("[ctrl] opencode config reload", message(err)))
    if (settle) await new Promise((r) => setTimeout(r, 1500))
  }

  /**
   * Set by main: the models ctrl got from AI Gateway for each of its keys, in place of opencode's own list when
   * there are keys (src/main/gateway/models.ts).
   */
  gatewayModels?: (choices: ModelChoices) => ModelChoices

  async models(directory?: string): Promise<ModelChoices> {
    const choices = await this.listModels(directory)
    return this.gatewayModels?.(choices) ?? choices
  }

  private async listModels(directory?: string): Promise<ModelChoices> {
    const location = directory ? { directory } : undefined
    const client = await this.ready
    const providers = await client.provider.list({ location }).then(
      (r) => r.data.map((p) => ({ id: p.id, name: p.name })),
      () => [],
    )
    const providerName = (id: string) => providers.find((p) => p.id === id)?.name ?? id
    const option = (m: ModelInfo): ModelOption => ({
      providerID: m.providerID,
      id: m.id,
      name: m.name,
      providerName: providerName(m.providerID),
      vendor: m.id.includes("/") ? m.id.split("/")[0] : undefined,
      released: m.time.released,
      variants: m.variants.map((v) => v.id),
    })
    // A folder opencode hasn't loaded yet can briefly report no models.
    let list = await client.model.list({ location })
    for (let i = 0; i < 5 && list.data.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 500))
      list = await client.model.list({ location })
    }
    const rank = (id: string) => {
      const i = providers.findIndex((p) => p.id === id)
      return i === -1 ? providers.length : i
    }
    const models = list.data
      .map(option)
      .sort(
        (a, b) =>
          rank(a.providerID) - rank(b.providerID) ||
          a.providerID.localeCompare(b.providerID) ||
          (a.vendor ?? "").localeCompare(b.vendor ?? "") ||
          b.released - a.released ||
          a.name.localeCompare(b.name),
      )
    const used = new Set(models.map((m) => m.providerID))
    return {
      models,
      providers: [...used].sort((a, b) => rank(a) - rank(b)).map((id) => ({ id, name: providerName(id) })),
    }
  }

  /** The model of each session the last sync loaded (recent root sessions). */
  sessionModels(): (ModelRef | undefined)[] {
    return [...this.infos.values()].map((s) => s.model)
  }

  async rename(sessionID: string, title: string) {
    await this.client!.session.update({ sessionID, title })
    const info = this.infos.get(sessionID)
    if (info) this.infos.set(sessionID, { ...info, title })
    this.rebuild()
  }

  async remove(sessionID: string) {
    await this.client!.session.remove({ sessionID })
    this.deleted.add(sessionID)
    this.infos.delete(sessionID)
    this.running.delete(sessionID)
    this.subagentParents.delete(sessionID)
    this.rebuild()
  }
}
