import "./style.css"
import MarkdownIt from "markdown-it"
import type { ChatPending, FormAnswer, RemoteSearchHit, RemoteSnapshot } from "../main/remote"
import type { ChatItem, ChatPart } from "../main/remote-chat"
import { lockedPlaceholder } from "../shared/asks"
import { answerLabel, canType, fieldShown, formPicks, hasValue, initialAnswers, missing } from "../shared/form"
import { highlightCode } from "../shared/highlight"
import { hydrateMedia, isURL, mediaPlugin } from "../shared/media"
import type { ChatCommand } from "../shared/types"

/**
 * Remote control's web app, served by src/main/remote.ts. Screens are routed by the URL hash so the
 * phone's back gesture works: the session list (#/) and an opencode session as a chat (#/s/<id>). fx sessions are listed but open on the Mac only.
 */

type Session = RemoteSnapshot["sessions"][number]
type Outbound =
  | { t: "leave" }
  | { t: "new"; spaceID: string | null; parentID?: string }
  | { t: "archive"; id: string; on: boolean }
  | { t: "rename"; id: string; title: string }
  | { t: "move"; id: string; spaceID: string | null }
  | { t: "detach"; id: string }
  | { t: "search"; q: string; seq: number }
  | { t: "chat"; id: string }
  | { t: "chat-more"; cursor: string }
  | { t: "chat-send"; text: string; images?: { uri: string; label: string }[] }
  | { t: "chat-stop" }
  | { t: "chat-reply"; requestID: string; decision: "once" | "always" | "reject" }
  | { t: "chat-answer"; formID: string; answer: FormAnswer | null }
type Inbound =
  | ({ t: "state" } & RemoteSnapshot)
  | { t: "error"; message: string }
  | { t: "created"; id: string }
  | { t: "left" }
  | { t: "search"; seq: number; q: string; hits: RemoteSearchHit[]; status: { indexing: boolean } }
  | { t: "chat"; id: string; title?: string; items: ChatItem[]; cursor: string | null; pending: ChatPending[]; commands?: ChatCommand[] }
  | { t: "chat-more"; id: string; items: ChatItem[]; cursor: string | null }
  | { t: "chat-update"; id: string; items: ChatItem[] }
  | { t: "chat-pending"; id: string; pending: ChatPending[] }

let snapshot: RemoteSnapshot = { dark: true, spaces: [], sessions: [] }
/** Section whose new session is being created ("" = Recents), to show it's working */
let creating: string | null = null
let connected = false
let ws: WebSocket | undefined
let retry = 0
let notice = ""

const app = document.getElementById("app")!
const h = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]) => {
  const el = Object.assign(document.createElement(tag), props) as HTMLElementTagNameMap[K]
  el.append(...kids)
  return el
}

// ---------- connection ----------

const send = (msg: Outbound) => {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg))
}

function connect() {
  const socket = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`)
  ws = socket
  socket.onopen = () => {
    retry = 0
    connected = true
    notice = ""
    render()
    // Back on the chat we were looking at.
    const chatID = routeChat()
    if (chatID) send({ t: "chat", id: chatID })
  }
  socket.onmessage = (event) => {
    let msg: Inbound
    try {
      msg = JSON.parse(String(event.data))
    } catch {
      return
    }
    receive(msg)
  }
  socket.onclose = () => {
    if (ws !== socket) return
    connected = false
    render()
    setTimeout(connect, Math.min(5000, 300 * 2 ** retry++))
  }
}

function receive(msg: Inbound) {
  if (msg.t === "state") {
    const { t: _, ...rest } = msg
    snapshot = rest
    document.documentElement.classList.toggle("dark", snapshot.dark)
    render()
  } else if (msg.t.startsWith("chat")) {
    chatReceive(msg as ChatInbound)
  } else if (msg.t === "search") {
    searchReceive(msg)
  } else if (msg.t === "created") {
    creating = null
    location.hash = sessionHref(msg.id)
  } else if (msg.t === "left") {
    location.hash = "#/"
  } else if (msg.t === "error") {
    creating = null
    notice = msg.message
    render()
  }
}

// When the phone sleeps the socket can die silently: reconnect as soon as the page is back.
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && ws?.readyState !== WebSocket.OPEN) {
    ws?.close()
    connect()
  }
})

// ---------- routing ----------

/** Chat screen's session */
const routeChat = () => {
  const m = location.hash.match(/^#\/s\/(.+)$/)
  return m ? decodeURIComponent(m[1]) : null
}

const isFx = (id: string) => id.startsWith("fx:")
/** An fx session that opens on the Mac only (one created as a chat opens here like an opencode one). Unknown ones are tried: the Mac answers. */
const macOnly = (id: string) => {
  const s = snapshot.sessions.find((x) => x.id === id)
  return isFx(id) && !!s && s.view !== "chat"
}
/** Where tapping a session goes: its chat (terminal fx ones bounce back to the list with a notice, see route()). */
const sessionHref = (id: string) => `#/s/${encodeURIComponent(id)}`

window.addEventListener("hashchange", () => route())

function route() {
  const chatID = routeChat()
  if (chatID && macOnly(chatID)) {
    const msg = "fx sessions open on your Mac"
    notice = msg
    setTimeout(() => notice === msg && ((notice = ""), render()), 3000)
    location.replace("#/")
    return
  }
  if (chatID) showChat(chatID)
  else showList()
}

// ---------- list ----------

let listEl: HTMLElement | undefined

function showList() {
  chat = undefined
  send({ t: "leave" })
  render()
}

const ago = (t: number) => {
  const s = Math.max(0, (Date.now() - t) / 1000)
  if (s < 60) return "now"
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h`
  return `${Math.floor(s / 86400)}d`
}

const STATUS_RANK: Record<Session["status"], number> = { "needs-input": 4, running: 3, failed: 2, unread: 1, idle: 0 }

/** Most urgent status among sessions, rolled up into a folded space or parent (like the sidebar). */
const topStatus = (list: Session[]) => {
  let top: Session | undefined
  for (const s of list) if (s.status !== "idle" && (!top || STATUS_RANK[s.status] > STATUS_RANK[top.status])) top = s
  return top
}

function statusEl(s: Session, status = s.status) {
  // Archived sessions only flag what's live (running, needs you), like the sidebar.
  const quiet = status === "idle" || (s.archived && (status === "unread" || status === "failed"))
  if (status === "running") return h("span", { className: "spinner" })
  if (quiet) return h("span", { className: "time" }, ago(s.updated))
  return h("span", { className: `dot ${status}` })
}

const ICONS: Record<string, string> = {
  folder: '<path d="M2.5 4.5a1 1 0 0 1 1-1h3l1.5 1.5h4.5a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-9a1 1 0 0 1-1-1z"/>',
  "folder-open": '<path d="M2.5 12.5v-8a1 1 0 0 1 1-1h3l1.5 1.5h4a1 1 0 0 1 1 1v1"/><path d="M2.5 12.5l1.6-4.3a1 1 0 0 1 .9-.7h8.6a.6.6 0 0 1 .6.8l-1.4 3.6a1 1 0 0 1-.9.6z"/>',
  "chevron-right": '<path d="M6 4l4 4-4 4"/>',
  "chevron-down": '<path d="M4 6l4 4 4-4"/>',
  plus: '<path d="M8 3.5v9M3.5 8h9"/>',
  dots: '<circle cx="3.5" cy="8" r=".6" fill="currentColor"/><circle cx="8" cy="8" r=".6" fill="currentColor"/><circle cx="12.5" cy="8" r=".6" fill="currentColor"/>',
  compose: '<path d="M7.5 3.5h-3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1v-3"/><path d="M11.3 2.9a1.3 1.3 0 0 1 1.8 1.8L8.5 9.3l-2.3.5.5-2.3z"/>',
}

const icon = (name: string) => {
  const el = h("span", { className: "ico" })
  el.innerHTML = `<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`
  return el
}

// ---------- folding (saved on the phone) ----------

/** Spaces, Recents, Archived and child sessions start folded (open the one you want). Keys: space:<id>, recents, archived, s:<id> (children). */
const FOLD_DEFAULTS: Record<string, boolean> = { recents: true, archived: true }
const foldDefault = (key: string) => FOLD_DEFAULTS[key] ?? (key.startsWith("space:") || key.startsWith("s:"))
const folds: Record<string, boolean> = (() => {
  try {
    return JSON.parse(localStorage.getItem("folds") ?? "{}")
  } catch {
    return {}
  }
})()
const isFolded = (key: string) => folds[key] ?? foldDefault(key)
const toggleFold = (key: string) => {
  folds[key] = !isFolded(key)
  localStorage.setItem("folds", JSON.stringify(folds))
  render()
}

const PAGE_SIZE = 10
/** Rows shown in Recents / Archived (Show more adds a page) */
const shown: Record<string, number> = {}

// ---------- long press menu ----------

const LONG_PRESS_MS = 450

/** Hold still on el for a moment (or right-click it) to call fire; the tap that follows is swallowed. */
function longPress(el: HTMLElement, fire: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined
  let start = { x: 0, y: 0 }
  let fired = false
  const cancel = () => {
    clearTimeout(timer)
    timer = undefined
  }
  el.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return
    fired = false
    start = { x: e.clientX, y: e.clientY }
    cancel()
    timer = setTimeout(() => {
      timer = undefined
      fired = true
      fire()
    }, LONG_PRESS_MS)
  })
  // Moving means scrolling or swiping, not holding.
  el.addEventListener("pointermove", (e) => {
    if (timer && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel()
  })
  el.addEventListener("pointerup", cancel)
  el.addEventListener("pointercancel", cancel)
  el.addEventListener(
    "click",
    (e) => {
      if (!fired) return
      fired = false
      e.preventDefault()
      e.stopImmediatePropagation()
    },
    { capture: true },
  )
  // Right-click in a desktop browser, and Android's own long press (which comes after ours).
  el.addEventListener("contextmenu", (e) => {
    e.preventDefault()
    if (fired || sheetEl) return
    cancel()
    fire()
  })
}

/** The open bottom sheet, outside #app so list re-renders leave it alone */
let sheetEl: HTMLElement | undefined
let sheetOpened = 0

function closeSheet() {
  const el = sheetEl
  sheetEl = undefined
  if (!el) return
  el.classList.remove("open")
  setTimeout(() => el.remove(), 200)
}

function openSheet(title: string, subtitle: string | undefined, content: HTMLElement[]) {
  sheetEl?.remove()
  const el = h(
    "div",
    { className: "sheet" },
    h("div", {
      className: "sheet-backdrop",
      // The finger lifting off the long press lands here: ignore that one.
      onclick: () => Date.now() - sheetOpened > 400 && closeSheet(),
    }),
    h(
      "div",
      { className: "sheet-panel" },
      h("div", { className: "sheet-head" }, h("div", { className: "sheet-title" }, title), ...(subtitle ? [h("div", { className: "sheet-sub" }, subtitle)] : [])),
      h("div", { className: "sheet-body" }, ...content),
      h("button", { className: "sheet-cancel", onclick: closeSheet }, "Cancel"),
    ),
  )
  document.body.append(el)
  sheetEl = el
  sheetOpened = Date.now()
  requestAnimationFrame(() => el.classList.add("open"))
}

function sheetAction(label: string, run: () => void, opts: { danger?: boolean; checked?: boolean; keepOpen?: boolean } = {}) {
  return h(
    "button",
    {
      className: `sheet-action${opts.danger ? " danger" : ""}`,
      onclick: () => {
        if (Date.now() - sheetOpened < 400) return
        if (!opts.keepOpen) closeSheet()
        run()
      },
    },
    h("span", {}, label),
    ...(opts.checked ? [h("span", { className: "check" }, "✓")] : []),
  )
}

const spaceLabel = (id: string | null) => (id ? (snapshot.spaces.find((sp) => sp.id === id)?.name ?? "") : "No space")

/** from: opened on the session's own chat (no "Open", archiving goes back to the list) */
function sessionMenu(s: Session, from?: "chat") {
  const fx = isFx(s.id)
  const parent = s.parentID ? snapshot.sessions.find((x) => x.id === s.parentID) : undefined
  const sub = [s.archived ? "Archived" : spaceLabel(s.spaceID), fx ? "fx" : "opencode"].join(" · ")
  openSheet(s.title || "Untitled", sub, [
    ...(macOnly(s.id) || from ? [] : [sheetAction("Open", () => (location.hash = sessionHref(s.id)))]),
    sheetAction("New child session", () => {
      creating = `child:${s.id}`
      notice = ""
      send({ t: "new", spaceID: s.spaceID, parentID: s.id })
      render()
    }),
    sheetAction("Rename…", () => renameSheet(s), { keepOpen: true }),
    sheetAction("Move to…", () => moveSheet(s), { keepOpen: true }),
    ...(parent ? [sheetAction(`Open parent “${parent.title || "Untitled"}”`, () => (location.hash = sessionHref(parent.id)))] : []),
    ...(s.parentID
      ? [
          sheetAction("Detach from parent", () => {
            s.parentID = undefined
            send({ t: "detach", id: s.id })
            render()
          }),
        ]
      : []),
    sheetAction(
      s.archived ? "Unarchive" : "Archive",
      () => {
        s.archived = s.archived ? undefined : Date.now()
        send({ t: "archive", id: s.id, on: !!s.archived })
        // Archived from its own screen: it's done, back to the list (like the desktop leaving it).
        if (from && s.archived) location.hash = "#/"
        else render()
      },
      { danger: !s.archived },
    ),
  ])
}

function renameSheet(s: Session) {
  const input = h("input", { className: "sheet-input", value: s.title, enterKeyHint: "done", autocomplete: "off" }) as HTMLInputElement
  const save = () => {
    const title = input.value.trim()
    closeSheet()
    if (!title || title === s.title) return
    s.title = title
    send({ t: "rename", id: s.id, title })
    render()
  }
  input.addEventListener("keydown", (e) => e.key === "Enter" && save())
  openSheet("Rename session", undefined, [input, h("button", { className: "sheet-save", onclick: save }, "Save")])
  sheetOpened = 0
  input.focus()
  input.select()
}

function moveSheet(s: Session) {
  const move = (spaceID: string | null) => () => {
    s.spaceID = spaceID
    s.archived = undefined
    send({ t: "move", id: s.id, spaceID })
    render()
  }
  openSheet("Move to", s.title || "Untitled", [
    sheetAction("No space", move(null), { checked: !s.spaceID }),
    ...snapshot.spaces.map((sp) => sheetAction(sp.name, move(sp.id), { checked: s.spaceID === sp.id })),
  ])
  sheetOpened = 0
}

function spaceMenu(space: RemoteSnapshot["spaces"][number]) {
  const key = `space:${space.id}`
  const count = snapshot.sessions.filter((s) => s.spaceID === space.id && !s.archived).length
  openSheet(space.name, `${count} session${count === 1 ? "" : "s"}`, [
    sheetAction("New session", () => startNew(space.id)),
    sheetAction(isFolded(key) ? "Unfold" : "Fold", () => toggleFold(key)),
  ])
}

/** ⋯ in a session screen's header: the same menu as a long press in the list */
function sessionMenuButton(id: string, from: "chat") {
  return h(
    "button",
    {
      className: "icon menu-btn",
      title: "More",
      onclick: () => {
        const s = snapshot.sessions.find((x) => x.id === id)
        if (!s) return void ((notice = "This session isn't in the list anymore"), render())
        sessionMenu(s, from)
        sheetOpened = 0
      },
    },
    icon("dots"),
  )
}

// ---------- rows ----------

/** A row in a space's session tree */
type TreeRow = { session: Session; depth: number; children: number; folded: boolean; rollup?: Session }

/**
 * Nests sessions under their parent when the parent is in the same list (src/renderer/Sidebar.tsx's
 * sessionTree). Siblings are ordered by their subtree's latest activity, so an active child lifts its parent.
 */
function sessionTree(list: Session[]): TreeRow[] {
  const ids = new Set(list.map((s) => s.id))
  const kids = new Map<string, Session[]>()
  const roots: Session[] = []
  for (const s of list) {
    const parent = s.parentID
    if (parent && parent !== s.id && ids.has(parent)) kids.set(parent, [...(kids.get(parent) ?? []), s])
    else roots.push(s)
  }
  const latest = new Map<string, number>()
  const descendants = new Map<string, Session[]>()
  const walk = (s: Session, seen: Set<string>): void => {
    seen.add(s.id)
    let max = s.updated
    const all: Session[] = []
    for (const c of kids.get(s.id) ?? []) {
      if (seen.has(c.id)) continue
      walk(c, seen)
      max = Math.max(max, latest.get(c.id)!)
      all.push(c, ...descendants.get(c.id)!)
    }
    latest.set(s.id, max)
    descendants.set(s.id, all)
  }
  const seen = new Set<string>()
  for (const r of roots) walk(r, seen)
  const byLatest = (a: Session, b: Session) => latest.get(b.id)! - latest.get(a.id)!
  const rows: TreeRow[] = []
  const emit = (s: Session, depth: number) => {
    const children = (kids.get(s.id) ?? []).filter((c) => latest.has(c.id)).sort(byLatest)
    const folded = children.length > 0 && isFolded(`s:${s.id}`)
    rows.push({ session: s, depth, children: children.length, folded, rollup: folded ? topStatus(descendants.get(s.id)!) : undefined })
    if (!folded) for (const c of children) emit(c, depth + 1)
  }
  for (const r of roots.sort(byLatest)) emit(r, 0)
  return rows
}

/** px per tree level */
const CHILD_INDENT = 16

function row(s: Session, tree?: TreeRow) {
  const depth = tree?.depth ?? 0
  const status = tree?.rollup && STATUS_RANK[tree.rollup.status] > STATUS_RANK[s.status] ? tree.rollup.status : s.status
  const a = h(
    "a",
    { className: `row item${tree ? " in-space" : ""}`, href: sessionHref(s.id) },
    h("span", { className: "title" }, s.title || "Untitled"),
    ...(s.harness === "fx" ? [h("span", { className: "tag" }, "fx")] : []),
    statusEl(s, status),
  )
  if (tree) a.style.paddingLeft = `${40 + depth * CHILD_INDENT}px`
  if (tree && tree.children > 0) {
    const toggle = h(
      "button",
      {
        className: "tree-toggle",
        title: tree.folded ? `Show ${tree.children} child session${tree.children > 1 ? "s" : ""}` : "Hide child sessions",
        onclick: (e: MouseEvent) => {
          e.preventDefault()
          e.stopPropagation()
          toggleFold(`s:${s.id}`)
        },
      },
      icon(tree.folded ? "chevron-right" : "chevron-down"),
    )
    toggle.style.left = `${40 + depth * CHILD_INDENT - 30}px`
    a.prepend(toggle)
  }
  if (s.statusDetail) a.title = s.statusDetail
  longPress(a, () => sessionMenu(s))
  return a
}

function homeHeader() {
  return h(
    "header",
    {},
    h(
      "span",
      { className: "brand" },
      "ctrl",
      h("span", { className: `conn ${connected ? "on" : ""}` }),
      ...(snapshot.label ? [h("span", { className: "brand-label" }, snapshot.label)] : []),
    ),
  )
}

const startNew = (spaceID: string | null) => {
  creating = spaceID ?? ""
  notice = ""
  send({ t: "new", spaceID })
  render()
}

/** The space's ⋯: same menu as a long press. Shows a spinner while a session starts there. */
function menuButton(space: RemoteSnapshot["spaces"][number]) {
  return h(
    "button",
    {
      className: "new",
      title: "More",
      onclick: (e: MouseEvent) => {
        e.stopPropagation()
        spaceMenu(space)
        // Opened by a tap, not a held finger: no lift to ignore.
        sheetOpened = 0
      },
    },
    creating === space.id ? h("span", { className: "spinner" }) : icon("dots"),
  )
}

function spaceGroup(space: RemoteSnapshot["spaces"][number], list: Session[]) {
  const key = `space:${space.id}`
  const open = !isFolded(key)
  const rollup = open ? undefined : topStatus(list)
  const header = h(
    "div",
    { className: "row space-header", onclick: () => toggleFold(key) },
    icon(open ? "folder-open" : "folder"),
    h("span", { className: "title" }, space.name),
    ...(rollup ? [h("span", { className: "rollup" }, statusEl(rollup))] : []),
    // ⋯ only on open spaces; a folded one still shows a spinner while a session starts there.
    ...(open ? [menuButton(space)] : creating === space.id ? [h("span", { className: "spinner" })] : []),
  )
  longPress(header, () => spaceMenu(space))
  const el = h(
    "div",
    { className: "space" },
    header,
    ...(open
      ? list.length
        ? sessionTree(list).map((r) => row(r.session, r))
        : [
            h(
              "div",
              { className: "row hint" },
              "No sessions yet",
              h(
                "button",
                { className: "hint-new", disabled: creating === space.id, onclick: () => startNew(space.id) },
                creating === space.id ? h("span", { className: "spinner" }) : icon("plus"),
                "New session",
              ),
            ),
          ]
      : []),
  )
  el.dataset.spaceId = space.id
  return el
}

function foldSection(key: string, title: string, list: Session[]) {
  const folded = isFolded(key)
  const n = shown[key] ?? PAGE_SIZE
  return h(
    "section",
    { className: `fold ${key}` },
    h("button", { className: "section-header toggle", onclick: () => toggleFold(key) }, h("span", {}, title), icon(folded ? "chevron-right" : "chevron-down")),
    ...(folded
      ? []
      : [
          ...list.slice(0, n).map((s) => row(s)),
          ...(list.length > n
            ? [
                h(
                  "button",
                  {
                    className: "more",
                    onclick: () => {
                      shown[key] = n + PAGE_SIZE
                      render()
                    },
                  },
                  "Show more",
                ),
              ]
            : []),
          ...(list.length ? [] : [h("div", { className: "row hint" }, "No sessions")]),
        ]),
  )
}

// ---------- search ----------

let query = ""
const SEARCH_LIMIT = 50

/** Built once: the list re-renders around it, so typing keeps focus and the keyboard stays up. */
const searchInput = h("input", {
  type: "search",
  placeholder: "Search sessions",
  enterKeyHint: "search",
  autocomplete: "off",
  spellcheck: false,
}) as HTMLInputElement
const searchClear = h("button", { className: "search-clear", title: "Clear", hidden: true }, "×")
const searchBar = h("div", { className: "search" }, searchInput, searchClear)
const newChatButton = h("button", { className: "new-chat", title: "New chat", onclick: () => startNew(null) }) as HTMLButtonElement
/** Search + New chat, built once like the search bar */
const searchRow = h("div", { className: "search-row" }, searchBar, newChatButton)
const syncNewChat = () => {
  newChatButton.disabled = creating !== null
  newChatButton.replaceChildren(creating === "" ? h("span", { className: "spinner" }) : icon("compose"), "New")
}
searchInput.addEventListener("input", () => {
  query = searchInput.value
  searchClear.hidden = !query
  askSearch()
  render()
})
searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") searchInput.blur()
  if (e.key === "Escape") clearSearch()
})
searchClear.addEventListener("pointerdown", (e) => e.preventDefault())
searchClear.addEventListener("click", () => clearSearch())
const clearSearch = () => {
  searchInput.value = query = ""
  searchClear.hidden = true
  askSearch()
  render()
}

// Message search: the Mac's ⌘K index, asked over the socket (debounced, stale answers dropped).
const SEARCH_DEBOUNCE_MS = 150
const INDEXING_POLL_MS = 1000
let searchSeq = 0
let searchTimer: ReturnType<typeof setTimeout> | undefined
let messageHits: { q: string; hits: RemoteSearchHit[] } = { q: "", hits: [] }

function askSearch() {
  clearTimeout(searchTimer)
  const q = query.trim()
  if (q.length < 2) {
    messageHits = { q: "", hits: [] }
    return
  }
  searchTimer = setTimeout(() => send({ t: "search", q, seq: ++searchSeq }), SEARCH_DEBOUNCE_MS)
}

function searchReceive(msg: Extract<Inbound, { t: "search" }>) {
  if (msg.seq !== searchSeq || msg.q !== query.trim()) return
  messageHits = { q: msg.q, hits: msg.hits }
  // Still indexing (first run, or catching up): ask again until it's done, like the palette.
  if (msg.status.indexing) searchTimer = setTimeout(() => send({ t: "search", q: msg.q, seq: ++searchSeq }), INDEXING_POLL_MS)
  render()
}

const matches = (q: string, ...fields: (string | undefined)[]) => {
  const hay = fields.filter(Boolean).join(" ").toLowerCase()
  return q.toLowerCase().split(/\s+/).filter(Boolean).every((w) => hay.includes(w))
}

const folderName = (dir: string) => dir.replace(/\/+$/, "").split("/").pop() ?? ""

/** Index snippets wrap matches in \uE000…\uE001 */
function snippetEl(text: string, role: string) {
  const el = h("span", { className: "snippet" })
  if (role === "user") el.append(h("span", { className: "snippet-role" }, "You: "))
  text.split("\uE000").forEach((part, i) => {
    if (i === 0) return void el.append(part)
    const [hit, rest = ""] = part.split("\uE001")
    el.append(h("mark", {}, hit), rest)
  })
  return el
}

const resultSection = (title: string, rows: HTMLElement[]) =>
  rows.length ? [h("div", { className: "section-header" }, h("span", {}, title)), ...rows] : []

/** Like the palette (⌘K): chats by title, space or folder, then message hits, then spaces. Archived rank last. */
function searchResults() {
  const q = query.trim()
  const spaceName = new Map(snapshot.spaces.map((sp) => [sp.id, sp.name]))
  const where = (archived: boolean, spaceID: string | null, dir?: string) =>
    archived ? "Archived" : spaceID ? (spaceName.get(spaceID) ?? "") : dir ? folderName(dir) : "No space"

  const chats = snapshot.sessions
    .filter((s) => matches(q, s.title, s.spaceID ? spaceName.get(s.spaceID) : undefined, s.directory))
    .sort((a, b) => Number(!!a.archived) - Number(!!b.archived) || b.updated - a.updated)
    .slice(0, SEARCH_LIMIT)
  const chatRows = chats.map((s) => {
    const el = row(s)
    el.querySelector(".title")!.append(h("span", { className: "where" }, where(!!s.archived, s.spaceID, s.directory)))
    return el
  })

  const shown = new Set(chats.map((s) => s.id))
  const known = new Map(snapshot.sessions.map((s) => [s.id, s]))
  const hits = messageHits.q === q ? messageHits.hits.filter((x) => !shown.has(x.sessionID)) : []
  hits.sort((a, b) => Number(a.archived) - Number(b.archived))
  const hitRows = hits.map((x) => {
    const s = known.get(x.sessionID)
    const status = s?.status ?? x.status
    return h(
      "a",
      { className: "row hit", href: sessionHref(x.sessionID) },
      h(
        "span",
        { className: "title" },
        x.title || "Untitled",
        snippetEl(x.snippet, x.role),
        h("span", { className: "where" }, where(x.archived, x.spaceID, s?.directory)),
      ),
      ...(status && status !== "idle" ? [s ? statusEl(s, status) : h("span", { className: status === "running" ? "spinner" : `dot ${status}` })] : []),
    )
  })

  const spaceRows = snapshot.spaces
    .filter((sp) => matches(q, sp.name))
    .map((sp) => {
      const count = snapshot.sessions.filter((s) => s.spaceID === sp.id && !s.archived).length
      return h(
        "button",
        {
          className: "row space-result",
          onclick: () => {
            // Clear the search and land on the space, unfolded.
            folds[`space:${sp.id}`] = false
            localStorage.setItem("folds", JSON.stringify(folds))
            clearSearch()
            searchInput.blur()
            document.querySelector(`[data-space-id="${sp.id}"]`)?.scrollIntoView({ block: "start" })
          },
        },
        icon("folder"),
        h("span", { className: "title" }, sp.name),
        h("span", { className: "time" }, `${count} session${count === 1 ? "" : "s"}`),
      )
    })

  return [...resultSection("Chats", chatRows), ...resultSection("Messages", hitRows), ...resultSection("Spaces", spaceRows)]
}

function listBody() {
  if (!connected && !snapshot.sessions.length) return h("div", { className: "list-body" }, h("p", { className: "empty" }, "Connecting…"))
  if (query.trim()) {
    const results = searchResults()
    return h(
      "div",
      { className: "list-body results" },
      ...(results.length ? results : [h("p", { className: "empty" }, "No matching sessions")]),
    )
  }
  const live = snapshot.sessions.filter((s) => !s.archived)
  // Recents is a view over every live session, spaces are a grouping on top (like the sidebar).
  const recents = [...live].sort((a, b) => b.updated - a.updated)
  const archived = snapshot.sessions.filter((s) => s.archived).sort((a, b) => b.archived! - a.archived!)
  return h(
    "div",
    { className: "list-body" },
    h(
      "section",
      { className: "spaces" },
      h("div", { className: "section-header" }, h("span", {}, "Spaces")),
      ...snapshot.spaces.map((sp) => spaceGroup(sp, live.filter((s) => s.spaceID === sp.id))),
      ...(snapshot.spaces.length ? [] : [h("div", { className: "row hint" }, "No spaces yet, create one in ctrl")]),
    ),
    foldSection("recents", "Recents", recents),
    ...(archived.length ? [foldSection("archived", "Archived", archived)] : []),
  )
}

function renderList() {
  syncNewChat()
  return h("div", { className: "list" }, homeHeader(), searchRow, ...(notice ? [h("div", { className: "notice" }, notice)] : []), listBody())
}

/** Sessions screen already up: swap everything but the search row. */
function updateList(el: HTMLElement) {
  syncNewChat()
  for (const child of [...el.children]) if (child !== searchRow) child.remove()
  el.prepend(homeHeader())
  el.append(...(notice ? [h("div", { className: "notice" }, notice)] : []), listBody())
}

// ---------- chat ----------

type ChatInbound = Extract<Inbound, { t: "chat" | "chat-more" | "chat-update" | "chat-pending" }>

/** The chat on screen: messages by id (live updates replace them in place), oldest first. */
let sessionEl: HTMLElement | undefined

let chat:
  | {
      id: string
      title?: string
      items: Map<string, ChatItem>
      cursor: string | null
      pending: ChatPending[]
      /** `/` commands the composer offers (sending one runs it) */
      commands: ChatCommand[]
      loaded: boolean
      loadingMore: boolean
    }
  | undefined

/** The pending ask on screen (and where it sat, so the next one takes its place once it's answered) */
let askCurrent: { id: string; index: number } | null = null

const md = new MarkdownIt({ html: false, linkify: true, breaks: false, highlight: highlightCode })
// Links leave the app (and never replace it) when tapped.
const defaultLink = md.renderer.rules.link_open ?? ((tokens, idx, options, _env, self) => self.renderToken(tokens, idx, options))
md.renderer.rules.link_open = (tokens, idx, options, env, self) => {
  tokens[idx].attrSet("target", "_blank")
  tokens[idx].attrSet("rel", "noreferrer")
  return defaultLink(tokens, idx, options, env, self)
}
// `![alt](path-or-url)` in replies: images and videos (local files through /media, src/main/remote.ts)
md.use(mediaPlugin)

const TOOL_ICONS: Record<string, string> = { running: "◌", background: "↗", done: "✓", error: "✕", stopped: "■" }

function showChat(id: string) {
  if (chat?.id !== id) {
    chat = { id, items: new Map(), cursor: null, pending: [], commands: [], loaded: false, loadingMore: false }
    askCurrent = null
  }
  notice = ""
  render()
  send({ t: "chat", id })
}

function chatReceive(msg: ChatInbound) {
  if (!chat || msg.id !== chat.id) return
  const list = sessionEl?.querySelector<HTMLElement>(".chat-list")
  const nearBottom = !list || list.scrollHeight - list.scrollTop - list.clientHeight < 120
  if (msg.t === "chat") {
    chat.items = new Map(msg.items.map((i) => [i.id, i]))
    chat.cursor = msg.cursor
    chat.pending = msg.pending
    chat.commands = msg.commands ?? []
    chat.title = msg.title
    chat.loaded = true
    drawMessages()
    scrollToBottom()
  } else if (msg.t === "chat-update") {
    for (const i of msg.items) chat.items.set(i.id, i)
    drawMessages()
    if (nearBottom) scrollToBottom()
  } else if (msg.t === "chat-more") {
    const before = list ? list.scrollHeight - list.scrollTop : 0
    chat.items = new Map([...msg.items.map((i) => [i.id, i] as const), ...chat.items])
    chat.cursor = msg.cursor
    chat.loadingMore = false
    drawMessages()
    // Keep what you were reading in place while older messages land above it.
    if (list) list.scrollTop = list.scrollHeight - before
  } else if (msg.t === "chat-pending") {
    chat.pending = msg.pending
  }
  updateChatChrome()
}

/**
 * The keyboard coming up (or the composer growing, a question showing) shrinks the list from the bottom:
 * keep what was at the bottom in view instead of letting it slide behind the composer.
 */
function anchorBottom(list: HTMLElement) {
  let fromBottom = 0
  list.addEventListener("scroll", () => (fromBottom = list.scrollHeight - list.scrollTop - list.clientHeight), { passive: true })
  let height = 0
  const ro = new ResizeObserver(() => {
    // Left the chat: removal reports a last resize.
    if (!list.isConnected) return ro.disconnect()
    if (list.clientHeight === height) return
    height = list.clientHeight
    list.scrollTop = list.scrollHeight - list.clientHeight - fromBottom
  })
  ro.observe(list)
  // An image or video whose size comes with loading (a URL) grows while you're at the bottom: stay there.
  const loaded = () => {
    if (fromBottom <= 2) requestAnimationFrame(() => (list.scrollTop = list.scrollHeight))
  }
  list.addEventListener("load", loaded, true)
  list.addEventListener("loadedmetadata", loaded, true)
  // A failed one becomes a placeholder of another height
  list.addEventListener("error", loaded, true)
}

function scrollToBottom() {
  const list = sessionEl?.querySelector<HTMLElement>(".chat-list")
  if (list) list.scrollTop = list.scrollHeight
}

function itemEl(i: ChatItem) {
  if (i.kind === "user") {
    const photos = Array.from({ length: i.images ?? 0 }, (_, n) => {
      const src = `/file/${chat!.id}/${i.id}/${n}`
      return h("a", { href: src, target: "_blank" }, h("img", { src, alt: "Photo", loading: "lazy" }))
    })
    return h(
      "div",
      { className: "msg user" },
      ...(photos.length ? [h("div", { className: "photos" }, ...photos)] : []),
      ...(i.text.trim() ? [h("div", { className: "bubble" }, i.text)] : []),
    )
  }
  if (i.kind === "note") {
    const status = i.outcome === "finished" ? "done" : i.outcome === "failed" ? "error" : "stopped"
    return h(
      "div",
      { className: `tool ${status}` },
      h("span", { className: "tool-icon" }, TOOL_ICONS[status]),
      h("span", { className: "tool-name" }, i.source),
      h("span", { className: "tool-summary" }, `${i.outcome} in the background${i.text ? ` · ${i.text}` : ""}`),
    )
  }
  if (i.kind === "compaction") {
    const label = i.status === "running" ? "Compacting the conversation…" : i.status === "failed" ? `Compaction failed · ${i.error}` : "Conversation compacted"
    return h("div", { className: `compaction ${i.status}` }, h("span", {}, label))
  }
  const parts = i.parts.map((p) => {
    if (p.type === "text") {
      const el = h("div", { className: "md" })
      el.innerHTML = md.render(p.text)
      const sessionID = chat!.id
      hydrateMedia(el, {
        url: (ref) => (isURL(ref) ? ref : `/media?s=${encodeURIComponent(sessionID)}&p=${encodeURIComponent(ref)}`),
        info: (ref) => i.media?.[ref],
        open: (_ref, url) => void window.open(url, "_blank", "noreferrer"),
      })
      return el
    }
    if (p.type === "reasoning") return h("div", { className: "thinking" }, "Thought")
    if (p.type === "question") return answeredQuestionEl(p)
    return h(
      "div",
      { className: `tool ${p.status}` },
      h("span", { className: "tool-icon" }, TOOL_ICONS[p.status]),
      h("span", { className: "tool-name" }, p.name),
      h("span", { className: "tool-summary" }, p.summary),
    )
  })
  return h(
    "div",
    { className: "msg assistant" },
    ...parts,
    ...(i.error ? [h("div", { className: "msg-error" }, i.error)] : []),
    ...(i.live && !i.parts.length ? [h("div", { className: "typing" }, h("span"), h("span"), h("span"))] : []),
  )
}

/** Redraws only messages that changed (streaming updates one at a time), so long chats stay cheap. */
function drawMessages() {
  const list = sessionEl?.querySelector<HTMLElement>(".chat-list")
  if (!list || !chat) return
  const items = [...chat.items.values()].sort((a, b) => a.time - b.time)
  const existing = new Map([...list.querySelectorAll<HTMLElement>("[data-key]")].map((el) => [el.dataset.key!, el]))
  const top = list.querySelector(".chat-top")
  let prev: Element | null = top
  for (const i of items) {
    const json = JSON.stringify(i)
    let el = existing.get(i.id)
    existing.delete(i.id)
    if (!el || el.dataset.json !== json) {
      const next = itemEl(i)
      next.dataset.key = i.id
      next.dataset.json = json
      if (el) el.replaceWith(next)
      el = next
    }
    if (prev ? prev.nextElementSibling !== el : list.firstElementChild !== el) {
      if (prev) prev.after(el)
      else list.prepend(el)
    }
    prev = el
  }
  for (const el of existing.values()) el.remove()
}

/** Top of the list (load earlier), pending asks and the stop button follow the latest state. */
function updateChatChrome() {
  if (!chat || !sessionEl) return
  const id = chat.id
  const top = sessionEl.querySelector<HTMLElement>(".chat-top")!
  top.replaceChildren(
    !chat.loaded
      ? h("p", { className: "empty" }, connected ? "Loading…" : "Connecting…")
      : chat.cursor
        ? h(
            "button",
            {
              className: "more",
              disabled: chat.loadingMore,
              onclick: () => {
                if (!chat?.cursor) return
                chat.loadingMore = true
                send({ t: "chat-more", cursor: chat.cursor })
                updateChatChrome()
              },
            },
            chat.loadingMore ? "Loading…" : "Load earlier messages",
          )
        : h("span"),
  )
  // Kept while still pending, so a half-filled question survives pushes.
  // One on screen at a time with a pager: piled up, they'd push the conversation off the screen.
  const asks = sessionEl.querySelector<HTMLElement>(".chat-asks")!
  const existing = new Map([...asks.querySelectorAll<HTMLElement>(":scope > [data-key]")].map((el) => [el.dataset.key!, el]))
  const pending = chat.pending
  let index = askCurrent ? pending.findIndex((p) => p.id === askCurrent!.id) : 0
  if (index < 0) index = Math.max(0, Math.min(askCurrent!.index, pending.length - 1))
  const go = (i: number) => {
    askCurrent = { id: pending[i].id, index: i }
    updateChatChrome()
  }
  const step = (label: string, to: number, disabled: boolean) =>
    h("button", { className: "asks-step", disabled, onclick: () => go(to) }, label)
  asks.replaceChildren(
    ...(pending.length > 1
      ? [
          h(
            "div",
            { className: "asks-nav" },
            h("span", { className: "asks-count" }, `${index + 1} of ${pending.length} waiting`),
            step("‹", index - 1, index === 0),
            step("›", index + 1, index === pending.length - 1),
          ),
        ]
      : []),
    ...pending.map((p, i) => {
      const json = JSON.stringify(p)
      const old = existing.get(p.id)
      const el = old?.dataset.json === json ? old : p.kind === "permission" ? permissionEl(p) : questionEl(p)
      el.dataset.key = p.id
      el.dataset.json = json
      el.hidden = i !== index
      return el
    }),
  )
  const session = snapshot.sessions.find((s) => s.id === id)
  sessionEl.querySelector(".title")!.textContent = session?.title || chat.title || "Session"
  const running = session?.status === "running"
  sessionEl.querySelector<HTMLElement>(".stop")!.hidden = !running
  // The agent is blocked on the ask: a message typed now would only wait behind it, so answer it first.
  const locked = lockedPlaceholder(pending)
  const composer = sessionEl.querySelector<HTMLElement>(".composer")!
  const input = composer.querySelector<HTMLElement>(".composer-input")!
  composer.classList.toggle("locked", !!locked)
  input.contentEditable = locked ? "false" : "true"
  input.dataset.placeholder = locked ?? "Message"
  if (locked && document.activeElement === input) input.blur()
  for (const b of composer.querySelectorAll<HTMLButtonElement>(".attach-btn, .send-btn")) b.disabled = !!locked
  // Like the desktop's banner: no composer until it's unarchived.
  sessionEl.classList.toggle("is-archived", !!session?.archived)
}

function permissionEl(p: Extract<ChatPending, { kind: "permission" }>) {
  const reply = (decision: "once" | "always" | "reject", label: string, cls = "") =>
    h("button", { className: `ask-btn ${cls}`, onclick: () => send({ t: "chat-reply", requestID: p.id, decision }) }, label)
  return h(
    "div",
    { className: "ask" },
    h("div", { className: "ask-detail" }, p.detail),
    h("div", { className: "ask-actions" }, reply("once", "Allow", "primary"), reply("always", "Always"), reply("reject", "Deny")),
  )
}

const inlineMd = (el: HTMLElement, text: string) => {
  el.innerHTML = md.renderInline(text)
  return el
}

/** A question the agent asked, once it's over: the form's review, frozen in the conversation. */
function answeredQuestionEl(p: Extract<ChatPart, { type: "question" }>) {
  const dismissed = p.status === "dismissed"
  return h(
    "div",
    { className: `ask question frozen${dismissed ? " dismissed" : ""}` },
    h(
      "div",
      { className: "q-top" },
      h("span", { className: "q-badge" }, "?"),
      h("span", { className: "q-title" }, p.title),
      h("span", { className: "q-state" }, dismissed ? "✕ Dismissed" : "✓ Answered"),
    ),
    h(
      "div",
      { className: "q-review" },
      ...p.rows.map((r) =>
        h(
          "div",
          { className: "q-review-row" },
          inlineMd(h("span", { className: "q-review-q" }), r.question),
          h("span", { className: `q-review-a${r.answer ? "" : " unset"}` }, r.answer ?? (dismissed ? "—" : "Skipped")),
        ),
      ),
    ),
  )
}

/**
 * An opencode question form, one question at a time like the TUI: pick an option (or several), or type your
 * own answer, then Next. Several questions end on a review step (tap one to change it) with Submit.
 */
function questionEl(p: Extract<ChatPending, { kind: "question" }>) {
  const answers = initialAnswers(p.fields)
  /** Typed answers, kept apart from picked options so going back shows both */
  const own: Record<string, string> = {}
  let step = 0
  /** Furthest step seen: the dots jump back to any of them */
  let reached = 0
  let dir: "fwd" | "back" | "" = ""
  let sent = false
  /** Asking "Dismiss this question?" before throwing the answers away */
  let confirming = false
  const el = h("div", { className: "ask question" })
  const steps = () => p.fields.filter((f) => fieldShown(f, answers))
  const multiStep = () => steps().length > 1

  const answer = (value: FormAnswer | null) => {
    sent = true
    confirming = false
    send({ t: "chat-answer", formID: p.id, answer: value })
    draw()
  }
  const finish = () => {
    const value: FormAnswer = {}
    for (const f of steps()) if (hasValue(answers[f.key])) value[f.key] = answers[f.key]
    answer(value)
  }
  const go = (n: number) => {
    dir = n < step ? "back" : "fwd"
    step = n
    reached = Math.max(reached, n)
    draw()
  }
  const next = () => (step < steps().length - 1 || (multiStep() && step < steps().length) ? go(step + 1) : finish())

  function draw() {
    el.classList.toggle("sent", sent)
    const list = steps()
    const review = multiStep() && step >= list.length
    const f = review ? undefined : list[Math.min(step, list.length - 1)]
    const heading = review ? "Review your answers" : f!.title || p.title
    const label = multiStep() ? p.title : heading !== p.title ? p.title : "Question"
    const top = h(
      "div",
      { className: "q-top" },
      h("span", { className: "q-badge" }, "?"),
      h("span", { className: "q-title" }, label),
      ...(multiStep()
        ? [
            h(
              "span",
              { className: "q-dots" },
              ...list.map((s, i) =>
                h("button", {
                  className: `q-dot${i === step ? " current" : ""}${hasValue(answers[s.key]) ? " done" : ""}`,
                  disabled: i > reached,
                  ariaLabel: s.title || s.key,
                  onclick: () => go(i),
                }),
              ),
            ),
          ]
        : []),
      h(
        "button",
        {
          className: "q-dismiss",
          ariaLabel: "Dismiss",
          onclick: () => {
            confirming = true
            dir = ""
            draw()
          },
        },
        "✕",
      ),
    )
    const body = h("div", { className: `q-body ${dir}` }, inlineMd(h("div", { className: "q-heading" }), heading))
    const sendLabel = () => (sent ? [h("span", { className: "q-spinner" }), "Sending"] : ["Submit"])
    /** The buttons, or "Dismiss this question?" in their place after ✕ */
    const actions = (...buttons: HTMLElement[]) =>
      confirming
        ? h(
            "div",
            { className: "q-confirm" },
            h("div", { className: "q-confirm-text" }, "Dismiss this question? The agent won't get an answer."),
            h(
              "div",
              { className: "ask-actions" },
              h("button", { className: "ask-btn", onclick: () => ((confirming = false), draw()) }, "Keep"),
              h("button", { className: "ask-btn danger", onclick: () => answer(null) }, "Dismiss"),
            ),
          )
        : h("div", { className: "ask-actions" }, ...buttons)

    if (review) {
      body.append(
        h(
          "div",
          { className: "q-review" },
          ...list.map((s, i) => {
            const a = answerLabel(s, answers[s.key])
            const lacking = missing(s, answers)
            return h(
              "button",
              { className: `q-review-row${lacking ? " missing" : ""}`, onclick: () => go(i) },
              inlineMd(h("span", { className: "q-review-q" }), s.title || s.key),
              h("span", { className: `q-review-a${a ? "" : " unset"}` }, a ?? (lacking ? "Required" : "Skipped")),
              h("span", { className: "q-review-edit" }, "Edit"),
            )
          }),
        ),
      )
      el.replaceChildren(
        top,
        body,
        actions(
          h("button", { className: "ask-btn", onclick: () => go(list.length - 1) }, "Back"),
          h("button", { className: "ask-btn primary", disabled: sent || list.some((s) => missing(s, answers)), onclick: finish }, ...sendLabel()),
        ),
      )
      if (confirming) requestAnimationFrame(() => (el.scrollTop = el.scrollHeight))
      return
    }

    const field = f!
    const picks = formPicks(field)
    const multi = field.type === "multiselect"
    const ownAllowed = canType(field, picks)
    const last = step >= list.length - 1 && !multiStep()
    const nextBtn = h("button", { className: "ask-btn primary", onclick: next }) as HTMLButtonElement
    const syncNext = () => {
      const empty = !hasValue(answers[field.key])
      nextBtn.disabled = sent || missing(field, answers)
      nextBtn.replaceChildren(...(last ? sendLabel() : [empty && !field.required ? "Skip" : "Next"]))
    }
    const options = picks.map((o) => {
      const cur = answers[field.key]
      const on = multi ? Array.isArray(cur) && cur.includes(o.value as string) : cur === o.value
      const col = h("span", { className: "q-text-col" }, inlineMd(h("span", { className: "q-label" }), o.label))
      if (o.description) col.append(inlineMd(h("span", { className: "q-desc" }), o.description))
      return h(
        "button",
        {
          className: `q-option${on ? " on" : ""}`,
          role: multi ? "checkbox" : "radio",
          ariaChecked: String(on),
          onclick: (e: MouseEvent) => {
            // A link in the option opens; it doesn't pick.
            if ((e.target as HTMLElement).closest("a")) return
            if (multi) {
              const prev = Array.isArray(cur) ? cur : []
              answers[field.key] = on ? prev.filter((x) => x !== o.value) : [...prev, o.value as string]
              dir = ""
              draw()
              return
            }
            answers[field.key] = o.value
            own[field.key] = ""
            dir = ""
            draw()
            // One pick answers it: on to the next question, like the TUI.
            if (!last) setTimeout(next, 180)
          },
        },
        h("span", { className: "q-mark" }),
        col,
      )
    })
    const numeric = field.type === "number" || field.type === "integer"
    const value = own[field.key] ?? (!picks.length && answers[field.key] !== undefined ? String(answers[field.key]) : "")
    const placeholder = field.placeholder ?? (picks.length ? "Type your own answer…" : "Your answer")
    // A number gets the number pad; text gets a box that grows with what's typed.
    const input = !ownAllowed
      ? null
      : numeric
        ? (h("input", {
            className: "q-input",
            type: "number",
            placeholder,
            value,
            inputMode: field.type === "integer" ? "numeric" : "decimal",
            enterKeyHint: last ? "send" : "next",
          }) as HTMLInputElement)
        : (h("textarea", { className: "q-input", rows: 1, placeholder, value, enterKeyHint: last ? "send" : "next" }) as HTMLTextAreaElement)
    const fit = () => {
      if (!(input instanceof HTMLTextAreaElement)) return
      input.style.height = "auto"
      input.style.height = `${input.scrollHeight + 2}px`
    }
    input?.addEventListener("input", () => {
      const v = input.value
      own[field.key] = v
      if (numeric) answers[field.key] = v === "" ? "" : Number(v)
      else if (multi) {
        const picked = (Array.isArray(answers[field.key]) ? (answers[field.key] as string[]) : []).filter((x) => field.options?.some((o) => o.value === x))
        answers[field.key] = v.trim() ? [...picked, v.trim()] : picked
      } else answers[field.key] = v
      // Typing your own answer replaces a picked option.
      if (!multi) for (const b of el.querySelectorAll(".q-option.on")) b.classList.remove("on")
      fit()
      syncNext()
    })
    // Return goes on (the key says Next or Send); Shift+Return on a hardware keyboard is a new line.
    input?.addEventListener("keydown", (e) => {
      const k = e as KeyboardEvent
      if (k.key === "Enter" && !k.shiftKey && !k.isComposing) {
        k.preventDefault()
        if (!nextBtn.disabled) next()
      }
    })
    if (field.description) body.append(h("div", { className: "q-help", innerHTML: md.render(field.description) }))
    if (multi) body.append(h("div", { className: "q-help" }, "Pick any"))
    if (picks.length) body.append(h("div", { className: `q-options${multi ? " multi" : ""}` }, ...options))
    if (field.type === "external" && field.url) body.append(h("a", { className: "ask-btn q-link", href: field.url, target: "_blank", rel: "noreferrer" }, "Open link"))
    if (input) body.append(input)
    el.replaceChildren(
      top,
      body,
      actions(...(step > 0 ? [h("button", { className: "ask-btn", onclick: () => go(step - 1) }, "Back")] : []), nextBtn),
    )
    syncNext()
    requestAnimationFrame(() => {
      fit()
      if (confirming) el.scrollTop = el.scrollHeight
    })
  }
  draw()
  return el
}

/** Longest side of a photo once shrunk on the phone: plenty for a model, a fraction of a camera's size. */
const PHOTO_MAX = 2000
const MAX_PHOTOS = 6

/** A picked photo as a JPEG data: URL, shrunk to PHOTO_MAX (Safari decodes HEIC for the canvas). */
async function shrinkPhoto(file: File): Promise<string> {
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const scale = Math.min(1, PHOTO_MAX / Math.max(img.naturalWidth, img.naturalHeight))
    const canvas = document.createElement("canvas")
    canvas.width = Math.round(img.naturalWidth * scale)
    canvas.height = Math.round(img.naturalHeight * scale)
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL("image/jpeg", 0.85)
  } finally {
    URL.revokeObjectURL(url)
  }
}

function renderChat(id: string) {
  const session = snapshot.sessions.find((s) => s.id === id)
  // Editable div, not a textarea: iOS Safari only hands pasted images to rich editable fields. Kept plain
  // text by the paste handler below. Return types a new line (the phone's keyboard); the button sends.
  const input = h("div", { className: "composer-input", contentEditable: "true", role: "textbox", enterKeyHint: "enter" })
  input.dataset.placeholder = "Message"
  const keepFocus = (e: PointerEvent) => e.preventDefault()
  const text = () => input.innerText.replace(/\n$/, "")
  // Each photo goes in the text as `[Image 1]`, like opencode's TUI, so the agent sees where it goes. Only
  // the ones whose placeholder is still in the text are sent.
  let photos: { label: string; uri: string }[] = []
  const live = () => {
    const t = text()
    return photos.filter((p) => t.includes(p.label))
  }
  let shown = ""
  const tray = h("div", { className: "photo-tray", hidden: true })
  const drawTray = () => {
    const list = live()
    const key = list.map((p) => p.label).join()
    if (key === shown) return
    shown = key
    tray.hidden = !list.length
    tray.replaceChildren(
      ...list.map((p) =>
        h(
          "div",
          { className: "photo-thumb" },
          h("img", { src: p.uri, alt: p.label }),
          h("span", { className: "photo-label" }, p.label.slice(1, -1)),
          h("button", { title: "Remove", onclick: () => removeLabel(p.label) }, "×"),
        ),
      ),
    )
  }
  /** Takes a placeholder (and the space after it) out of the text, and with it its photo. */
  const removeLabel = (label: string) => {
    const walker = document.createTreeWalker(input, NodeFilter.SHOW_TEXT)
    for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
      const at = node.data.indexOf(label)
      if (at < 0) continue
      const end = at + label.length + (node.data[at + label.length] === " " ? 1 : 0)
      node.data = node.data.slice(0, at) + node.data.slice(end)
      break
    }
    drawTray()
  }
  /** Types the placeholders in at the cursor when it's in the box, else at the end (a photo picked from the button). */
  const insertLabels = (labels: string[]) => {
    const sel = getSelection()
    const inside = !!sel?.rangeCount && input.contains(sel.anchorNode)
    const before = inside ? (sel!.anchorNode?.textContent ?? "").slice(0, sel!.anchorOffset) : text()
    const s = `${before && !/\s$/.test(before) ? " " : ""}${labels.join(" ")} `
    if (inside) document.execCommand("insertText", false, s)
    else input.append(s)
    drawTray()
  }
  // `/` and the start of a command's name, nothing else typed: the commands that match, tap one to run it.
  const commandMenu = h("div", { className: "command-menu", hidden: true })
  const drawCommands = () => {
    const t = text()
    const query = /^\/\S*$/.test(t) ? t.slice(1).toLowerCase() : null
    const matches = query === null ? [] : (chat?.commands ?? []).filter((c) => c.name.toLowerCase().startsWith(query))
    commandMenu.hidden = !matches.length
    commandMenu.replaceChildren(
      ...matches.map((c) =>
        h(
          "button",
          { className: "command", onpointerdown: keepFocus, onclick: () => runCommand(c) },
          h("span", { className: "command-name" }, `/${c.name}`),
          h("span", { className: "command-description" }, c.args ? `${c.description} · ${c.args.hint}` : c.description),
        ),
      ),
    )
  }
  const runCommand = (c: ChatCommand) => {
    if (c.args?.required) {
      // Arguments to type: the name goes in the box, the caret after it.
      input.replaceChildren(`/${c.name}\u00a0`)
      input.focus()
      getSelection()?.selectAllChildren(input)
      getSelection()?.collapseToEnd()
    } else {
      send({ t: "chat-send", text: `/${c.name}` })
      input.replaceChildren()
    }
    drawCommands()
  }
  // Deleting everything can leave a <br> behind, which hides the placeholder.
  input.addEventListener("input", () => {
    if (!text().trim() && input.childNodes.length && !input.querySelector("img")) input.replaceChildren()
    drawTray()
    drawCommands()
  })
  const picker = h("input", { type: "file", accept: "image/*", multiple: true, hidden: true }) as HTMLInputElement
  const addPhotos = async (picked: File[]) => {
    const files = picked.filter((f) => f.type.startsWith("image/")).slice(0, Math.max(0, MAX_PHOTOS - live().length))
    const labels: string[] = []
    for (const file of files) {
      try {
        const uri = await shrinkPhoto(file)
        // Numbers are never reused in a draft, so a placeholder always means one photo.
        const n = Math.max(0, ...photos.map((p) => Number(p.label.match(/^\[Image (\d+)\]$/)?.[1] ?? 0))) + 1
        photos = [...photos, { label: `[Image ${n}]`, uri }]
        labels.push(`[Image ${n}]`)
      } catch {
        const msg = `Couldn't read ${file.name || "that photo"}`
        notice = msg
        render()
        setTimeout(() => notice === msg && ((notice = ""), render()), 3000)
      }
    }
    if (labels.length) insertLabels(labels)
  }
  picker.addEventListener("change", () => {
    const files = [...(picker.files ?? [])]
    picker.value = ""
    void addPhotos(files)
  })
  // Pasting an image (copied from Photos, a screenshot, a web page) attaches it; pasted text goes in as usual.
  input.addEventListener("paste", (e) => {
    e.preventDefault()
    const data = e.clipboardData
    if (!data) return
    const files = data.files.length
      ? [...data.files]
      : [...data.items].map((i) => (i.kind === "file" ? i.getAsFile() : null)).filter((f): f is File => !!f)
    if (files.some((f) => f.type.startsWith("image/"))) return void addPhotos(files)
    // Plain text only, never the copied formatting.
    document.execCommand("insertText", false, data.getData("text/plain"))
  })
  input.addEventListener("drop", (e) => e.preventDefault())
  const submit = () => {
    const message = text()
    if (!message.trim() || (chat?.pending.length ?? 0) > 0) return
    const images = live()
    send({ t: "chat-send", text: message, ...(images.length ? { images } : {}) })
    input.replaceChildren()
    photos = []
    drawTray()
    drawCommands()
  }
  const el = h(
    "div",
    { className: "session chat" },
    h(
      "header",
      {},
      h("a", { className: "back", href: "#/" }, "‹"),
      h("span", { className: "title" }, session?.title || "Session"),
      sessionMenuButton(id, "chat"),
    ),
    ...(notice ? [h("div", { className: "notice" }, notice)] : []),
    h("div", { className: "chat-list" }, h("div", { className: "chat-top" })),
    h("div", { className: "chat-asks" }),
    commandMenu,
    tray,
    h(
      "div",
      { className: "composer" },
      picker,
      h(
        "button",
        {
          className: "attach-btn",
          title: "Add photos",
          onpointerdown: keepFocus,
          onclick: () => live().length < MAX_PHOTOS && picker.click(),
        },
        "+",
      ),
      input,
      h("button", { className: "stop", title: "Stop", hidden: true, onpointerdown: keepFocus, onclick: () => send({ t: "chat-stop" }) }, "■"),
      h("button", { className: "send-btn", title: "Send", onpointerdown: keepFocus, onclick: submit }, "↑"),
    ),
    h(
      "div",
      { className: "archived-bar", role: "status" },
      h("span", {}, "This session is archived. Unarchive it to continue."),
      h(
        "button",
        {
          onclick: () => {
            const s = snapshot.sessions.find((x) => x.id === id)
            if (s) s.archived = undefined
            send({ t: "archive", id, on: false })
            render()
          },
        },
        "Unarchive",
      ),
    ),
  )
  sessionEl = el
  anchorBottom(el.querySelector<HTMLElement>(".chat-list")!)
  drawMessages()
  updateChatChrome()
  if (chat?.loaded) requestAnimationFrame(scrollToBottom)
  return el
}

// ---------- render ----------

/**
 * The list re-renders from scratch (it's small). The chat screen is built once per session so the
 * half-typed message survives state pushes; only its header updates.
 */
function render() {
  const id = routeChat()
  if (!id) {
    sessionEl?.remove()
    sessionEl = undefined
    if (listEl?.dataset.screen === location.hash) return void updateList(listEl)
    const next = renderList()
    next.dataset.screen = location.hash
    if (listEl) listEl.replaceWith(next)
    else app.append(next)
    // Same screen re-rendered (a push came in): stay where you scrolled to.
    if (listEl?.dataset.screen === next.dataset.screen) next.scrollTop = listEl.scrollTop
    listEl = next
    return
  }
  listEl?.remove()
  listEl = undefined
  if (!sessionEl || sessionEl.dataset.id !== id) {
    sessionEl?.remove()
    sessionEl = renderChat(id)
    sessionEl.dataset.id = id
    app.append(sessionEl)
    return
  }
  updateChatChrome()
  const session = snapshot.sessions.find((s) => s.id === id)
  sessionEl.querySelector(".title")!.textContent = session?.title || chat?.title || "Session"
  const old = sessionEl.querySelector(".notice")
  if (notice && !old) sessionEl.querySelector("header")!.after(h("div", { className: "notice" }, notice))
  else if (old && !notice) old.remove()
  else if (old) old.textContent = notice
}

// The soft keyboard shrinks the visual viewport but not the layout one on iOS: size the app to what's visible.
const fitViewport = () => {
  const vv = window.visualViewport
  if (!vv) return
  document.documentElement.style.setProperty("--vh", `${vv.height}px`)
  window.scrollTo(0, 0)
}
window.visualViewport?.addEventListener("resize", fitViewport)
fitViewport()

setInterval(() => {
  if (!routeChat()) render()
}, 30_000)

// The token is in a cookie now: keep it out of the address bar, history and screenshots.
if (location.search) history.replaceState(null, "", `/${location.hash}`)

connect()
route()
