import { randomBytes } from "node:crypto"
import { spawn as spawnProcess, type ChildProcessWithoutNullStreams } from "node:child_process"
import { existsSync } from "node:fs"
import { open as openFile, stat } from "node:fs/promises"
import { homedir } from "node:os"
import { AcpClient, AcpError, type AcpTransport } from "./acp/client"
import { Transcript, type SessionUpdate } from "./acp/transcript"
import { fxID, rawID, type LiveStatus } from "./fx"
import { emptySpend, parseLogLines, readSpend, sessionLog, type FxSpend } from "./fx-store"
import { spend as spent, type GatewayModelInfo } from "./gateway/prices"
import type { HarnessChat } from "./harness"
import { ASK_SERVER } from "./questions"
import type { ChatPending } from "./remote"
import type { ChatItem, ChatPage, ChatQueued } from "./remote-chat"
import type { ChatAttachment, ChatStats, ModelRef } from "../shared/types"

/**
 * fx sessions as a chat (src/main/harness.ts → HarnessChat), over `fx acp`: one fx process per open session,
 * speaking the Agent Client Protocol on its stdio (src/main/acp/client.ts), up to MAX_LIVE at once. The
 * process loads the session (`session/load` replays it into a Transcript), runs its turns (`session/prompt`),
 * and answers its permission requests from the chat. fx holds the session's lock while the process runs.
 *
 * Sessions made in a terminal (before ctrl ran every fx session as a chat, or in fx itself) are read-only
 * (`readOnly`): their transcript comes from their log, and no process starts for them.
 *
 * Errors from fx are plain errors with fx's message.
 */

/** fx processes kept alive at once; the least recently used idle ones are closed past this. */
export const MAX_LIVE = 12

/** A read-only session's log: only its end is read, so big sessions stay cheap. */
const LOG_TAIL = 8 * 1024 * 1024
/** Bytes of a log read at once while adding up a session's spend */
const SPEND_CHUNK = 4 * 1024 * 1024
/** Messages per page of a read-only session */
const LOG_PAGE = 40

export const READ_ONLY = "This session was made in a terminal: it's read-only"

type Deps = {
  /** fx's binary, when found (src/main/fx.ts findFx). */
  bin(): string | undefined
  /** Environment for the process (child-env + FX_ENV). */
  env(): Record<string, string>
  /** Made in a terminal: read from its log, never continued. */
  readOnly(sessionID: string): boolean
  /** A session's folder, for `session/load` (undefined: unknown session). */
  directory(sessionID: string): string | undefined
  /** The session on screen, never closed to make room for another. */
  current(): string | null
  /** A process started for a session (fx holds its lock now). */
  onOpen(sessionID: string): void
  /** Its status changed (working, blocked, done, error), for the sidebar. */
  onStatus(sessionID: string, status: LiveStatus | undefined): void
  /** The process is gone. */
  onExit(sessionID: string, code: number | null): void
  /** AI Gateway's price and context window for a model, when it lists it (src/main/gateway/prices.ts). */
  model?(providerID: string, id: string): GatewayModelInfo | undefined
  /** ctrl's question server for this route (src/main/ask.ts), null while it isn't up: each session gets it over ACP. */
  askUrl?(route: string): string | null
  /** Tests: a fake agent instead of a real process. */
  spawn?: (bin: string, args: string[], opts: { cwd: string; env: Record<string, string> }) => ChildProcessWithoutNullStreams
  now?: () => number
}

type Permission = {
  id: string
  detail: string
  options: { optionId: string; kind: string }[]
  resolve(result: unknown): void
}

type ConfigOption = { id: string; currentValue?: unknown; options?: { value: string; name?: string }[] }

type Open = {
  sessionID: string
  /** In its question server's URL (`fx/<token>`), so ctrl knows which session asks */
  token: string
  proc: ChildProcessWithoutNullStreams
  client: AcpClient
  transcript: Transcript
  /** initialize + session/load (or session/new) done */
  ready: Promise<void>
  /** The running turn's prompt request */
  turn: Promise<unknown> | null
  pending: Permission[]
  /** Steers sent during a turn, not yet taken by it (shown as the chat's queue) */
  steers: { id: string; text: string }[]
  status: LiveStatus | undefined
  config: ConfigOption[]
  usage: { used: number; size: number } | null
  cwd: string
  /** Main knows this process (onOpen), so it hears when it's gone (onExit) */
  registered: boolean
  gone: boolean
  /** Last shown or started, to close the least recently used past MAX_LIVE */
  lastUsed: number
}

export type NewChatOptions = {
  cwd: string
  model?: ModelRef
  /** Appended to fx's system prompt, kept with the session (space instructions, the ctrl instruction). */
  instructions?: string
}

const STEER_MAX = 64 * 1024

/** fx's error when another process holds the session (its lock): fx in a terminal, or another ctrl. */
const isBusy = (err: unknown) => err instanceof AcpError && /busy/i.test(err.message)

export class FxChat implements HarnessChat {
  private open = new Map<string, Open>()
  private seq = 0
  private version: string
  /** The process started ahead of time for the next new session (warm) */
  private spare?: { session: Open; bin: string | undefined; ready: Promise<void> }
  private keepWarm = false

  onChange?: (sessionID: string, modelChanged: boolean) => void

  constructor(
    private deps: Deps,
    version = "0",
  ) {
    this.version = version
  }

  // ---------- processes ----------

  /** The sessions with a process now, most recently used first. */
  sessions() {
    return [...this.open.values()]
      .filter((o) => o.registered)
      .sort((a, b) => b.lastUsed - a.lastUsed)
      .map((o) => o.sessionID)
  }

  has(sessionID: string) {
    return !!this.open.get(sessionID)?.registered
  }

  status(sessionID: string) {
    return this.open.get(sessionID)?.status
  }

  pids() {
    return [...this.open.values()].map((o) => o.proc.pid).filter((p): p is number => typeof p === "number")
  }

  isOurPid(pid: number) {
    return this.pids().includes(pid)
  }

  /**
   * Starts the session's process when none runs (and loads the session into it), else returns the one that
   * does. `background`: not for the screen (restoring at launch), so it's the first to go past MAX_LIVE. Fails
   * when fx holds the session elsewhere ("Session is busy"), when fx isn't installed, or for a read-only session.
   */
  async ensure(sessionID: string, background = false): Promise<Open> {
    if (this.deps.readOnly(sessionID)) throw new Error(READ_ONLY)
    const existing = this.open.get(sessionID)
    if (existing) {
      if (!background) existing.lastUsed = Date.now()
      await existing.ready
      return existing
    }
    const cwd = this.deps.directory(sessionID)
    if (cwd === undefined) throw new Error("This session doesn't exist anymore")
    const session = this.start(sessionID, cwd, [])
    if (background) session.lastUsed -= 3_600_000
    session.ready = (async () => {
      await this.initialize(session)
      try {
        const result = await session.client.request<{ configOptions?: ConfigOption[] }>("session/load", {
          sessionId: rawID(sessionID),
          cwd: session.cwd,
          mcpServers: this.mcpServers(session),
        })
        session.config = result?.configOptions ?? []
      } catch (err) {
        throw isBusy(err) ? new Error("This session is open in fx elsewhere") : err
      }
      // A replay doesn't end turns: whatever it drew is history.
      session.transcript.endTurn()
    })()
    await session.ready.catch((err) => {
      this.kill(session)
      throw err
    })
    return session
  }

  /**
   * Keeps one `fx acp` process started and initialized ahead of time, for the next new chat session: fx takes
   * about a second (more when cold) to answer `initialize`, and `session/new` is instant after that. It holds
   * no session, so it serves any folder and model (create sets both per session). Called again after each use.
   */
  warm() {
    this.keepWarm = true
    if (this.spare || !this.deps.bin()) return
    let session: Open
    try {
      session = this.start(`spare_${++this.seq}`, homedir(), [], false)
    } catch (err) {
      console.error("[ctrl] fx acp spare failed to start", err)
      return
    }
    this.open.delete(session.sessionID)
    const spare = { session, bin: this.deps.bin(), ready: this.initialize(session) }
    this.spare = spare
    spare.ready.catch((err) => {
      console.error("[ctrl] fx acp spare failed to initialize", err)
      if (this.spare === spare) this.spare = undefined
      session.proc.kill()
    })
  }

  /** No spare process anymore (chat mode turned off). */
  cool() {
    this.keepWarm = false
    this.spare?.session.proc.kill()
    this.spare = undefined
  }

  /** The spare process, ready, when there's one (and fx hasn't moved since it started). */
  private async takeSpare(): Promise<Open | undefined> {
    const spare = this.spare
    if (!spare) return undefined
    this.spare = undefined
    if (spare.bin !== this.deps.bin() || spare.session.gone) {
      spare.session.proc.kill()
      return undefined
    }
    try {
      await spare.ready
    } catch {
      return undefined
    }
    return spare.session.gone ? undefined : spare.session
  }

  /** A new chat session in `cwd`: its process (the spare one when ready), `session/new`, and its ctrl id. */
  async create(opts: NewChatOptions): Promise<string> {
    try {
      return await this.createIn(await this.takeSpare(), opts)
    } finally {
      if (this.keepWarm) this.warm()
    }
  }

  private async createIn(spare: Open | undefined, opts: NewChatOptions): Promise<string> {
    if (spare) {
      try {
        return await this.newSession(spare, opts, true)
      } catch (err) {
        console.error("[ctrl] fx acp spare couldn't take the session, starting a new process", err)
      }
    }
    const args: string[] = []
    if (opts.model) {
      args.push("--model", opts.model.id)
      if (opts.model.variant) args.push("--effort", opts.model.variant)
    }
    const temp = `new_${++this.seq}`
    const session = this.start(temp, opts.cwd, args, false)
    await this.initialize(session).catch((err) => {
      this.kill(session)
      throw err
    })
    return this.newSession(session, opts, false)
  }

  /**
   * `session/new` in an initialized process, which then becomes the session's. `setModel`: the process was
   * started without the model flags (the spare one), so the model goes through set_config_option.
   */
  private async newSession(session: Open, opts: NewChatOptions, setModel: boolean): Promise<string> {
    const temp = session.sessionID
    try {
      const text = opts.instructions?.trim()
      const result = await session.client.request<{ sessionId: string; configOptions?: ConfigOption[] }>("session/new", {
        cwd: opts.cwd,
        mcpServers: this.mcpServers(session),
        ...(text ? { systemPrompt: [{ type: "text", text }] } : {}),
      })
      if (!result?.sessionId) throw new Error("fx returned no session id")
      session.config = result.configOptions ?? []
      session.lastUsed = Date.now()
      if (setModel && opts.model) {
        const set = async (configId: string, value: string) => {
          const r = await session.client.request<{ configOptions?: ConfigOption[] }>("session/set_config_option", {
            sessionId: result.sessionId,
            configId,
            value,
          })
          if (r?.configOptions) session.config = r.configOptions
        }
        await set("model", opts.model.id)
        if (opts.model.variant) await set("effort", opts.model.variant)
      }
      const id = fxID(result.sessionId)
      session.sessionID = id
      session.cwd = existsSync(opts.cwd) ? opts.cwd : session.cwd
      if (this.open.get(temp) === session) this.open.delete(temp)
      this.open.set(id, session)
      this.register(session)
      return id
    } catch (err) {
      this.kill(session)
      throw err
    }
  }

  /** ctrl's question server, for `session/new` and `session/load` (fx takes HTTP MCP servers). */
  private mcpServers(session: Open) {
    const url = this.deps.askUrl?.(`fx/${session.token}`)
    return url ? [{ type: "http", name: ASK_SERVER, url, headers: [] }] : []
  }

  /** The session whose process has this token (its question server's URL). */
  sessionFor(token: string): string | undefined {
    for (const o of this.open.values()) if (o.token === token && o.registered) return o.sessionID
    return undefined
  }

  /** Stops the session's process (its turn with it); the session stays on disk. */
  close(sessionID: string) {
    const session = this.open.get(sessionID)
    if (session) this.kill(session)
  }

  dispose() {
    this.cool()
    for (const s of this.open.values()) s.proc.kill()
    this.open.clear()
  }

  private start(sessionID: string, cwd: string, args: string[], register = true): Open {
    const bin = this.deps.bin()
    if (!bin) throw new Error("fx isn't installed")
    const dir = existsSync(cwd) ? cwd : homedir()
    const spawn = this.deps.spawn ?? ((b, a, o) => spawnProcess(b, a, { ...o, stdio: ["pipe", "pipe", "pipe"] }))
    const proc = spawn(bin, ["acp", ...args], { cwd: dir, env: this.deps.env() })
    proc.stderr?.on("data", (d: Buffer) => console.error(`[fx acp ${sessionID}] ${String(d).trimEnd()}`))
    const client = new AcpClient(proc as unknown as AcpTransport)
    const session: Open = {
      sessionID,
      token: randomBytes(12).toString("base64url"),
      proc,
      client,
      transcript: new Transcript(this.deps.now),
      ready: Promise.resolve(),
      turn: null,
      pending: [],
      steers: [],
      status: undefined,
      config: [],
      usage: null,
      cwd: dir,
      registered: false,
      gone: false,
      lastUsed: Date.now(),
    }
    this.open.set(sessionID, session)
    client.onNotification = (method, params) => this.notification(session, method, params)
    client.onRequest = (method, params) => this.request(session, method, params)
    client.onClose = (code) => {
      if (session.gone) return
      session.gone = true
      if (this.spare?.session === session) this.spare = undefined
      if (this.open.get(session.sessionID) === session) this.open.delete(session.sessionID)
      for (const p of session.pending) p.resolve({ outcome: { outcome: "cancelled" } })
      session.pending = []
      this.setStatus(session, undefined)
      if (session.registered) this.deps.onExit(session.sessionID, code)
    }
    if (register) this.register(session)
    return session
  }

  private register(session: Open) {
    session.registered = true
    this.deps.onOpen(session.sessionID)
    this.trim()
  }

  /** Closes the least recently used idle processes past MAX_LIVE: never the one on screen, nor one in a turn or waiting on you. */
  private trim() {
    const current = this.deps.current()
    const live = [...this.open.values()].filter((o) => o.registered)
    const idle = live
      .filter((o) => o.sessionID !== current && !o.turn && !o.pending.length)
      .sort((a, b) => a.lastUsed - b.lastUsed)
    for (let n = live.length - MAX_LIVE; n > 0 && idle.length; n--) this.kill(idle.shift()!)
  }

  private async initialize(session: Open) {
    await session.client.request("initialize", {
      protocolVersion: 1,
      clientInfo: { name: "ctrl", version: this.version },
      clientCapabilities: {
        fs: { readTextFile: false, writeTextFile: false },
        terminal: false,
        // Context notices come as their own updates, not as reply text.
        session: { notices: true },
      },
    })
  }

  /** Stops the process; its close ends the session (client.onClose). */
  private kill(session: Open) {
    if (this.open.get(session.sessionID) === session) this.open.delete(session.sessionID)
    session.proc.kill()
  }

  private setStatus(session: Open, status: LiveStatus | undefined) {
    if (JSON.stringify(status) === JSON.stringify(session.status)) return
    session.status = status
    this.deps.onStatus(session.sessionID, status)
  }

  // ---------- from fx ----------

  private notification(session: Open, method: string, params: unknown) {
    if (method !== "session/update") {
      if (method === "$/cancel_request") this.cancelled(session, (params as { requestId?: unknown })?.requestId)
      return
    }
    const update = (params as { update?: SessionUpdate })?.update
    if (!update) return
    if (update.sessionUpdate === "usage_update") {
      const u = update as unknown as { used?: number; size?: number }
      if (typeof u.used === "number" && typeof u.size === "number") session.usage = { used: u.used, size: u.size }
      return
    }
    if (update.sessionUpdate === "config_option_update") {
      const u = update as unknown as { configOptions?: ConfigOption[] }
      if (u.configOptions) session.config = u.configOptions
      this.onChange?.(session.sessionID, true)
      return
    }
    // A steer the turn took shows as a user message: it leaves the queue.
    if (update.sessionUpdate === "user_message_chunk" && (update._meta as { fx?: { steering?: unknown } })?.fx?.steering) {
      session.steers.shift()
    }
    const changed = session.transcript.apply(update)
    if (changed) this.onChange?.(session.sessionID, false)
  }

  private async request(session: Open, method: string, params: unknown): Promise<unknown> {
    if (method !== "session/request_permission") throw new AcpError(-32601, `Method not found: ${method}`)
    const p = params as {
      toolCall?: { toolCallId?: string; title?: string; name?: string; rawInput?: unknown }
      options?: { optionId: string; kind: string; name?: string }[]
    }
    const title = p.toolCall?.title || p.toolCall?.name || "an action"
    const text = `Waiting for permission: ${title}`
    const detail = text.length > 90 ? `${text.slice(0, 89)}…` : text
    return new Promise((resolve) => {
      const permission: Permission = {
        id: `perm_${++this.seq}`,
        detail,
        options: p.options ?? [],
        resolve: (result) => {
          session.pending = session.pending.filter((x) => x !== permission)
          this.setStatus(session, session.pending.length ? session.status : { state: "working" })
          resolve(result)
        },
      }
      session.pending.push(permission)
      this.setStatus(session, { state: "blocked", msg: detail })
    })
  }

  private cancelled(session: Open, requestId: unknown) {
    // fx withdrew a request (the turn was cancelled): the permission goes away unanswered.
    void requestId
    for (const p of session.pending.splice(0)) p.resolve({ outcome: { outcome: "cancelled" } })
    if (session.turn) this.setStatus(session, { state: "working" })
  }

  // ---------- HarnessChat ----------

  async page(sessionID: string, cursor?: string, detail = false) {
    if (this.deps.readOnly(sessionID)) return logPage(await logItems(sessionID), cursor)
    const session = await this.ensure(sessionID)
    return session.transcript.page(cursor, detail)
  }

  pending(sessionID: string): ChatPending[] {
    return (this.open.get(sessionID)?.pending ?? []).map((p) => ({ id: p.id, kind: "permission", detail: p.detail }))
  }

  async inbox(sessionID: string): Promise<ChatQueued[]> {
    return (this.open.get(sessionID)?.steers ?? []).map((s) => ({ id: s.id, text: s.text, images: 0 }))
  }

  async image(sessionID: string, messageID: string, index: number) {
    const found = this.open.get(sessionID)?.transcript.image(messageID, index)
    return found ? { mime: found.mime, body: Buffer.from(found.data, "base64") } : null
  }

  /**
   * A prompt, or a steer when a turn runs (fx takes it at its next step). Images can't steer: a message with
   * them waits for the turn to end, then goes as a prompt.
   */
  async send(sessionID: string, text: string, attachments: ChatAttachment[]) {
    const session = await this.ensure(sessionID)
    const blocks = contentBlocks(text, attachments)
    if (session.turn && !attachments.length && Buffer.byteLength(text) <= STEER_MAX) {
      const steer = { id: `steer_${++this.seq}`, text }
      session.steers.push(steer)
      this.onChange?.(sessionID, false)
      const turn = session.turn
      void session.client
        .request<{ _meta?: { fx?: { steering?: string } } }>("session/prompt", {
          sessionId: rawID(session.sessionID),
          prompt: blocks,
          _meta: { fx: { steer: true } },
        })
        .catch(async (err) => {
          // The turn ended before taking it: it goes as the next prompt.
          session.steers = session.steers.filter((s) => s !== steer)
          if (err instanceof AcpError && err.code === -32600) {
            await turn.catch(() => {})
            await this.prompt(session, blocks, text, attachments)
          } else console.error("[ctrl] fx steer failed", err)
        })
      return steer.id
    }
    if (session.turn) await session.turn.catch(() => {})
    return this.prompt(session, blocks, text, attachments)
  }

  private async prompt(session: Open, blocks: unknown[], text: string, attachments: ChatAttachment[]) {
    // fx doesn't echo a prompt to its sender: the chat shows it from here.
    const messageId = `local_${++this.seq}`
    session.transcript.apply({ sessionUpdate: "user_message_chunk", messageId, content: { type: "text", text } })
    for (const a of attachments) {
      const image = dataURL(a.uri)
      if (image?.mime.startsWith("image/"))
        session.transcript.apply({ sessionUpdate: "user_message_chunk", messageId, content: { type: "image", data: image.data, mimeType: image.mime } })
    }
    const id = session.transcript.items.at(-1)!.id
    this.setStatus(session, { state: "working" })
    this.onChange?.(session.sessionID, false)
    const turn = session.client.request<{ stopReason?: string }>("session/prompt", { sessionId: rawID(session.sessionID), prompt: blocks })
    session.turn = turn
    turn
      .then(() => session.transcript.endTurn())
      .catch((err) => session.transcript.endTurn(err instanceof Error ? err.message : String(err)))
      .finally(() => {
        if (session.turn === turn) session.turn = null
        for (const p of session.pending.splice(0)) p.resolve({ outcome: { outcome: "cancelled" } })
        session.steers = []
        if (this.open.get(session.sessionID) === session) {
          const last = session.transcript.items.at(-1)
          const failed = last?.kind === "assistant" && !!last.error
          this.setStatus(session, { state: failed ? "error" : "done" })
        }
        this.onChange?.(session.sessionID, false)
      })
    return id
  }

  async stop(sessionID: string) {
    const session = this.open.get(sessionID)
    if (!session?.turn) return
    session.client.notify("session/cancel", { sessionId: rawID(sessionID) })
  }

  async reply(sessionID: string, requestID: string, decision: "once" | "always" | "reject") {
    const session = this.open.get(sessionID)
    const permission = session?.pending.find((p) => p.id === requestID)
    if (!permission) return
    const kind = decision === "once" ? "allow_once" : decision === "always" ? "allow_always" : "reject_once"
    const option = permission.options.find((o) => o.kind === kind) ?? permission.options.find((o) => o.kind.startsWith(decision === "reject" ? "reject" : "allow"))
    permission.resolve(option ? { outcome: { outcome: "selected", optionId: option.optionId } } : { outcome: { outcome: "cancelled" } })
  }

  model = {
    get: async (sessionID: string): Promise<ModelRef | null> => {
      if (this.deps.readOnly(sessionID)) return null
      const session = await this.ensure(sessionID).catch(() => undefined)
      if (!session) return null
      const model = session.config.find((c) => c.id === "model")?.currentValue
      if (typeof model !== "string" || !model) return null
      const effort = session.config.find((c) => c.id === "effort")?.currentValue
      return { providerID: "fx", id: model, ...(typeof effort === "string" && effort ? { variant: effort } : {}) }
    },
    set: async (sessionID: string, model: ModelRef) => {
      const session = await this.ensure(sessionID)
      const set = (configId: string, value: string) =>
        session.client
          .request<{ configOptions?: ConfigOption[] }>("session/set_config_option", { sessionId: rawID(sessionID), configId, value })
          .then((r) => {
            if (r?.configOptions) session.config = r.configOptions
          })
      await set("model", String(model.id))
      // fx keeps the session's effort across a model switch: no variant means its default, "auto".
      if (model.variant) await set("effort", String(model.variant))
      else if (session.config.some((c) => c.id === "effort")) await set("effort", "auto")
      this.onChange?.(sessionID, true)
    },
  }

  /** Per session, what its log said so far about model calls, and where ctrl stopped reading it. */
  private spends = new Map<string, { file: string; offset: number; spend: FxSpend }>()

  /**
   * Spend: each model call at AI Gateway's price for its model, from the session's log (fx reports tokens,
   * not dollars). Context: fx's latest usage update, else the newest call in the log.
   */
  async stats(sessionID: string): Promise<ChatStats> {
    const s = await this.readSpend(sessionID)
    const model = (provider: string, id: string) => this.deps.model?.(provider, id)
    const steps = s.calls.map((c) => ({ model: model(c.provider, c.model), usage: c.usage }))
    if (s.pending && s.last) steps.push({ model: model(s.last.provider, s.last.model), usage: s.pending })
    const usage = this.open.get(sessionID)?.usage
    const context: ChatStats["context"] = usage
      ? { used: usage.used, limit: usage.size || null }
      : s.last
        ? { used: s.last.used, limit: model(s.last.provider, s.last.model)?.context ?? null }
        : null
    return { cost: spent(steps), context }
  }

  /** Reads the log lines added since the last call, a chunk at a time (v1 logs have no token counts). */
  private async readSpend(sessionID: string): Promise<FxSpend> {
    const { layout, file } = sessionLog(rawID(sessionID))
    if (layout !== "v2") return emptySpend()
    const size = await stat(file).then((s) => s.size, () => 0)
    let known = this.spends.get(sessionID)
    if (!known || known.file !== file || size < known.offset) known = { file, offset: 0, spend: emptySpend() }
    this.spends.set(sessionID, known)
    if (size === known.offset) return known.spend
    const fh = await openFile(file, "r")
    try {
      for (let chunk = SPEND_CHUNK; known.offset < size; ) {
        const buf = Buffer.alloc(Math.min(chunk, size - known.offset))
        const { bytesRead } = await fh.read(buf, 0, buf.length, known.offset)
        // Only whole lines: fx may be writing the last one, and a line can be longer than a chunk.
        const end = buf.subarray(0, bytesRead).lastIndexOf(0x0a) + 1
        if (!end) {
          if (bytesRead < chunk) break
          chunk *= 2
          continue
        }
        readSpend(known.spend, buf.subarray(0, end).toString("utf8"))
        known.offset += end
      }
    } finally {
      await fh.close()
    }
    return known.spend
  }
}

/** A read-only session's prompts and replies, from the end of its log (tool calls aren't kept). */
async function logItems(sessionID: string): Promise<ChatItem[]> {
  const { layout, file } = sessionLog(rawID(sessionID))
  const size = await stat(file).then((s) => s.size, () => 0)
  if (!size) return []
  const len = Math.min(size, LOG_TAIL)
  const fh = await openFile(file, "r")
  let text: string
  try {
    const buf = Buffer.alloc(len)
    await fh.read(buf, 0, len, size - len)
    text = buf.toString("utf8")
  } finally {
    await fh.close()
  }
  // Read from the middle: the first line may be cut.
  if (len < size) text = text.slice(text.indexOf("\n") + 1)
  return logToItems(parseLogLines(layout, text))
}

/** Log messages as chat items. */
export function logToItems(docs: ReturnType<typeof parseLogLines>): ChatItem[] {
  return docs.map((d): ChatItem =>
    d.role === "user"
      ? { id: `log_${d.seq}`, kind: "user", time: d.created, text: d.body }
      : { id: `log_${d.seq}`, kind: "assistant", time: d.created, live: false, parts: [{ type: "text", text: d.body }] },
  )
}

/** The newest page (no cursor), or the one before `cursor` (an index into `items`), oldest first. */
export function logPage(items: ChatItem[], cursor?: string): ChatPage {
  const end = cursor === undefined ? items.length : Math.max(0, Math.min(items.length, Number(cursor) || 0))
  const start = Math.max(0, end - LOG_PAGE)
  return { items: items.slice(start, end), cursor: start > 0 ? String(start) : null }
}

function dataURL(uri: string): { mime: string; data: string } | null {
  const m = /^data:([^;,]+);base64,(.*)$/s.exec(uri)
  return m ? { mime: m[1], data: m[2] } : null
}

/** ACP content blocks for a message: its text, then each image inline (PDFs as embedded resources). */
function contentBlocks(text: string, attachments: ChatAttachment[]) {
  const blocks: unknown[] = []
  if (text) blocks.push({ type: "text", text })
  attachments.forEach((a, i) => {
    const parsed = dataURL(a.uri)
    if (!parsed) return
    if (parsed.mime.startsWith("image/")) blocks.push({ type: "image", data: parsed.data, mimeType: parsed.mime })
    else blocks.push({ type: "resource", resource: { uri: `file:///document-${i + 1}.pdf`, mimeType: parsed.mime, blob: parsed.data } })
  })
  return blocks
}
