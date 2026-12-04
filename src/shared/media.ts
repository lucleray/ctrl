import type { MarkdownIt } from "markdown-it"

/**
 * Images and videos in agent replies: `![alt](path-or-url)`. The transcript keeps the markdown; the desktop's
 * chat view and the phone render the media at draw time, local files through ctrl (src/main/media.ts).
 *
 * - markdown → `<span class="media" data-ref data-kind data-alt>` (mediaPlugin), the same HTML for every
 *   render, so the markdown caches keep working
 * - DOM → <img>/<video> or a placeholder (hydrateMedia), with sizes main read from the file, so nothing jumps
 */

export type MediaKind = "image" | "video"

/** What main knows about a local file a reply shows, before the client asks for it. */
export type MediaInfo =
  /** It exists; width and height when main could read them from its header */
  | { width?: number; height?: number }
  /** missing: no such file (anymore); unsupported: not an image or video ctrl serves */
  | { error: "missing" | "unsupported" }

const VIDEO = /\.(mp4|m4v|webm|mov|ogv)$/i
const IMAGE = /\.(png|jpe?g|gif|webp|avif|svg|bmp|ico)$/i

export const isURL = (ref: string) => /^https?:\/\//i.test(ref)

/** A path or URL's kind by its extension (a URL's query and hash don't count); null: neither. */
export function mediaKind(ref: string): MediaKind | null {
  const path = isURL(ref) ? ref.replace(/[?#].*$/, "") : ref
  if (VIDEO.test(path)) return "video"
  if (IMAGE.test(path)) return "image"
  return null
}

/**
 * What a reply's image token points at: a URL as markdown-it normalized it (fetchable), a path decoded back
 * to how it's written (`%20` → space), which is what main resolves.
 */
function refOf(md: MarkdownIt, src: string) {
  return isURL(src) ? src : md.normalizeLinkText(src)
}

/** Every image or video a text shows, as refs (see refOf), in order. Code blocks don't count. */
export function findMedia(md: MarkdownIt, text: string): string[] {
  if (!text.includes("![")) return []
  const refs: string[] = []
  const walk = (tokens: ReturnType<MarkdownIt["parse"]>) => {
    for (const t of tokens) {
      if (t.type === "image") {
        const src = t.attrGet("src")
        if (typeof src === "string" && src) refs.push(refOf(md, src))
      }
      if (t.children) walk(t.children)
    }
  }
  walk(md.parse(text, {}))
  return refs
}

const escapeAttr = (s: string) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;")

/**
 * `![alt](/path/with spaces/shot.png)`: not an image in CommonMark (it wants `<…>` around a path with spaces),
 * but agents write macOS paths like that ("Application Support", "Screenshot … at 15.07.png"). Taken as one
 * when it ends in an image or video extension.
 */
const LOOSE = /^!\[([^\]\n]*)\]\(\s*([^()<>"\n]*\s[^()<>"\n]*?\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|m4v|webm|mov|ogv))\s*\)/i

/** Draws `![alt](src)` as a media placeholder for hydrateMedia, instead of an <img> pointing at a raw path. */
export function mediaPlugin(md: MarkdownIt) {
  md.inline.ruler.before("image", "media_spaces", (state, silent) => {
    if (state.src.charCodeAt(state.pos) !== 0x21 /* ! */) return false
    const m = state.src.slice(state.pos).match(LOOSE)
    if (!m) return false
    const src = state.md.normalizeLink(m[2].trim())
    if (!state.md.validateLink(src)) return false
    if (!silent) {
      const children: typeof state.tokens = []
      state.md.inline.parse(m[1], state.md, state.env, children)
      const token = state.push("image", "img", 0)
      token.attrs = [
        ["src", src],
        ["alt", ""],
      ]
      token.children = children
      token.content = m[1]
    }
    state.pos += m[0].length
    return true
  })
  md.renderer.rules.image = (tokens, idx, _options, env, self) => {
    const t = tokens[idx]
    const ref = refOf(md, String(t.attrGet("src") ?? ""))
    const alt = self.renderInlineAsText(t.children ?? [], md.options, env)
    const kind = mediaKind(ref) ?? "image"
    return `<span class="media" data-kind="${kind}" data-ref="${escapeAttr(ref)}" data-alt="${escapeAttr(alt)}"></span>`
  }
}

export type MediaHost = {
  /** Where the client fetches it: a URL as is, a local file through ctrl */
  url(ref: string): string
  /** What main read about a local file (ChatItem's media), if anything */
  info(ref: string): MediaInfo | undefined
  /** Clicked or tapped */
  open(ref: string, url: string): void
}

/**
 * Natural sizes seen so far, by URL: a reply that streams re-renders its HTML on every update, and the media
 * it shows keeps its box instead of collapsing and growing back. Bounded, oldest out.
 */
const seen = new Map<string, { width: number; height: number }>()
const SEEN_MAX = 300
function remember(url: string, width: number, height: number) {
  if (!width || !height) return
  if (seen.size >= SEEN_MAX) seen.delete(seen.keys().next().value!)
  seen.set(url, { width, height })
}

/**
 * The box a medium takes before it loads, from its natural size: as wide as the column at most, never past
 * its natural width, never taller than the cap (CSS: `.media.sized`), with its aspect ratio.
 */
function size(el: HTMLElement, width: number, height: number) {
  el.classList.add("sized")
  el.style.setProperty("--w", `${width}px`)
  el.style.setProperty("--r", String(width / height))
}

const SVG_NS = "http://www.w3.org/2000/svg"
/** A picture frame, struck through */
function brokenIcon() {
  const svg = document.createElementNS(SVG_NS, "svg")
  svg.setAttribute("viewBox", "0 0 16 16")
  svg.setAttribute("class", "media-missing-icon")
  svg.setAttribute("aria-hidden", "true")
  for (const d of ["M3.5 2.5h9a1 1 0 0 1 1 1v9", "M12.5 13.5h-9a1 1 0 0 1-1-1v-9", "M2.5 10.5l3-3 2 2", "M10.5 5.5h.01", "M1.5 1.5l13 13"]) {
    const path = document.createElementNS(SVG_NS, "path")
    path.setAttribute("d", d)
    svg.append(path)
  }
  return svg
}

/** In place of media that can't be shown: an icon, what happened and the path (or link). */
function placeholder(el: HTMLElement, kind: MediaKind, ref: string, error: "missing" | "unsupported" | "failed") {
  const noun = kind === "video" ? "Video" : "Image"
  const title =
    error === "unsupported" ? "Can't show this file" : error === "failed" && isURL(ref) ? `${noun} couldn't be loaded` : `${noun} no longer exists`
  const box = document.createElement("span")
  box.className = "media-missing"
  const text = document.createElement("span")
  text.className = "media-missing-text"
  const head = document.createElement("span")
  head.className = "media-missing-title"
  head.textContent = title
  const where = document.createElement(isURL(ref) ? "a" : "span")
  where.className = "media-missing-path"
  where.textContent = ref
  where.title = ref
  if (where instanceof HTMLAnchorElement) {
    where.href = ref
    where.target = "_blank"
    where.rel = "noreferrer"
  }
  text.append(head, where)
  box.append(brokenIcon(), text)
  el.classList.remove("sized")
  el.classList.add("failed")
  el.replaceChildren(box)
}

/** Turns the media placeholders under `root` (mediaPlugin's) into images, videos, or "no longer exists". */
export function hydrateMedia(root: HTMLElement, host: MediaHost) {
  for (const el of root.querySelectorAll<HTMLElement>(".media:not([data-ready])")) {
    el.dataset.ready = ""
    const ref = el.dataset.ref ?? ""
    if (!ref) continue
    const kind: MediaKind = el.dataset.kind === "video" ? "video" : "image"
    const info = isURL(ref) ? undefined : host.info(ref)
    if (info && "error" in info) {
      placeholder(el, kind, ref, info.error)
      continue
    }
    const url = host.url(ref)
    const known = info?.width && info.height ? { width: info.width, height: info.height } : seen.get(url)
    if (known) size(el, known.width, known.height)
    const fail = () => placeholder(el, kind, ref, "failed")
    if (kind === "video") {
      const video = document.createElement("video")
      video.controls = true
      video.setAttribute("playsinline", "")
      video.preload = "metadata"
      video.src = url
      video.addEventListener("loadedmetadata", () => {
        el.classList.add("loaded")
        remember(url, video.videoWidth, video.videoHeight)
        if (video.videoWidth && video.videoHeight) size(el, video.videoWidth, video.videoHeight)
      })
      video.addEventListener("error", fail)
      el.append(video)
    } else {
      const img = document.createElement("img")
      img.alt = el.dataset.alt ?? ""
      img.decoding = "async"
      img.src = url
      img.title = el.dataset.alt || ref
      img.addEventListener("load", () => {
        el.classList.add("loaded")
        remember(url, img.naturalWidth, img.naturalHeight)
        // Corrects a size main guessed wrong (a rotated JPEG) or didn't know (a URL).
        if (img.naturalWidth && img.naturalHeight) size(el, img.naturalWidth, img.naturalHeight)
      })
      img.addEventListener("error", fail)
      // Inside a link, the link wins.
      if (!el.closest("a")) {
        el.classList.add("openable")
        img.addEventListener("click", (e) => {
          e.preventDefault()
          host.open(ref, url)
        })
      }
      el.append(img)
    }
  }
}
