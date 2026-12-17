import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { homedir } from "node:os"
import { dirname } from "node:path"
import type { AddressInfo } from "node:net"
import { opencodeConfigFile } from "./gateway/opencode-config"
import { ASK_SERVER, ASK_TOOL, askForm, askReply, type Questions } from "./questions"

/** Where it listens: kept across launches, so harness configs that point at it stay right. */
export type AskAddress = { port: number; secret: string }

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]
const BODY_MAX = 1024 * 1024

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, any> }

/**
 * ctrl's question tool (`ask_user`, src/main/questions.ts) as a small MCP server (Streamable HTTP, JSON replies),
 * which every harness connects to: opencode through its config (`withAskServer`), fx per session over ACP
 * (`session/new` and `session/load`'s `mcpServers`). A call shows the form in the session and answers once you
 * do: the HTTP request stays open until then, as a server-sent stream with progress every 30s when the harness
 * takes one (fx stops waiting for a silent server after 5 minutes; opencode allows 12 hours per tool call).
 *
 * Only listens on 127.0.0.1, and only answers paths under a secret. The path after it says who asks: `opencode`
 * (the session comes in the call's `_meta`) or `fx/<token>` (one token per fx process, src/main/fx-chat.ts).
 */
export class AskServer {
  private server?: Server
  private address?: AskAddress
  /** Calls waiting for an answer, by route and request id, so `notifications/cancelled` finds them. */
  private calls = new Map<string, AbortController>()

  constructor(
    private deps: {
      questions: Pick<Questions, "ask">
      /** The session a call is for: `route` is the path after the secret, `meta` the call's `_meta`. */
      session(route: string, meta: Record<string, unknown>): Promise<string | null>
    },
    /** How often a waiting call sends progress */
    private heartbeatMs = 30_000,
  ) {}

  /** Listens on `saved` when it's free, else anywhere; resolves with where. */
  start(saved?: AskAddress): Promise<AskAddress> {
    if (this.address) return Promise.resolve(this.address)
    const secret = saved?.secret || randomBytes(18).toString("base64url")
    const listen = (port: number) =>
      new Promise<number>((resolve, reject) => {
        const server = createServer((req, res) => void this.handle(req, res))
        server.once("error", reject)
        server.listen(port, "127.0.0.1", () => {
          this.server = server
          resolve((server.address() as AddressInfo).port)
        })
      })
    return listen(saved?.port ?? 0)
      .catch(() => listen(0))
      .then((port) => (this.address = { port, secret }))
  }

  stop() {
    for (const c of this.calls.values()) c.abort()
    this.calls.clear()
    this.server?.close()
    this.server = undefined
    this.address = undefined
  }

  /** The MCP endpoint for `route` (`opencode`, `fx/<token>`); null until it listens. */
  url(route: string): string | null {
    return this.address ? `http://127.0.0.1:${this.address.port}/${this.address.secret}/${route}` : null
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const prefix = `/${this.address?.secret}/`
    const path = (req.url ?? "/").split("?")[0]
    if (!this.address || !path.startsWith(prefix)) return void res.writeHead(404).end()
    // No server-sent stream: every reply comes back on its request.
    if (req.method !== "POST") return void res.writeHead(405, { allow: "POST" }).end()
    const route = path.slice(prefix.length)
    let msg: Rpc
    try {
      msg = JSON.parse(await body(req))
    } catch {
      return json(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } })
    }
    if (msg.id === undefined || msg.id === null) {
      if (msg.method === "notifications/cancelled") this.calls.get(`${route}:${msg.params?.requestId}`)?.abort()
      return void res.writeHead(202).end()
    }
    const reply = (result: unknown) => json(res, 200, { jsonrpc: "2.0", id: msg.id, result })
    const fail = (code: number, message: string) => json(res, 200, { jsonrpc: "2.0", id: msg.id, error: { code, message } })
    switch (msg.method) {
      case "initialize": {
        const asked = msg.params?.protocolVersion
        return reply({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[1],
          capabilities: { tools: {} },
          serverInfo: { name: ASK_SERVER, version: "1" },
        })
      }
      case "ping":
        return reply({})
      case "tools/list":
        return reply({ tools: [ASK_TOOL] })
      case "tools/call": {
        // A server-sent stream when the harness takes one: progress every so often keeps it waiting (fx gives
        // up on a silent server after 5 minutes).
        const token = msg.params?._meta?.progressToken
        if (!String(req.headers.accept ?? "").includes("text/event-stream") || token === undefined)
          return reply(await this.call(route, msg, res))
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" })
        const event = (value: unknown) => res.write(`event: message\ndata: ${JSON.stringify(value)}\n\n`)
        let progress = 0
        const timer = setInterval(
          () => event({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ++progress, message: "Waiting for the user" } }),
          this.heartbeatMs,
        )
        try {
          const result = await this.call(route, msg, res)
          if (!res.destroyed) res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n\n`)
        } finally {
          clearInterval(timer)
        }
        return
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`)
    }
  }

  private async call(route: string, msg: Rpc, res: ServerResponse) {
    const error = (text: string) => ({ content: [{ type: "text", text }], isError: true })
    const params = msg.params ?? {}
    if (params.name !== ASK_TOOL.name) return error(`Unknown tool: ${params.name}`)
    const form = askForm(params.arguments)
    if (!form) return error("ask_user needs at least one question, each with its text in `question`.")
    const sessionID = await this.deps.session(route, (params._meta ?? {}) as Record<string, unknown>).catch(() => null)
    if (!sessionID) return error("ctrl doesn't know which session asks: ask in your reply instead.")
    const key = `${route}:${msg.id}`
    const abort = new AbortController()
    this.calls.set(key, abort)
    // The harness gave up (the turn was stopped): the form goes away.
    res.on("close", () => {
      if (!res.writableFinished) abort.abort()
    })
    try {
      const answer = await this.deps.questions.ask(sessionID, params.arguments, abort.signal)
      const { text, isError } = askReply(form.fields, answer)
      return { content: [{ type: "text", text }], isError }
    } finally {
      this.calls.delete(key)
    }
  }
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on("data", (c: Buffer) => {
      size += c.length
      if (size > BODY_MAX) return reject(new Error("Too large")), req.destroy()
      chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function json(res: ServerResponse, status: number, value: unknown) {
  if (res.destroyed) return
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value))
}

// ---------- opencode's config ----------

/** Turns opencode's own question tool off, so its agents ask through ctrl's. */
const DENY_QUESTION = { action: "question", resource: "*", effect: "deny" }
const isDeny = (r: unknown) => {
  const x = r as Record<string, unknown> | null
  return x?.action === DENY_QUESTION.action && x.resource === DENY_QUESTION.resource && x.effect === DENY_QUESTION.effect
}

/**
 * opencode's config with ctrl's question server at `url` (its tools on the native list, not Code Mode) and
 * opencode's `question` tool denied; `url` null takes both out. Everything else as it was; null when nothing
 * changes.
 */
export function withAskServer(config: Record<string, unknown>, url: string | null): Record<string, unknown> | null {
  const mcp = { ...((config.mcp ?? {}) as Record<string, unknown>) }
  const servers = { ...((mcp.servers ?? {}) as Record<string, unknown>) }
  const rules = (Array.isArray(config.permissions) ? config.permissions : []).filter((r) => !isDeny(r))
  if (url) {
    servers[ASK_SERVER] = { type: "remote", url, oauth: false, codemode: false, protocol: "legacy" }
    rules.push(DENY_QUESTION)
  } else delete servers[ASK_SERVER]
  const out: Record<string, unknown> = { ...config }
  if (Object.keys(servers).length) mcp.servers = servers
  else delete mcp.servers
  if (Object.keys(mcp).length) out.mcp = mcp
  else delete out.mcp
  if (rules.length) out.permissions = rules
  else delete out.permissions
  return JSON.stringify(out) === JSON.stringify(config) ? null : out
}

/** Writes it into opencode's global config; true when the file changed. Refuses a file that isn't plain JSON. */
export function writeAskServer(url: string | null, file = opencodeConfigFile()): boolean {
  let config: Record<string, unknown> = {}
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      throw new Error(`ctrl can't edit ${file.replace(homedir(), "~")}: it isn't plain JSON`)
    }
  } else if (!url) return false
  const next = withAskServer(config, url)
  if (!next) return false
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`)
  return true
}
