import { randomBytes } from "node:crypto"
import { createServer, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { request } from "node:https"
import type { AddressInfo } from "node:net"

export const GATEWAY_URL = "https://ai-gateway.vercel.sh"

/** Headers that belong to one connection, or carry a credential ctrl replaces. */
const DROPPED = new Set(["host", "connection", "keep-alive", "proxy-connection", "proxy-authorization", "transfer-encoding", "upgrade", "authorization", "x-api-key"])

/** The upstream path for a request to the relay, or null when it doesn't carry the relay's secret. */
export function relayPath(url: string, secret: string): string | null {
  const prefix = `/${secret}`
  if (url !== prefix && !url.startsWith(`${prefix}/`) && !url.startsWith(`${prefix}?`)) return null
  const rest = url.slice(prefix.length)
  return rest.startsWith("/") ? rest : `/${rest}`
}

/** The request's headers for AI Gateway: its own credential swapped for the key. */
export function relayHeaders(headers: IncomingHttpHeaders, key: string): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(headers)) if (value !== undefined && !DROPPED.has(name)) out[name] = value
  out.authorization = `Bearer ${key}`
  return out
}

/**
 * A local AI Gateway endpoint for harnesses ctrl runs in "host-managed" auth mode (fx): they send requests here
 * without a credential, and the relay passes them on to AI Gateway with the active key. Switching keys in ctrl
 * applies to the next request, no restart. Only listens on 127.0.0.1, and only answers paths starting with a
 * secret made at each launch, so other programs on the Mac can't spend the key through it.
 */
export class GatewayRelay {
  private server?: Server
  private secret = randomBytes(18).toString("base64url")
  private port = 0

  constructor(
    /** The key requests go out with; null answers 401 with `offMessage` */
    private key: () => string | null,
    private offMessage: string,
    private upstream = GATEWAY_URL,
  ) {}

  /** Where harnesses send their requests; null until it listens. */
  baseUrl(): string | null {
    return this.port ? `http://127.0.0.1:${this.port}/${this.secret}` : null
  }

  start(): Promise<void> {
    if (this.server) return Promise.resolve()
    const server = createServer((req, res) => this.handle(req, res))
    this.server = server
    return new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", () => {
        this.port = (server.address() as AddressInfo).port
        resolve()
      })
    })
  }

  stop() {
    this.server?.close()
    this.server = undefined
    this.port = 0
  }

  private handle(req: IncomingMessage, res: ServerResponse) {
    const path = relayPath(req.url ?? "/", this.secret)
    if (path === null) return error(res, 404, "Not found", "not_found")
    const key = this.key()
    if (!key) return error(res, 401, this.offMessage, "authentication_error")
    const out = request(new URL(path, this.upstream), { method: req.method, headers: relayHeaders(req.headers, key) }, (up) => {
      const headers: Record<string, string | string[]> = {}
      for (const [name, value] of Object.entries(up.headers)) if (value !== undefined && !DROPPED.has(name)) headers[name] = value
      res.writeHead(up.statusCode ?? 502, headers)
      up.pipe(res)
    })
    out.on("error", (err) => {
      if (!res.headersSent) error(res, 502, `ctrl couldn't reach AI Gateway: ${err.message}`, "api_error")
      else res.destroy(err)
    })
    // The harness stopped the request (Escape): stop it upstream too.
    res.on("close", () => {
      if (!res.writableFinished) out.destroy()
    })
    req.pipe(out)
  }
}

function error(res: ServerResponse, status: number, message: string, type: string) {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify({ error: { message, type } }))
}
