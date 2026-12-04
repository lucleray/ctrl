import { createReadStream } from "node:fs"
import { open, stat } from "node:fs/promises"
import { extname, isAbsolute, join, resolve } from "node:path"
import type { Readable } from "node:stream"
import MarkdownIt from "markdown-it"
import { findMedia, isURL, mediaKind, mediaPlugin, type MediaInfo } from "../shared/media"
import type { ChatItem } from "./remote-chat"

/**
 * Local images and videos that agent replies show (`![alt](path)`, src/shared/media.ts), served to the
 * desktop's chat view (the ctrl-media: protocol) and the phone (/media on remote control).
 *
 * Not an arbitrary file read: a file is served only once a chat page with a reply that shows it went out
 * (annotate), for that session, and only when it's an image or video by its extension.
 */

const MIME: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".ogv": "video/ogg",
}

/** Sessions whose files stay servable (the newest ones looked at), and file headers kept. */
const SESSIONS_MAX = 100
const PROBES_MAX = 500
/** Enough of a file for its size: PNG, GIF and WebP say it in the first bytes, JPEG after its EXIF. */
const HEADER_BYTES = 256 * 1024

/** A path as a reply writes it → absolute: `~/…` from home, relative ones from the session's folder. */
export function resolvePath(ref: string, directory: string | undefined, home: string): string | null {
  if (!ref || isURL(ref) || ref.includes("\0")) return null
  if (ref === "~") return home
  if (ref.startsWith("~/")) return join(home, ref.slice(2))
  if (isAbsolute(ref)) return resolve(ref)
  return directory ? resolve(directory, ref) : null
}

/** Width and height from an image's first bytes (PNG, GIF, WebP, JPEG, SVG with width/height); null if unknown. */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString("ascii", 12, 16) === "IHDR")
    return ok(buf.readUInt32BE(16), buf.readUInt32BE(20))
  if (buf.length >= 10 && buf.toString("ascii", 0, 3) === "GIF") return ok(buf.readUInt16LE(6), buf.readUInt16LE(8))
  if (buf.length >= 30 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") {
    const chunk = buf.toString("ascii", 12, 16)
    if (chunk === "VP8X") return ok(1 + buf.readUIntLE(24, 3), 1 + buf.readUIntLE(27, 3))
    if (chunk === "VP8 ") return ok(buf.readUInt16LE(26) & 0x3fff, buf.readUInt16LE(28) & 0x3fff)
    if (chunk === "VP8L") {
      const bits = buf.readUInt32LE(21)
      return ok(1 + (bits & 0x3fff), 1 + ((bits >> 14) & 0x3fff))
    }
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) return null
      const marker = buf[i + 1]
      // Start of frame (SOF0-15, minus DHT, JPG, DAC): height then width.
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
        return ok(buf.readUInt16BE(i + 7), buf.readUInt16BE(i + 5))
      i += 2 + buf.readUInt16BE(i + 2)
    }
    return null
  }
  const head = buf.toString("utf8", 0, Math.min(buf.length, 2048))
  const svg = head.match(/<svg\b[^>]*>/)
  if (svg) {
    const num = (name: string) => Number(svg[0].match(new RegExp(`\\s${name}="([\\d.]+)(px)?"`))?.[1])
    const box = svg[0].match(/viewBox="[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)"/)
    return ok(num("width") || Number(box?.[1]), num("height") || Number(box?.[2]))
  }
  return null
}

const ok = (width: number, height: number) => (width > 0 && height > 0 && Number.isFinite(width + height) ? { width: Math.round(width), height: Math.round(height) } : null)

/** A Range header against a file's size: the bytes to send (206), all of it (200), or unsatisfiable (416). */
export function rangeOf(header: string | null | undefined, size: number): { start: number; end: number; partial: boolean } | null {
  const m = header?.match(/^bytes=(\d*)-(\d*)$/)
  if (!m || (!m[1] && !m[2])) return { start: 0, end: size - 1, partial: false }
  let start: number
  let end: number
  if (!m[1]) {
    start = Math.max(0, size - Number(m[2]))
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
  }
  if (start > end || start >= size) return null
  return { start, end, partial: true }
}

/** A file as an HTTP response (with Range, for videos to seek), or null when it's gone. */
export async function fileResponse(path: string, range: string | null | undefined) {
  const st = await stat(path).catch(() => null)
  if (!st?.isFile()) return null
  const type = MIME[extname(path).toLowerCase()] ?? "application/octet-stream"
  const headers: Record<string, string> = {
    "Content-Type": type,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, no-cache",
    "X-Content-Type-Options": "nosniff",
    // An SVG opened on its own (the phone opens media in a tab) runs no scripts on ctrl's origin.
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
  }
  const r = rangeOf(range, st.size)
  if (!r) return { status: 416, headers: { ...headers, "Content-Range": `bytes */${st.size}` }, body: null as Readable | null }
  if (r.partial) headers["Content-Range"] = `bytes ${r.start}-${r.end}/${st.size}`
  headers["Content-Length"] = String(st.size ? r.end - r.start + 1 : 0)
  const body = st.size ? createReadStream(path, { start: r.start, end: r.end }) : null
  return { status: r.partial ? 206 : 200, headers, body }
}

type Deps = {
  /** A session's folder, for relative paths */
  directory(sessionID: string): string | undefined
  home: string
}

export class MediaFiles {
  /** Parses like the clients do (same plugin), so it finds the files they will ask for */
  private md = new MarkdownIt({ html: false }).use(mediaPlugin)
  /** Refs per text part, so a streaming turn parses only the part that changed */
  private refsCache = new Map<string, string[]>()
  /** Session → files its replies showed (most recently looked at last) */
  private allowed = new Map<string, Set<string>>()
  private probes = new Map<string, { key: string; info: MediaInfo }>()

  constructor(private deps: Deps) {}

  private refs(text: string) {
    let refs = this.refsCache.get(text)
    if (!refs) {
      refs = findMedia(this.md, text)
      if (this.refsCache.size >= PROBES_MAX) this.refsCache.delete(this.refsCache.keys().next().value!)
      this.refsCache.set(text, refs)
    }
    return refs
  }

  /**
   * Replies that show local files get what the client needs before it asks (`media`: size, or why it can't),
   * and those files become servable for this session. Returns new items; the others stay as they are.
   */
  async annotate(sessionID: string, items: ChatItem[]): Promise<ChatItem[]> {
    const directory = this.deps.directory(sessionID)
    let files = this.allowed.get(sessionID)
    if (files) {
      this.allowed.delete(sessionID)
      this.allowed.set(sessionID, files)
    }
    return Promise.all(
      items.map(async (item) => {
        if (item.kind !== "assistant") return item
        const refs = item.parts.flatMap((p) => (p.type === "text" || (p.type === "reasoning" && p.text) ? this.refs(p.text!) : []))
        const local = refs.filter((r) => !isURL(r))
        if (!local.length) return item
        const media: Record<string, MediaInfo> = {}
        for (const ref of new Set(local)) {
          const path = resolvePath(ref, directory, this.deps.home)
          if (!path || !mediaKind(path)) {
            media[ref] = { error: path ? "unsupported" : "missing" }
            continue
          }
          if (!files) {
            files = new Set()
            this.allowed.set(sessionID, files)
            if (this.allowed.size > SESSIONS_MAX) this.allowed.delete(this.allowed.keys().next().value!)
          }
          files.add(path)
          media[ref] = await this.probe(path)
        }
        return { ...item, media }
      }),
    )
  }

  /** A file a reply showed in this session (absolute path), or null: not one, or not an image or video. */
  resolve(sessionID: string, ref: string): string | null {
    const path = resolvePath(ref, this.deps.directory(sessionID), this.deps.home)
    return path && mediaKind(path) && this.allowed.get(sessionID)?.has(path) ? path : null
  }

  private async probe(path: string): Promise<MediaInfo> {
    const st = await stat(path).catch(() => null)
    if (!st?.isFile()) return { error: "missing" }
    const key = `${st.size}:${st.mtimeMs}`
    const cached = this.probes.get(path)
    if (cached?.key === key) return cached.info
    let info: MediaInfo = {}
    if (mediaKind(path) === "image") {
      const fh = await open(path, "r").catch(() => null)
      if (fh) {
        try {
          const buf = Buffer.alloc(Math.min(HEADER_BYTES, st.size))
          const { bytesRead } = await fh.read(buf, 0, buf.length, 0)
          info = imageSize(buf.subarray(0, bytesRead)) ?? {}
        } finally {
          await fh.close()
        }
      }
    }
    if (this.probes.size >= PROBES_MAX) this.probes.delete(this.probes.keys().next().value!)
    this.probes.set(path, { key, info })
    return info
  }
}
