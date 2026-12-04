// Images and videos in agent replies: the markdown side (src/shared/media.ts) and the files main serves
// (src/main/media.ts). Run with `npm test`.
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-media-test-")
let shared, main, MarkdownIt

/** A PNG header that says width × height (enough for imageSize) */
const pngHeader = (w, h) => {
  const b = Buffer.alloc(33)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  b.writeUInt32BE(13, 8)
  b.write("IHDR", 12)
  b.writeUInt32BE(w, 16)
  b.writeUInt32BE(h, 20)
  return b
}

before(async () => {
  ;[shared, main] = await load(tmp, "src/shared/media.ts", "src/main/media.ts")
  MarkdownIt = (await import("markdown-it")).default
})

const md = () => {
  const m = new MarkdownIt({ html: false })
  m.use(shared.mediaPlugin)
  return m
}

describe("markdown", () => {
  test("mediaKind: by extension, a URL's query and hash ignored", () => {
    assert.equal(shared.mediaKind("/a/b.PNG"), "image")
    assert.equal(shared.mediaKind("clip.mov"), "video")
    assert.equal(shared.mediaKind("https://x.test/v.webm?t=3#a"), "video")
    assert.equal(shared.mediaKind("notes.txt"), null)
  })

  test("images render as media placeholders, paths decoded, URLs as normalized", () => {
    const html = md().render('Look ![A "chart"](<~/shots/my chart.png>) and ![](https://x.test/a%20b.gif) ![v](rec.mp4)')
    assert.match(html, /<span class="media" data-kind="image" data-ref="~\/shots\/my chart.png" data-alt="A &quot;chart&quot;"><\/span>/)
    assert.match(html, /data-ref="https:\/\/x.test\/a%20b.gif"/)
    assert.match(html, /data-kind="video" data-ref="rec.mp4"/)
    assert.doesNotMatch(html, /<img/)
  })

  test("a media path with spaces is an image too (macOS paths), other links with spaces stay text", () => {
    const html = md().render("![shot](/Users/me/Library/Application Support/Screenshot 2026-01-02 at 15.07.png) ![x](a b.txt) [l](c d.png)")
    assert.match(html, /data-ref="\/Users\/me\/Library\/Application Support\/Screenshot 2026-01-02 at 15.07.png" data-alt="shot"/)
    assert.match(html, /!\[x\]\(a b.txt\)/)
    assert.match(html, /\[l\]\(c d.png\)/)
    assert.deepEqual(shared.findMedia(md(), "![s](~/My Shots/a.png)"), ["~/My Shots/a.png"])
  })

  test("findMedia: every image, in order, not the ones in code", () => {
    const text = "![a](one.png)\n\n```\n![b](two.png)\n```\n\n- ![c](/abs/three.jpg) `![d](four.png)`"
    assert.deepEqual(shared.findMedia(md(), text), ["one.png", "/abs/three.jpg"])
    assert.deepEqual(shared.findMedia(md(), "no images"), [])
  })
})

describe("files", () => {
  test("resolvePath: absolute, ~ and relative to the session's folder", () => {
    const { resolvePath } = main
    assert.equal(resolvePath("/a/../b/c.png", "/proj", "/Users/me"), "/b/c.png")
    assert.equal(resolvePath("~/x.png", "/proj", "/Users/me"), "/Users/me/x.png")
    assert.equal(resolvePath("shots/x.png", "/proj", "/Users/me"), "/proj/shots/x.png")
    assert.equal(resolvePath("shots/x.png", undefined, "/Users/me"), null)
    assert.equal(resolvePath("https://x.test/a.png", "/proj", "/Users/me"), null)
  })

  test("imageSize: PNG, GIF, WebP, JPEG and SVG headers", () => {
    const { imageSize } = main
    assert.deepEqual(imageSize(pngHeader(2400, 1500)), { width: 2400, height: 1500 })
    const gif = Buffer.from("GIF89a\x30\x00\x10\x00", "latin1")
    assert.deepEqual(imageSize(gif), { width: 48, height: 16 })
    const webp = Buffer.alloc(30)
    webp.write("RIFF", 0)
    webp.write("WEBPVP8X", 8)
    webp.writeUIntLE(799, 24, 3)
    webp.writeUIntLE(599, 27, 3)
    assert.deepEqual(imageSize(webp), { width: 800, height: 600 })
    // SOI, an APP0 segment, then SOF0: precision, height 300, width 400
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x01, 0x2c, 0x01, 0x90, 0x03, 0, 0, 0, 0])
    assert.deepEqual(imageSize(jpeg), { width: 400, height: 300 })
    assert.deepEqual(imageSize(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 40">')), { width: 120, height: 40 })
    assert.equal(imageSize(Buffer.from("not an image")), null)
  })

  test("rangeOf: whole file, ranges, suffixes, unsatisfiable", () => {
    const { rangeOf } = main
    assert.deepEqual(rangeOf(undefined, 100), { start: 0, end: 99, partial: false })
    assert.deepEqual(rangeOf("bytes=0-", 100), { start: 0, end: 99, partial: true })
    assert.deepEqual(rangeOf("bytes=10-19", 100), { start: 10, end: 19, partial: true })
    assert.deepEqual(rangeOf("bytes=90-500", 100), { start: 90, end: 99, partial: true })
    assert.deepEqual(rangeOf("bytes=-10", 100), { start: 90, end: 99, partial: true })
    assert.equal(rangeOf("bytes=100-", 100), null)
  })

  test("annotate: sizes and errors for local files; only files a reply showed are served, per session", async () => {
    const proj = join(tmp, "proj")
    mkdirSync(join(proj, "shots"), { recursive: true })
    writeFileSync(join(proj, "shots/wide.png"), pngHeader(1600, 900))
    writeFileSync(join(proj, "shots/other.png"), pngHeader(10, 10))
    writeFileSync(join(proj, "notes.txt"), "hi")
    writeFileSync(join(proj, "clip.mp4"), "")
    const files = new main.MediaFiles({ directory: (id) => (id === "ses_a" || id === "ses_b" ? proj : undefined), home: tmp })
    const reply = {
      id: "m1",
      kind: "assistant",
      time: 1,
      live: false,
      parts: [{ type: "text", text: "![w](shots/wide.png) ![g](gone.png) ![t](notes.txt) ![v](clip.mp4) ![u](https://x.test/a.png)" }],
    }
    const user = { id: "u1", kind: "user", time: 0, text: "![w](shots/other.png)" }
    const [u, a] = await files.annotate("ses_a", [user, reply])
    assert.equal(u, user, "user messages stay as they are")
    assert.equal(reply.media, undefined, "items aren't mutated")
    assert.deepEqual(a.media, {
      "shots/wide.png": { width: 1600, height: 900 },
      "gone.png": { error: "missing" },
      "notes.txt": { error: "unsupported" },
      "clip.mp4": {},
    })
    assert.equal(files.resolve("ses_a", "shots/wide.png"), join(proj, "shots/wide.png"))
    assert.equal(files.resolve("ses_a", join(proj, "shots/wide.png")), join(proj, "shots/wide.png"), "same file, written absolute")
    assert.equal(files.resolve("ses_a", "shots/other.png"), null, "only in a user message")
    assert.equal(files.resolve("ses_a", "notes.txt"), null, "not media")
    assert.equal(files.resolve("ses_b", "shots/wide.png"), null, "another session")
  })

  test("fileResponse: whole file, a range, gone", async () => {
    const file = join(tmp, "range.mp4")
    writeFileSync(file, "0123456789")
    const read = async (stream) => {
      let out = ""
      for await (const chunk of stream) out += chunk
      return out
    }
    const whole = await main.fileResponse(file, undefined)
    assert.equal(whole.status, 200)
    assert.equal(whole.headers["Content-Type"], "video/mp4")
    assert.equal(await read(whole.body), "0123456789")
    const part = await main.fileResponse(file, "bytes=2-4")
    assert.equal(part.status, 206)
    assert.equal(part.headers["Content-Range"], "bytes 2-4/10")
    assert.equal(await read(part.body), "234")
    assert.equal((await main.fileResponse(file, "bytes=20-")).status, 416)
    assert.equal(await main.fileResponse(join(tmp, "nope.png"), undefined), null)
  })
})

describe("hydrateMedia", () => {
  let window
  before(async () => {
    const { Window } = await import("happy-dom")
    window = new Window({ url: "http://localhost/" })
    for (const key of ["document", "HTMLAnchorElement"]) Object.defineProperty(globalThis, key, { value: window[key], configurable: true, writable: true })
  })

  const draw = (markdown, info = {}, opened = []) => {
    const root = window.document.createElement("div")
    root.innerHTML = md().render(markdown)
    shared.hydrateMedia(root, {
      url: (ref) => (shared.isURL(ref) ? ref : `media://${ref}`),
      info: (ref) => info[ref],
      open: (ref) => opened.push(ref),
    })
    return root
  }

  test("an image sized from main's info, opened on click", () => {
    const opened = []
    const root = draw("![wide](a.png)", { "a.png": { width: 1600, height: 900 } }, opened)
    const box = root.querySelector(".media")
    const img = box.querySelector("img")
    assert.equal(img.getAttribute("src"), "media://a.png")
    assert.ok(box.classList.contains("sized"))
    assert.equal(box.style.getPropertyValue("--w"), "1600px")
    img.click()
    assert.deepEqual(opened, ["a.png"])
  })

  test("a video with controls, inline, no autoplay", () => {
    const video = draw("![rec](clip.mp4)").querySelector("video")
    assert.ok(video.controls)
    assert.ok(video.hasAttribute("playsinline"))
    assert.ok(!video.autoplay)
  })

  test("missing files and failed loads show the placeholder with the path", () => {
    const gone = draw("![g](gone.png)", { "gone.png": { error: "missing" } })
    assert.equal(gone.querySelector(".media-missing-title").textContent, "Image no longer exists")
    assert.equal(gone.querySelector(".media-missing-path").textContent, "gone.png")
    assert.equal(gone.querySelector("img"), null)

    const url = draw("![u](https://x.test/a.png)")
    url.querySelector("img").dispatchEvent(new window.Event("error"))
    assert.equal(url.querySelector(".media-missing-title").textContent, "Image couldn't be loaded")
    assert.equal(url.querySelector("a.media-missing-path").getAttribute("href"), "https://x.test/a.png")

    const video = draw("![v](old.webm)", { "old.webm": { error: "missing" } })
    assert.equal(video.querySelector(".media-missing-title").textContent, "Video no longer exists")
  })
})
