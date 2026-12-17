import MarkdownIt from "markdown-it"
import {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react"
import type { ChatPending, FormAnswer, FormField } from "../main/remote"
import type { ChatItem, ChatPart, ChatQueued } from "../main/remote-chat"
import { lockedPlaceholder } from "../shared/asks"
import { answerLabel, canType, fieldShown, formPicks, hasValue, initialAnswers, missing } from "../shared/form"
import { highlightCode } from "../shared/highlight"
import { hydrateMedia, mediaPlugin, type MediaInfo } from "../shared/media"
import type {
  ChatAttachment,
  ChatCommand,
  ChatStats,
  Harness,
  ModelChoices,
  ModelRef,
  ResourceItem,
  RunningWork,
  SessionActivity,
  SessionItem,
} from "../shared/types"
import { harnessOf } from "../shared/types"
import { flushDraft, readDraft, writeDraft } from "./drafts"
import { age } from "./format"
import { Icon, iconHtml } from "./icons"
import { useFavorites } from "./favorites"
import { ModelPopover, modelLabel, nextFavorite } from "./ModelPicker"
import { mentionCandidates, mentionQuery, mentionScopes, type Mention, type MentionSource } from "./mentions"
import { markdownSource, pickAt, quoteBlock, quoteInsert, type Pick } from "./pick"
import { StatusIcon } from "./StatusIcon"

/**
 * Sessions as a chat, like remote control's phone view (src/remote/client.ts): how opencode sessions (and fx
 * sessions created as a chat) show on the desktop. Same reads (src/main/remote-chat.ts), plus what only the
 * desktop shows: thinking text and full shell commands.
 */

export type ChatHandle = {
  /** The composer, or the question waiting above it. `key`: the key typed that moved the focus, for the question to take. */
  focus(key?: KeyboardEvent): void
  /** Inserts text at the cursor (session references dropped on the chat) */
  paste(text: string): void
  /** Adds `text` as a quote at the end of the draft, with the caret on the blank line under it (⇧⌘-click) */
  quote?(text: string): void
}

/** The question waiting above the composer, while it's on screen */
type AskHandle = { focus(key?: KeyboardEvent): void }

type Props = {
  /** Sessions and resources the composer's `@` menu picks from */
  mentions?: Omit<MentionSource, "sessionID" | "harness">
  sessionID: string
  session: SessionItem | undefined
  archived: boolean
  /** The draft main kept for this session (AppState.drafts) */
  draft?: string
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: false, highlight: highlightCode })
// Wide tables spill into the margins around the chat column, then scroll sideways in their own box instead
// of squeezing every column.
md.renderer.rules.table_open = () => '<div class="chat-table-wrap"><div class="chat-table"><table>\n'
md.renderer.rules.table_close = () => "</table></div></div>\n"
// Code blocks get a copy button, wired up by Markdown below
const fence = md.renderer.rules.fence!
const COPY_BUTTON = `<button type="button" class="chat-code-copy" title="Copy" aria-label="Copy code">${iconHtml("copy", "icon copy")}${iconHtml("check", "icon done")}</button>`
md.renderer.rules.fence = (...args) => {
  const map = args[0][args[1]].map
  return `<div class="chat-code"${map ? ` data-src="${map[0]}:${map[1]}"` : ""}>${fence(...args)}${COPY_BUTTON}</div>\n`
}
// Blocks keep the source lines they came from, for ⇧⌘-click to quote their markdown (pick.ts)
md.core.ruler.push("source_lines", (state) => {
  for (const t of state.tokens) if (t.map && /^(paragraph|heading|list_item)_open$/.test(t.type)) t.attrSet("data-src", `${t.map[0]}:${t.map[1]}`)
})
// `![alt](path-or-url)` in replies: images and videos, drawn by Markdown below
md.use(mediaPlugin)

/** Longest cell (in characters) for a column to stay compact (no minimum width, no wrapping), or to count as prose. */
const NARROW_COLUMN = 12
const PROSE_COLUMN = 40

// Sizes columns by their longest cell: short values ("#", a status) stay compact, prose gets more room than
// names and labels. CSS turns these into minimum widths; past them, the table scrolls sideways.
md.core.ruler.push("table_columns", (state) => {
  const tokens = state.tokens
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].type !== "table_open") continue
    const cells: { token: (typeof tokens)[number]; col: number }[] = []
    const longest: number[] = []
    let col = -1
    let j = i + 1
    for (; j < tokens.length && tokens[j].type !== "table_close"; j++) {
      const t = tokens[j]
      if (t.type === "tr_open") col = -1
      else if (t.type === "th_open" || t.type === "td_open") {
        col++
        cells.push({ token: t, col })
        const text = tokens[j + 1]?.type === "inline" ? tokens[j + 1].content : ""
        longest[col] = Math.max(longest[col] ?? 0, [...text].length)
      }
    }
    for (const c of cells) {
      const len = longest[c.col] ?? 0
      if (len <= NARROW_COLUMN) c.token.attrJoin("class", "narrow")
      else if (len > PROSE_COLUMN) c.token.attrJoin("class", "prose")
    }
    i = j
  }
})

/** Rendered markdown by source: a streaming turn re-renders its last part only, and remounts render nothing. */
const htmlCache = new Map<string, string>()
const HTML_CACHE_MAX = 400
function renderMarkdown(text: string) {
  let html = htmlCache.get(text)
  if (html === undefined) {
    html = md.render(text)
    if (htmlCache.size >= HTML_CACHE_MAX) htmlCache.delete(htmlCache.keys().next().value!)
    htmlCache.set(text, html)
  }
  return html
}

const TOOL_ICONS: Record<string, string> = { running: "◌", background: "↗", done: "✓", error: "✕", stopped: "■" }
/** How a background shell or subagent ended → the tool row it's drawn as */
const NOTE_STATUS = { finished: "done", failed: "error", stopped: "stopped" } as const
/** What can be attached: images, and PDFs (models read both) */
const ATTACH_TYPES = /^(image\/(png|jpeg|gif|webp)|application\/pdf)$/
const MAX_IMAGES = 6
/** An attachment's placeholder, `[Image 1]` or `[PDF 2]` as in opencode's TUI */
const ATTACHMENT = /\[(?:Image|PDF) \d+\]/g

/** `@session[Title](id)`, what a dropped session pastes (sessionMention in src/shared/types.ts) */
const MENTION = /@session\[([^\]\n]*)\]\(((?:ses_|fx:)[^)\s]+)\)/g
/** A paste this long shows as one `[Pasted N lines]` token in the composer; ⌘V again pastes it in full. */
const LONG_PASTE_LINES = 5
const LONG_PASTE_CHARS = 800

const readImage = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result))
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })

/** Text with session mentions and attachment placeholders drawn as chips (sent messages, and ones waiting to steer). */
function withMentions(text: string): ReactNode[] {
  const out: ReactNode[] = []
  let last = 0
  const chips = new RegExp(`${MENTION.source}|${ATTACHMENT.source}`, "g")
  for (const m of text.matchAll(chips)) {
    if (m.index > last) out.push(text.slice(last, m.index))
    out.push(
      m[2] ? (
        <span key={m.index} className="chat-chip" title={m[2]}>
          <Icon name="link" />
          {m[1].trim() || m[2]}
        </span>
      ) : (
        <span key={m.index} className="chat-chip attachment">
          {m[0].slice(1, -1)}
        </span>
      ),
    )
    last = m.index + m[0].length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

export const ChatView = forwardRef<ChatHandle, Props>(function ChatView({ sessionID, session, archived, draft, mentions }, ref) {
  const [items, setItems] = useState<Map<string, ChatItem>>(new Map())
  const [cursor, setCursor] = useState<string | null>(null)
  const [pending, setPending] = useState<ChatPending[]>([])
  const [inbox, setInbox] = useState<ChatQueued[]>([])
  const [commands, setCommands] = useState<ChatCommand[]>([])
  /** Sent from here, shown right away until the inbox (or the message list) has them */
  const [sent, setSent] = useState<ChatQueued[]>([])
  const [loaded, setLoaded] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const list = useRef<HTMLDivElement>(null)
  const composer = useRef<ChatHandle>(null)
  /** The question on screen, while it waits: it takes the focus (and typing) instead of the locked composer */
  const ask = useRef<AskHandle | null>(null)
  /** What to do with the scroll position after the next render */
  const scroll = useRef<{ kind: "bottom" } | { kind: "keep"; fromBottom: number } | { kind: "follow" } | null>(null)

  useImperativeHandle(
    ref,
    () => ({
      focus: (key) => (ask.current ? ask.current.focus(key) : composer.current?.focus()),
      paste: (t) => composer.current?.paste(t),
    }),
    [],
  )

  useEffect(() => {
    let live = true
    setItems(new Map())
    setCursor(null)
    setPending([])
    setInbox([])
    setCommands([])
    setSent([])
    setLoaded(false)
    setError(null)
    let retry: ReturnType<typeof setTimeout> | undefined
    // Failing while opencode reconnects (it restarted, was replaced): try again until it's back.
    const open = (attempt: number) =>
      window.ctrl
        .chatOpen(sessionID)
        .then((page) => {
          if (!live) return
          scroll.current = { kind: "bottom" }
          setItems(new Map(page.items.map((i) => [i.id, i])))
          setCursor(page.cursor)
          setPending(page.pending)
          setInbox(page.inbox)
          setCommands(page.commands)
          setError(null)
          setLoaded(true)
        })
        .catch((err) => {
          if (!live) return
          setError(String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""))
          retry = setTimeout(() => open(attempt + 1), Math.min(1000 * 2 ** attempt, 10_000))
        })
    open(0)
    // Only the messages that changed come in: the others keep their object, so they don't re-render.
    const offUpdate = window.ctrl.onChatUpdate((id, next) => {
      if (id !== sessionID) return
      const el = list.current
      const nearBottom = !el || el.scrollHeight - el.scrollTop - el.clientHeight < 160
      if (nearBottom) scroll.current = { kind: "follow" }
      setItems((prev) => {
        const map = new Map(prev)
        for (const i of next) map.set(i.id, i)
        return map
      })
    })
    const offPending = window.ctrl.onChatPending((id, p) => id === sessionID && setPending(p))
    const offInbox = window.ctrl.onChatInbox((id, q) => id === sessionID && setInbox(q))
    requestAnimationFrame(() => (ask.current ? ask.current.focus() : composer.current?.focus()))
    return () => {
      live = false
      clearTimeout(retry)
      offUpdate()
      offPending()
      offInbox()
    }
  }, [sessionID])

  useEffect(() => () => void window.ctrl.chatClose(), [])

  useLayoutEffect(() => {
    const el = list.current
    const s = scroll.current
    if (!el || !s) return
    scroll.current = null
    if (s.kind === "keep") el.scrollTop = el.scrollHeight - s.fromBottom
    else el.scrollTop = el.scrollHeight
  })

  // The composer growing (or a question showing) shrinks the list: keep the bottom in view.
  useEffect(() => {
    const el = list.current
    if (!el) return
    let fromBottom = 0
    const onScroll = () => (fromBottom = el.scrollHeight - el.scrollTop - el.clientHeight)
    el.addEventListener("scroll", onScroll, { passive: true })
    let height = el.clientHeight
    const ro = new ResizeObserver(() => {
      if (el.clientHeight === height) return
      height = el.clientHeight
      el.scrollTop = el.scrollHeight - el.clientHeight - fromBottom
    })
    ro.observe(el)
    // An image or video whose size comes with loading (a URL) grows while you're at the bottom: stay there.
    const loaded = () => {
      if (fromBottom <= 2) requestAnimationFrame(() => (el.scrollTop = el.scrollHeight))
    }
    el.addEventListener("load", loaded, true)
    el.addEventListener("loadedmetadata", loaded, true)
    // A failed one becomes a placeholder of another height
    el.addEventListener("error", loaded, true)
    return () => {
      el.removeEventListener("scroll", onScroll)
      ro.disconnect()
      el.removeEventListener("load", loaded, true)
      el.removeEventListener("loadedmetadata", loaded, true)
      el.removeEventListener("error", loaded, true)
    }
  }, [])

  const loadMore = useCallback(async () => {
    if (!cursor || loadingMore) return
    setLoadingMore(true)
    try {
      const page = await window.ctrl.chatMore(sessionID, cursor)
      const el = list.current
      scroll.current = { kind: "keep", fromBottom: el ? el.scrollHeight - el.scrollTop : 0 }
      setItems((prev) => new Map([...page.items.map((i) => [i.id, i] as const), ...prev]))
      setCursor(page.cursor)
    } finally {
      setLoadingMore(false)
    }
  }, [cursor, loadingMore, sessionID])

  const submit = useCallback(
    (text: string, attachments: ChatAttachment[]) => {
      scroll.current = { kind: "bottom" }
      window.ctrl.chatSend(sessionID, text, attachments).then(
        (id) => id && setSent((prev) => [...prev, { id, text, images: attachments.filter((a) => a.uri.startsWith("data:image/")).length }]),
        (err) => setError(String(err?.message ?? err)),
      )
    },
    [sessionID],
  )
  const stop = useCallback(() => void window.ctrl.chatStop(sessionID), [sessionID])

  const quote = useRef<((text: string) => void) | null>(null)
  usePicker(list, quote)

  const sorted = useMemo(() => [...items.values()].sort((a, b) => a.time - b.time), [items])
  // Waiting to steer: in the inbox (or just sent), and not delivered into the conversation yet.
  const waiting = useMemo(() => {
    const ids = new Set(inbox.map((q) => q.id))
    return [...inbox, ...sent.filter((q) => !ids.has(q.id))].filter((q) => !items.has(q.id))
  }, [inbox, sent, items])
  const running = session?.status === "running"
  // The agent is blocked on the ask: a message typed now would only wait behind it, so answer it first.
  const locked = lockedPlaceholder(pending)
  // fx sessions made in a terminal: their transcript, no composer.
  const readOnly = !!session?.readOnly
  quote.current = archived || readOnly || locked ? null : (text) => composer.current?.quote?.(text)

  // Once the asks are answered, the caret goes back to the composer (unless it was moved somewhere else meanwhile).
  const wasLocked = useRef(!!locked)
  useEffect(() => {
    if (wasLocked.current && !locked) {
      const el = document.activeElement
      if (!el || el === document.body || el.closest(".chat-asks") || el.closest(".chat-composer")) composer.current?.focus()
    }
    wasLocked.current = !!locked
  }, [locked])

  return (
    <div className="chat-view">
      <div
        className="chat-list"
        ref={list}
        onClick={(e) => {
          const a = (e.target as HTMLElement).closest("a")
          if (!a?.href) return
          e.preventDefault()
          void window.ctrl.openExternal(a.href)
        }}
      >
        <div className="chat-column">
          <div className="chat-top">
            {error ? (
              <p className="chat-empty">{error}</p>
            ) : !loaded ? (
              <p className="chat-empty">Loading…</p>
            ) : cursor ? (
              <button className="btn chat-more" disabled={loadingMore} onClick={() => void loadMore()}>
                {loadingMore ? "Loading…" : "Load earlier messages"}
              </button>
            ) : !sorted.length ? (
              <p className="chat-empty">No messages yet</p>
            ) : null}
          </div>
          {sorted.map((i) => (
            <Message key={i.id} item={i} sessionID={sessionID} />
          ))}
        </div>
      </div>
      {!archived && readOnly && (
        <div className="chat-bottom">
          <div className="chat-column">
            <div className="chat-readonly" role="status">
              This session was made in a terminal, so it's read-only. Start a new session to go on.
            </div>
          </div>
        </div>
      )}
      {!archived && !readOnly && (
        <div
          className="chat-bottom"
          onKeyDown={(e) => {
            // In the locked composer (clicked into), keys go up to the question instead of nowhere.
            const typing = e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey
            if (!locked || !ask.current || !(e.target as HTMLElement).closest(".chat-composer")) return
            if (typing || e.key === "ArrowUp" || e.key === "ArrowDown") ask.current.focus(e.nativeEvent)
          }}
        >
          <div className="chat-column">
            {waiting.length > 0 && (
              <div className="chat-waiting">
                {waiting.map((q) => (
                  <div key={q.id} className="chat-msg user waiting">
                    <div className="chat-bubble">
                      {q.images > 0 && <span className="chat-waiting-photos">{q.images === 1 ? "1 photo" : `${q.images} photos`} · </span>}
                      {withMentions(q.text)}
                    </div>
                  </div>
                ))}
                <div className="chat-waiting-note">Steers the agent at its next step</div>
              </div>
            )}
            <PendingAsks sessionID={sessionID} pending={pending} handle={ask} />
            <Composer
              // One per session: each starts with its own draft, nothing carries over to the next.
              key={sessionID}
              ref={composer}
              draftID={sessionID}
              savedDraft={draft}
              placeholder={locked ?? (running ? "Steer the agent…" : "Message")}
              sendTitle={running ? "Steer (Enter)" : "Send (Enter)"}
              disabled={!!locked}
              onSubmit={submit}
              onStop={running ? stop : undefined}
              commands={commands}
              mentions={mentions && { ...mentions, sessionID, harness: session?.harness ?? harnessOf(sessionID) }}
            />
            <div className="chat-meta">
              <Stats sessionID={sessionID} running={running} activity={session?.activity} />
              <ModelButton sessionID={sessionID} harness={session?.harness ?? harnessOf(sessionID)} directory={session?.directory} onPicked={() => (ask.current ? ask.current.focus() : composer.current?.focus())} />
            </div>
          </div>
        </div>
      )}
    </div>
  )
})

/** How long ⌘ is held alone before the picker shows: ⌘ then a key is a shortcut, and shouldn't flash it. */
const PICK_DELAY = 150

/**
 * ⌘ over the messages: outlines the block under the pointer (pick.ts), ⌘-click copies it, ⇧⌘-click quotes it
 * in the composer through `quote` (null while the composer can't take it). Driven straight on the DOM, so
 * moving the pointer never re-renders the messages.
 */
function usePicker(list: RefObject<HTMLDivElement | null>, quote: RefObject<((text: string) => void) | null>) {
  useEffect(() => {
    const root = list.current
    if (!root) return
    let on = false
    let shift = false
    let hover: Element | null = null
    let pick: Pick | null = null
    let arm = 0
    const hint = () => (!quote.current ? "Click to copy" : shift ? "Click to ask about it" : "Click to copy · ⇧ to ask")
    const show = (next: Pick | null) => {
      if (pick && pick.el !== next?.el) {
        pick.el.classList.remove("pick-target")
        if (!pick.el.classList.contains("pick-copied")) delete pick.el.dataset.pickHint
      }
      pick = next
      if (pick) {
        pick.el.classList.add("pick-target")
        if (!pick.el.classList.contains("pick-copied")) pick.el.dataset.pickHint = hint()
      }
    }
    const start = () => {
      on = true
      root.classList.add("picking")
      show(pickAt(hover))
    }
    const stop = () => {
      clearTimeout(arm)
      on = false
      root.classList.remove("picking")
      show(null)
    }
    const rehint = () => pick && !pick.el.classList.contains("pick-copied") && (pick.el.dataset.pickHint = hint())
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Meta") {
        shift = e.shiftKey
        if (!on && !e.repeat && hover) {
          clearTimeout(arm)
          arm = window.setTimeout(start, PICK_DELAY)
        }
      } else if (e.key === "Shift") {
        shift = true
        rehint()
      } else stop()
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Meta" || !e.metaKey) stop()
      else if (e.key === "Shift") {
        shift = false
        rehint()
      }
    }
    const onMove = (e: MouseEvent) => {
      hover = e.target as Element
      shift = e.shiftKey
      if (!e.metaKey) return void (on && stop())
      if (!on) {
        clearTimeout(arm)
        on = true
        root.classList.add("picking")
      }
      show(pickAt(hover))
    }
    const onLeave = () => {
      hover = null
      if (on) show(null)
    }
    // ⇧-click would extend the text selection
    const onDown = (e: MouseEvent) => e.metaKey && pickAt(e.target) && e.preventDefault()
    const onClick = (e: MouseEvent) => {
      const p = e.metaKey ? pickAt(e.target) : null
      if (!p) return
      e.preventDefault()
      e.stopPropagation()
      if (e.shiftKey && quote.current) {
        stop()
        quote.current(p.quote)
        return
      }
      void navigator.clipboard.writeText(p.copy).then(() => {
        p.el.classList.add("pick-copied")
        p.el.dataset.pickHint = "Copied"
        clearTimeout(Number(p.el.dataset.pickTimer))
        p.el.dataset.pickTimer = String(
          window.setTimeout(() => {
            p.el.classList.remove("pick-copied")
            delete p.el.dataset.pickTimer
            if (pick?.el === p.el) p.el.dataset.pickHint = hint()
            else delete p.el.dataset.pickHint
          }, 1000),
        )
      })
    }
    window.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("keyup", onKeyUp, true)
    window.addEventListener("blur", stop)
    // A ⌘ keyup can go missing (a menu shortcut, the window losing focus mid-press): any event without ⌘ ends it.
    const check = (e: MouseEvent) => on && !e.metaKey && stop()
    window.addEventListener("mousemove", check, true)
    window.addEventListener("mousedown", check, true)
    document.addEventListener("visibilitychange", stop)
    root.addEventListener("mousemove", onMove)
    root.addEventListener("mouseleave", onLeave)
    root.addEventListener("mousedown", onDown, true)
    root.addEventListener("click", onClick, true)
    return () => {
      stop()
      window.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("keyup", onKeyUp, true)
      window.removeEventListener("blur", stop)
      window.removeEventListener("mousemove", check, true)
      window.removeEventListener("mousedown", check, true)
      document.removeEventListener("visibilitychange", stop)
      root.removeEventListener("mousemove", onMove)
      root.removeEventListener("mouseleave", onLeave)
      root.removeEventListener("mousedown", onDown, true)
      root.removeEventListener("click", onClick, true)
    }
  }, [])
}

/** No session on screen (the new-session screen): the composer alone, starting a new opencode session. */
export const ChatHome = forwardRef<ChatHandle, { draft?: string; onDraftUsed?(): void; mentions?: Omit<MentionSource, "sessionID" | "harness"> }>(function ChatHome(
  { draft, onDraftUsed, mentions },
  ref,
) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const composer = useRef<ChatHandle>(null)
  useImperativeHandle(ref, () => ({ focus: () => composer.current?.focus(), paste: (t) => composer.current?.paste(t) }), [])
  useEffect(() => {
    requestAnimationFrame(() => {
      if (draft) {
        composer.current?.paste(draft)
        onDraftUsed?.()
      } else composer.current?.focus()
    })
  }, [])
  return (
    <div className="chat-view chat-home">
      <div className="chat-home-center">
        <div className="chat-column">
          <h2 className="chat-home-title">What do you want to work on?</h2>
          <Composer
            ref={composer}
            placeholder="Start a new session…"
            sendTitle="Start (Enter)"
            disabled={busy}
            // New sessions from here start in opencode (chatNew).
            mentions={mentions && { ...mentions, sessionID: null, harness: "opencode" }}
            onSubmit={(text, attachments) => {
              setBusy(true)
              setError(null)
              window.ctrl.chatNew(text, attachments).catch((err) => {
                setBusy(false)
                setError(String(err?.message ?? err))
              })
            }}
          />
          {error && <p className="chat-home-error">{error}</p>}
        </div>
      </div>
    </div>
  )
})

type ComposerProps = {
  placeholder: string
  sendTitle: string
  disabled?: boolean
  onSubmit(text: string, attachments: ChatAttachment[]): void
  /** Set while a turn runs: the button stops it when nothing's typed, and so does Esc */
  onStop?(): void
  /** The session whose draft this is (src/renderer/drafts.ts): it starts with it and keeps it as you type */
  draftID?: string
  /** The draft main kept for it (AppState.drafts), when this run has none */
  savedDraft?: string
  /** `/` commands, listed above the box while what's typed is `/` and the start of one of their names */
  commands?: ChatCommand[]
  /** `@` mentions: typing `@` lists sessions and resources to reference, filtered as you type */
  mentions?: MentionSource
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
const lineCount = (s: string) => s.split("\n").length

/**
 * The message box. Long pastes and dropped sessions go in as short tokens (`[Pasted 12 lines]`, `@Title`),
 * highlighted by a backdrop drawn under the transparent textarea, and are swapped for what they stand for
 * when sent. Backspace removes a token whole; ⌘V again right after a long paste puts the full text in.
 * Pasted or dropped images and PDFs go in at the cursor as `[Image 1]` / `[PDF 1]`, like opencode's TUI:
 * they stay in the text so the agent sees where each one goes, and deleting one drops its attachment.
 * Its own component, so typing never re-renders the messages.
 */
const Composer = forwardRef<ChatHandle, ComposerProps>(function Composer(
  { placeholder, sendTitle, disabled, onSubmit, onStop, draftID, savedDraft, commands = [], mentions },
  ref,
) {
  /** Token label → the text it stands for */
  const tokens = useRef(new Map<string, string>())
  const addToken = (base: string, value: string) => {
    let label = base
    for (let n = 2; tokens.current.has(label) && tokens.current.get(label) !== value; n++) label = base.replace(/(\]?)$/, ` #${n}$1`)
    tokens.current.set(label, value)
    return label
  }

  /** Session mentions in `s` become `@Title` tokens. */
  const tokenize = (s: string) => s.replace(MENTION, (whole, title: string, id: string) => addToken(`@${title.trim() || id}`, whole))

  // The session's draft, read once: this run's (with its tokens and images), else the text main kept.
  const [initial] = useState(() => {
    const draft = draftID ? readDraft(draftID, savedDraft) : undefined
    if (!draft) return { text: "", attached: [] }
    tokens.current = new Map(draft.tokens)
    // Main keeps tokens expanded: mentions become chips again.
    return { text: draft.tokens.length ? draft.text : tokenize(draft.text), attached: draft.attached }
  })
  const [text, setText] = useState(initial.text)
  /** Everything attached to this draft. Only the ones whose placeholder is still in the text are sent. */
  const attached = useRef<{ label: string; uri: string }[]>(initial.attached)
  const input = useRef<HTMLTextAreaElement>(null)
  const backdrop = useRef<HTMLDivElement>(null)
  /** The last long paste, so the same ⌘V right after expands it */
  const lastPaste = useRef<{ label: string; text: string } | null>(null)

  /** Typed in through the editor, so ⌘Z undoes it and React's onChange sees it. */
  const insert = (s: string) => document.execCommand("insertText", false, s)

  /** The text with its tokens swapped for what they stand for: what's sent, and what main keeps as the draft. */
  const expand = (s: string) => {
    let out = s
    for (const [label, value] of tokens.current) if (s.includes(label)) out = out.split(label).join(value)
    return out
  }

  // Keeps the draft as you type (and clears it once sent); saved right away when the composer goes.
  const saved = useRef(initial.text)
  useEffect(() => {
    if (!draftID || text === saved.current) return
    saved.current = text
    writeDraft(draftID, { text, attached: attached.current.filter((a) => text.includes(a.label)), tokens: [...tokens.current] }, expand(text))
  }, [text, draftID])
  useEffect(() => (draftID ? () => flushDraft(draftID) : undefined), [draftID])

  useImperativeHandle(
    ref,
    () => ({
      focus: () => input.current?.focus(),
      paste: (t) => {
        const el = input.current
        if (!el) return
        el.focus()
        insert(tokenize(t))
      },
      quote: (t) => {
        const el = input.current
        if (!el || el.disabled) return
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
        insert(quoteInsert(el.value, tokenize(quoteBlock(t))))
        el.scrollTop = el.scrollHeight
      },
    }),
    [],
  )

  // Grow with its content, up to a third of the window.
  useLayoutEffect(() => {
    const el = input.current
    if (!el) return
    el.style.height = "auto"
    el.style.height = `${Math.min(el.scrollHeight, window.innerHeight / 3)}px`
    if (backdrop.current) backdrop.current.scrollTop = el.scrollTop
  }, [text])

  const attachments = attached.current.filter((a) => text.includes(a.label))

  /** Attaches the images and PDFs among `files`, their placeholders typed in at the cursor. */
  const attach = async (files: File[]) => {
    const picked = files.filter((f) => ATTACH_TYPES.test(f.type))
    const uris = await Promise.all(picked.map(readImage))
    const el = input.current
    if (!el || !uris.length) return
    const live = attached.current.filter((a) => el.value.includes(a.label))
    const added: string[] = []
    for (const uri of uris.slice(0, Math.max(0, MAX_IMAGES - live.length))) {
      const kind = uri.startsWith("data:application/pdf;") ? "PDF" : "Image"
      // The next number for its kind, so a placeholder never means two attachments.
      const n = Math.max(0, ...attached.current.map((a) => Number(a.label.match(new RegExp(`^\\[${kind} (\\d+)\\]$`))?.[1] ?? 0))) + 1
      const label = `[${kind} ${n}]`
      attached.current.push({ label, uri })
      added.push(label)
    }
    if (!added.length) return
    el.focus()
    const before = el.value.slice(0, el.selectionStart)
    insert(`${before && !/\s$/.test(before) ? " " : ""}${added.join(" ")} `)
  }

  /** Removes an attachment from the tray: its placeholder goes too (⌘Z brings both back). */
  const detach = (label: string) => {
    const el = input.current
    const at = el ? el.value.indexOf(label) : -1
    if (!el || at < 0) return
    el.focus()
    const end = at + label.length + (el.value[at + label.length] === " " ? 1 : 0)
    el.setSelectionRange(at, end)
    document.execCommand("delete")
  }

  const tokenLabels = [...tokens.current.keys()].filter((l) => text.includes(l))
  const labels = [...tokenLabels, ...attachments.map((a) => a.label)]
  const empty = !text.trim()

  // `/` and the start of a command's name, nothing else typed: the commands that match, until Esc.
  const [menuOff, setMenuOff] = useState<string | null>(null)
  const [picked, setPicked] = useState(0)
  const query = /^\/\S*$/.test(text) && text !== menuOff ? text.slice(1).toLowerCase() : null
  const matches = query === null ? [] : commands.filter((c) => c.name.toLowerCase().startsWith(query))

  // `@` and the start of a word at the caret: sessions and resources that match, until Esc.
  const [caret, setCaret] = useState<number | null>(null)
  const at = mentions && query === null && text !== menuOff ? mentionQuery(text, caret ?? text.length) : null
  const [resources, setResources] = useState<ResourceItem[]>([])
  const mentionOpen = at !== null
  useEffect(() => {
    if (!mentionOpen || !mentions) return
    let live = true
    // Read each time the menu opens, so links mentioned since show up.
    const { space, rest } = mentionScopes(mentions)
    void Promise.all([window.ctrl.listResources(space), window.ctrl.listResources(rest)]).then(
      ([a, b]) => live && setResources([...a, ...b]),
      () => {},
    )
    return () => {
      live = false
    }
  }, [mentionOpen])
  const mentionMatches = useMemo(
    () => (at && mentions ? mentionCandidates(at.query, mentions, resources) : []),
    [at?.query, mentions?.state, mentions?.sessionID, resources],
  )

  const menu = matches.length > 0 || mentionMatches.length > 0
  const count = matches.length || mentionMatches.length
  const pick = Math.min(picked, count - 1)
  useEffect(() => setPicked(0), [query, at?.query])

  /** Swaps the `@query` being typed for the picked session or resource, as a token. */
  const insertMention = (m: Mention) => {
    const el = input.current
    if (!el || !at) return
    el.focus()
    el.setSelectionRange(at.start, caret ?? el.value.length)
    insert(`${addToken(`@${m.label.replace(/\s+/g, " ").trim()}`, m.value)} `)
    if (m.kind === "session") void window.ctrl.sessionReferenced()
  }

  /** Runs a command from the menu: its name alone, sent like a message (main runs it instead). */
  const runCommand = (c: ChatCommand) => {
    if (c.args?.required) return completeCommand(c)
    onSubmit(`/${c.name}`, [])
    setText("")
  }
  /** Puts a command's name in the box, to type arguments after it. */
  const completeCommand = (c: ChatCommand) => {
    const el = input.current
    if (!el) return
    el.focus()
    el.setSelectionRange(0, el.value.length)
    insert(`/${c.name} `)
  }

  const submit = () => {
    if (empty || disabled) return
    let out = text
    for (const label of tokenLabels) out = out.split(label).join(tokens.current.get(label)!)
    onSubmit(
      out,
      attachments.map(({ uri, label }) => ({ uri, label })),
    )
    setText("")
    attached.current = []
    tokens.current.clear()
    lastPaste.current = null
  }

  /** The token that ends (backward) or starts (forward) at the cursor, as [start, end]. */
  const tokenAt = (pos: number, backward: boolean): [number, number] | null => {
    for (const label of labels) {
      const start = backward ? pos - label.length : pos
      if (start >= 0 && text.startsWith(label, start)) return [start, start + label.length]
    }
    return null
  }

  const marked = useMemo(() => {
    if (!labels.length) return null
    const re = new RegExp(labels.map(escapeRegExp).join("|"), "g")
    const out: ReactNode[] = []
    let last = 0
    for (const m of text.matchAll(re)) {
      out.push(text.slice(last, m.index))
      out.push(
        <mark key={m.index} className="chat-token">
          {m[0]}
        </mark>,
      )
      last = m.index + m[0].length
    }
    out.push(text.slice(last))
    return out
  }, [text, labels.join("\n")])

  return (
    <div className={`chat-composer${disabled ? " disabled" : ""}`}>
      {mentionMatches.length > 0 && (
        <div className="chat-commands chat-mentions" role="listbox">
          {mentionMatches.map((m, n) => (
            <div key={m.key} className="chat-mention-group">
              {(n === 0 || mentionMatches[n - 1].kind !== m.kind) && (
                <div className="chat-mention-section">{m.kind === "session" ? "Sessions" : "Resources"}</div>
              )}
              <button
                role="option"
                aria-selected={n === pick}
                className={`chat-command chat-mention${n === pick ? " active" : ""}`}
                title={m.kind === "resource" ? m.value : undefined}
                onMouseEnter={() => setPicked(n)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => insertMention(m)}
              >
                <span className="chat-mention-icon">{m.session ? <StatusIcon status={m.session.status} /> : <Icon name={m.icon ?? "link"} />}</span>
                <span className="chat-mention-label">{m.label}</span>
                {m.hint && <span className="chat-command-description">{m.hint}</span>}
              </button>
            </div>
          ))}
        </div>
      )}
      {matches.length > 0 && (
        <div className="chat-commands" role="listbox">
          {matches.map((c, n) => (
            <button
              key={c.name}
              role="option"
              aria-selected={n === pick}
              className={`chat-command${n === pick ? " active" : ""}`}
              onMouseEnter={() => setPicked(n)}
              // Keep the focus in the box.
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => !disabled && runCommand(c)}
            >
              <span className="chat-command-name">/{c.name}</span>
              <span className="chat-command-description">{c.args ? `${c.description} · ${c.args.hint}` : c.description}</span>
            </button>
          ))}
        </div>
      )}
      {attachments.length > 0 && (
        <div className="chat-tray">
          {attachments.map((a) => (
            <div key={a.label} className="chat-thumb" title={a.label}>
              {a.uri.startsWith("data:image/") ? <img src={a.uri} alt={a.label} /> : <div className="chat-thumb-file">PDF</div>}
              <span className="chat-thumb-label">{a.label.slice(1, -1)}</span>
              <button title="Remove" onClick={() => detach(a.label)}>
                ×
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="chat-composer-row">
        <div className="chat-input">
          {marked && (
            <div className="chat-input-backdrop" ref={backdrop} aria-hidden>
              {marked}
              {"\u200b"}
            </div>
          )}
          <textarea
            ref={input}
            rows={1}
            readOnly={disabled}
            value={text}
            placeholder={placeholder}
            onChange={(e) => {
              setText(e.target.value)
              setCaret(e.target.selectionStart)
            }}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
            onScroll={(e) => backdrop.current && (backdrop.current.scrollTop = e.currentTarget.scrollTop)}
            onKeyDown={(e) => {
              if (menu && !e.nativeEvent.isComposing) {
                if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                  e.preventDefault()
                  const step = e.key === "ArrowDown" ? 1 : -1
                  setPicked((pick + step + count) % count)
                  return
                }
                if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && mentionMatches.length)) {
                  e.preventDefault()
                  if (mentionMatches.length) insertMention(mentionMatches[pick])
                  else completeCommand(matches[pick])
                  return
                }
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault()
                  if (!disabled) runCommand(matches[pick])
                  return
                }
                if (e.key === "Escape") {
                  e.preventDefault()
                  setMenuOff(text)
                  return
                }
              }
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                submit()
                return
              }
              if (e.key === "Escape" && onStop) return onStop()
              const el = e.currentTarget
              if ((e.key === "Backspace" || e.key === "Delete") && el.selectionStart === el.selectionEnd && !e.metaKey && !e.altKey) {
                const range = tokenAt(el.selectionStart, e.key === "Backspace")
                if (!range) return
                e.preventDefault()
                el.setSelectionRange(range[0], range[1])
                document.execCommand("delete")
              }
            }}
            onPaste={(e) => {
              if (disabled) return
              const files = [...e.clipboardData.files]
              if (files.some((f) => ATTACH_TYPES.test(f.type))) {
                e.preventDefault()
                void attach(files)
                return
              }
              const pasted = e.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n")
              if (!pasted) return
              const el = e.currentTarget
              const prev = lastPaste.current
              const at = el.selectionStart
              // The same long paste again, right after its token: put the full text in its place.
              if (prev && prev.text === pasted && el.selectionEnd === at && text.slice(at - prev.label.length, at) === prev.label) {
                e.preventDefault()
                lastPaste.current = null
                el.setSelectionRange(at - prev.label.length, at)
                insert(pasted)
                return
              }
              lastPaste.current = null
              const lines = lineCount(pasted)
              if (lines >= LONG_PASTE_LINES || pasted.length >= LONG_PASTE_CHARS) {
                e.preventDefault()
                const label = addToken(lines > 1 ? `[Pasted ${lines} lines]` : `[Pasted ${pasted.length.toLocaleString()} characters]`, pasted)
                lastPaste.current = { label, text: pasted }
                insert(label)
                return
              }
              if (MENTION.test(pasted)) {
                MENTION.lastIndex = 0
                e.preventDefault()
                insert(tokenize(pasted))
              }
            }}
            onDrop={(e) => {
              if (disabled) return e.preventDefault()
              const files = [...e.dataTransfer.files]
              if (!files.some((f) => ATTACH_TYPES.test(f.type))) return
              e.preventDefault()
              void attach(files)
            }}
          />
        </div>
        {/* One button: stop while a turn runs and nothing's typed, send otherwise (typing steers). */}
        {onStop && empty ? (
          <button className="chat-action stop" title="Stop (Esc)" onClick={onStop}>
            <span className="chat-stop-icon" />
          </button>
        ) : (
          <button className="chat-action" title={sendTitle} disabled={empty || disabled} onClick={submit}>
            ↑
          </button>
        )}
      </div>
    </div>
  )
})

/**
 * A box showing its first 3 lines; click it to see everything, click again to fold it back. Clicks that
 * select text or follow a link don't toggle it.
 */
function Clamp({ className, children }: { className: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [overflows, setOverflows] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = box.current
    if (!el || open) return
    const check = () => setOverflows(el.scrollHeight > el.clientHeight + 1)
    check()
    // The box grows until it's clamped (streaming), and rewraps when the window resizes.
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [open])
  const foldable = overflows || open
  return (
    <div
      ref={box}
      className={`chat-clamp ${className}${open ? " open" : ""}${foldable ? " foldable" : ""}${overflows && !open ? " clipped" : ""}`}
      onClick={(e) => {
        if (!foldable || (e.target as HTMLElement).closest("a") || window.getSelection()?.toString()) return
        setOpen((o) => !o)
      }}
    >
      {children}
    </div>
  )
}

type MediaProps = { sessionID: string; media?: Record<string, MediaInfo> }

/** Rendered markdown, with its images and videos (src/shared/media.ts): local files come through ctrl-media:. */
function Markdown({ text, sessionID, media }: { text: string } & MediaProps) {
  const box = useRef<HTMLDivElement>(null)
  const html = renderMarkdown(text)
  useLayoutEffect(() => {
    if (box.current) markdownSource.set(box.current, text)
  }, [text])
  useLayoutEffect(() => {
    if (!box.current) return
    hydrateMedia(box.current, {
      url: (ref) => (/^https?:\/\//i.test(ref) ? ref : `ctrl-media://file/?s=${encodeURIComponent(sessionID)}&p=${encodeURIComponent(ref)}`),
      info: (ref) => media?.[ref],
      open: (ref) => void window.ctrl.openMedia(sessionID, ref),
    })
  }, [html, sessionID, media])
  return <div ref={box} className="chat-md" onClick={copyCode} dangerouslySetInnerHTML={{ __html: html }} />
}

/** A click on a code block's copy button: copies its code, and shows a check for a moment */
function copyCode(e: ReactMouseEvent) {
  const button = (e.target as HTMLElement).closest<HTMLButtonElement>(".chat-code-copy")
  const code = button?.parentElement?.querySelector("pre code")
  if (!button || !code) return
  // Not a click on the box around it (Clamp folds and unfolds)
  e.stopPropagation()
  void navigator.clipboard.writeText(code.textContent!.replace(/\n$/, "")).then(() => {
    button.classList.add("copied")
    button.title = "Copied"
    clearTimeout(Number(button.dataset.timer))
    button.dataset.timer = String(
      window.setTimeout(() => {
        button.classList.remove("copied")
        button.title = "Copy"
      }, 1500),
    )
  })
}

const TextPart = memo(function TextPart({ text, sessionID, media }: { text: string } & MediaProps) {
  return <Markdown text={text} sessionID={sessionID} media={media} />
})

function Thinking({ text, sessionID, media }: { text?: string } & MediaProps) {
  if (!text) return <div className="chat-thinking">Thought</div>
  return (
    <Clamp className="chat-thinking has-text">
      <div className="chat-thinking-label">Thought</div>
      <Markdown text={text} sessionID={sessionID} media={media} />
    </Clamp>
  )
}

const oneLine = (s: string) => s.trim().replace(/\s+/g, " ")

function Tool({ part }: { part: Extract<ChatPart, { type: "tool" }> }) {
  const head = (
    <>
      <span className="chat-tool-icon">{TOOL_ICONS[part.status]}</span>
      <span className="chat-tool-name">{part.name}</span>
      {part.status === "background" && <span className="chat-tool-tag">background</span>}
    </>
  )
  if (part.command) {
    // The summary is the command's description when it has one, else the command itself (shown below).
    const description = oneLine(part.command).startsWith(part.summary.replace(/…$/, "")) ? "" : part.summary
    return (
      <div className="chat-tool-block">
        <div className={`chat-tool ${part.status}`}>
          {head}
          {description && <span className="chat-tool-summary">{description}</span>}
        </div>
        <Clamp className="chat-cmd">{part.command}</Clamp>
      </div>
    )
  }
  return (
    <div className={`chat-tool ${part.status}`}>
      {head}
      {part.detail ? (
        <Clamp className="chat-tool-detail">{part.detail}</Clamp>
      ) : (
        <span className="chat-tool-summary">{part.summary}</span>
      )}
    </div>
  )
}

const SAMPLE: ChatItem[] = [
  { id: "u1", kind: "user", time: 0, text: "Why do the tests fail on CI but pass on my machine?" },
  {
    id: "a1",
    kind: "assistant",
    time: 0,
    live: false,
    parts: [
      { type: "reasoning" },
      { type: "tool", name: "bash", summary: "Run the tests", status: "done", command: "npm test" },
      { type: "tool", name: "read", summary: ".github/workflows/ci.yml", status: "done" },
      { type: "text", text: "CI runs **Node 20**, your machine runs Node 22. I pinned it in `.nvmrc` and the tests pass on both." },
    ],
  },
]

/** A made-up conversation drawn like a real one, for Settings → Appearance's preview. */
export function ChatSample() {
  return (
    <div className="chat-view" aria-hidden>
      <div className="chat-list">
        <div className="chat-column">
          {SAMPLE.map((i) => (
            <Message key={i.id} item={i} sessionID="" />
          ))}
        </div>
      </div>
      <div className="chat-bottom">
        <div className="chat-column">
          <div className="chat-composer">
            <div className="chat-composer-row">
              <div className="chat-input">
                <textarea rows={1} placeholder="Message" readOnly tabIndex={-1} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}

const Message = memo(function Message({ item, sessionID }: { item: ChatItem; sessionID: string }) {
  if (item.kind === "user") {
    return (
      <div className="chat-msg user">
        {!!item.images && (
          <div className="chat-photos">
            {Array.from({ length: item.images }, (_, n) => (
              <UserImage key={n} sessionID={sessionID} messageID={item.id} index={n} />
            ))}
          </div>
        )}
        {item.text.trim() && <div className="chat-bubble">{withMentions(item.text)}</div>}
      </div>
    )
  }
  if (item.kind === "note") {
    return (
      <div className="chat-msg note">
        <div className={`chat-tool ${NOTE_STATUS[item.outcome]}`}>
          <span className="chat-tool-icon">{TOOL_ICONS[NOTE_STATUS[item.outcome]]}</span>
          <span className="chat-tool-name">{item.source}</span>
          <span className="chat-tool-tag">background</span>
          <span className="chat-tool-summary">
            {item.outcome}
            {item.text && ` · ${item.text}`}
          </span>
        </div>
      </div>
    )
  }
  if (item.kind === "compaction") {
    const label =
      item.status === "running" ? "Compacting the conversation…" : item.status === "failed" ? `Compaction failed · ${item.error}` : "Conversation compacted"
    return (
      <div className={`chat-compaction ${item.status}`} title={item.reason === "auto" ? "The context was full" : "/compact"}>
        <span>{label}</span>
      </div>
    )
  }
  return (
    <div className="chat-msg assistant">
      {item.parts.map((p, n) =>
        p.type === "text" ? (
          <TextPart key={n} text={p.text} sessionID={sessionID} media={item.media} />
        ) : p.type === "reasoning" ? (
          <Thinking key={n} text={p.text} sessionID={sessionID} media={item.media} />
        ) : p.type === "question" ? (
          <AnsweredQuestion key={n} part={p} />
        ) : (
          <Tool key={n} part={p} />
        ),
      )}
      {item.error && <div className="chat-error">{item.error}</div>}
      {item.live && !item.parts.length && (
        <div className="chat-typing">
          <span />
          <span />
          <span />
        </div>
      )}
    </div>
  )
})

function UserImage({ sessionID, messageID, index }: { sessionID: string; messageID: string; index: number }) {
  const [src, setSrc] = useState<string | null>(null)
  useEffect(() => {
    let live = true
    void window.ctrl.chatImage(sessionID, messageID, index).then((s) => live && setSrc(s))
    return () => {
      live = false
    }
  }, [sessionID, messageID, index])
  return src ? <img src={src} alt="" /> : <div className="chat-photo-placeholder" />
}

function Permission({ sessionID, pending }: { sessionID: string; pending: Extract<ChatPending, { kind: "permission" }> }) {
  const reply = (decision: "once" | "always" | "reject") => void window.ctrl.chatReply(sessionID, pending.id, decision)
  return (
    <div className="chat-ask">
      <div className="chat-ask-detail">{pending.detail}</div>
      <div className="chat-ask-actions">
        <button className="btn primary" onClick={() => reply("once")}>
          Allow
        </button>
        <button className="btn" onClick={() => reply("always")}>
          Always
        </button>
        <button className="btn" onClick={() => reply("reject")}>
          Deny
        </button>
      </div>
    </div>
  )
}

/**
 * Pending asks, one on screen at a time with a pager: piled up, they'd push the conversation and the composer
 * out of the window. The others stay mounted (hidden) so a half-filled question keeps its answers.
 */
function PendingAsks({ sessionID, pending, handle }: { sessionID: string; pending: ChatPending[]; handle: RefObject<AskHandle | null> }) {
  const [current, setCurrent] = useState<{ id: string; index: number } | null>(null)
  // The one picked stays on screen while others come and go; once it's answered, the next one takes its place.
  let index = current ? pending.findIndex((p) => p.id === current.id) : 0
  if (index < 0) index = Math.min(current!.index, pending.length - 1)
  const go = (i: number) => setCurrent({ id: pending[i].id, index: i })
  if (!pending.length) return null
  return (
    <div className="chat-asks">
      {pending.length > 1 && (
        <div className="chat-asks-nav">
          <span className="chat-asks-count">
            {index + 1} of {pending.length} waiting
          </span>
          <button className="chat-asks-step" disabled={index === 0} onClick={() => go(index - 1)} title="Previous">
            ‹
          </button>
          <button className="chat-asks-step" disabled={index === pending.length - 1} onClick={() => go(index + 1)} title="Next">
            ›
          </button>
        </div>
      )}
      {pending.map((p, i) => (
        <div key={p.id} hidden={i !== index}>
          {p.kind === "permission" ? (
            <Permission sessionID={sessionID} pending={p} />
          ) : (
            <Question sessionID={sessionID} pending={p} active={i === index} handle={handle} />
          )}
        </div>
      ))}
    </div>
  )
}

const inlineMd = (text: string) => ({ __html: md.renderInline(text) })

/** A question the agent asked, once it's over: the form's review, frozen in the conversation. */
function AnsweredQuestion({ part }: { part: Extract<ChatPart, { type: "question" }> }) {
  const dismissed = part.status === "dismissed"
  return (
    <div className={`chat-ask question frozen${dismissed ? " dismissed" : ""}`}>
      <div className="chat-q-top">
        <span className="chat-q-badge">?</span>
        <span className="chat-q-title">{part.title}</span>
        <span className="chat-q-state">
          <Icon name={dismissed ? "close" : "check"} />
          {dismissed ? "Dismissed" : "Answered"}
        </span>
      </div>
      <div className="chat-q-review">
        {part.rows.map((r, i) => (
          <div key={i} className="chat-q-review-row">
            <span className="chat-q-review-q" dangerouslySetInnerHTML={inlineMd(r.question)} />
            <span className={`chat-q-review-a${r.answer ? "" : " unset"}`}>{r.answer ?? (dismissed ? "—" : "Skipped")}</span>
          </div>
        ))}
      </div>
    </div>
  )
}

/** A typed answer's box grows with what's typed, up to its max-height (then it scrolls). */
function fitHeight(el: HTMLTextAreaElement | null) {
  if (!el) return
  el.style.height = "auto"
  el.style.height = `${el.scrollHeight + 2}px`
}

/** Takes focus for the form unless the user is in the middle of typing something else. */
const typingElsewhere = () => {
  const el = document.activeElement as HTMLElement | null
  if (!el || el === document.body) return false
  if (el.closest(".chat-ask")) return false
  // The composer locks while an ask waits: a draft left in it isn't typing.
  if ((el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) && el.readOnly) return false
  const text = el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement ? el.value : el.isContentEditable ? el.innerText : ""
  return !!text.trim()
}

/**
 * An opencode question form, one question at a time like the TUI (and the phone), ending on a review step.
 * Keyboard: ↑/↓ move, space picks (or ticks), ↵ picks and goes on, ←/→ previous / next question, 1-9 pick,
 * ⌘↵ goes on from anywhere, esc asks to dismiss (↵ dismisses, esc keeps it).
 */
function Question({
  sessionID,
  pending,
  active,
  handle,
}: {
  sessionID: string
  pending: Extract<ChatPending, { kind: "question" }>
  active: boolean
  handle: RefObject<AskHandle | null>
}) {
  const [answers, setAnswers] = useState<FormAnswer>(() => initialAnswers(pending.fields))
  const [own, setOwn] = useState<Record<string, string>>({})
  const [step, setStep] = useState(0)
  /** Furthest step seen: the dots jump back to any of them */
  const [reached, setReached] = useState(0)
  const [dir, setDir] = useState<"fwd" | "back">("fwd")
  const [sent, setSent] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Asking "Dismiss this question?" before throwing the answers away */
  const [confirming, setConfirming] = useState(false)
  const card = useRef<HTMLDivElement>(null)
  const typed = useRef<HTMLTextAreaElement>(null)
  const typeKey = useRef<((key: string, consume: () => void) => boolean) | null>(null)
  const steps = pending.fields.filter((f) => fieldShown(f, answers))
  const multiStep = steps.length > 1
  const review = multiStep && step >= steps.length

  // Dimmed with a spinner while it's on its way; once answered, the chat shows it as a frozen card (AnsweredQuestion).
  // A failure brings it back.
  const send = (answer: FormAnswer | null) => {
    setSent(true)
    setConfirming(false)
    setError(null)
    window.ctrl.chatAnswer(sessionID, pending.id, answer).catch((err) => {
      setSent(false)
      setError(String(err?.message ?? err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ""))
    })
  }
  const finish = (from = answers) => {
    const answer: FormAnswer = {}
    for (const f of pending.fields.filter((x) => fieldShown(x, from))) if (hasValue(from[f.key])) answer[f.key] = from[f.key]
    send(answer)
  }
  const go = (n: number) => {
    setDir(n < step ? "back" : "fwd")
    setStep(n)
    setReached((r) => Math.max(r, n))
  }
  const blocked = review ? steps.some((f) => missing(f, answers)) : !!steps[step] && missing(steps[step], answers)
  const next = () => {
    if (blocked) return
    if (step < steps.length - 1 || (multiStep && !review)) go(step + 1)
    else finish()
  }
  /** On from this step with these answers (just picked, so not in state yet): the next question, the review or Submit. */
  const advance = (from: FormAnswer) => {
    const list = pending.fields.filter((x) => fieldShown(x, from))
    if (step < list.length - 1 || (list.length > 1 && step < list.length)) go(step + 1)
    else finish(from)
  }
  const dismiss = () => send(null)
  const keep = () => {
    setConfirming(false)
    requestAnimationFrame(() => card.current?.querySelector<HTMLElement>(".chat-q-option.on, .chat-q-option, .chat-q-text, .chat-q-review-row")?.focus())
  }

  /** The selected option (else the first, else the text box, else the button): where keys work right away. */
  const focusForm = () => {
    const el = card.current
    const target =
      el?.querySelector<HTMLElement>(".chat-q-option.on, .chat-q-review-row.missing") ??
      el?.querySelector<HTMLElement>(".chat-q-option, .chat-q-text") ??
      el?.querySelector<HTMLElement>(".chat-ask-actions .primary")
    target?.focus({ preventScroll: true })
  }

  // It takes focus on each step.
  useEffect(() => {
    if (!active || sent || typingElsewhere()) return
    focusForm()
    fitHeight(typed.current)
  }, [active, step, review])

  // While it's the one on screen, the chat sends the focus (and keys typed from outside) here, not to the locked composer.
  useEffect(() => {
    if (!active || sent) return
    const mine: AskHandle = {
      focus: (e) => {
        if (card.current?.contains(document.activeElement)) return
        if (e && !confirming) {
          const box = card.current?.querySelector<HTMLElement>(".chat-q-text")
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "v" && box) return box.focus()
          if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey && typeKey.current?.(e.key, () => e.preventDefault())) return
        }
        focusForm()
      },
    }
    handle.current = mine
    return () => {
      if (handle.current === mine) handle.current = null
    }
  })

  useEffect(() => {
    if (!confirming || !card.current) return
    // A tall card scrolls in itself: bring the question into view.
    card.current.scrollTop = card.current.scrollHeight
    card.current.querySelector<HTMLElement>(".chat-q-confirm .danger")?.focus({ preventScroll: true })
  }, [confirming])

  const f = review ? undefined : steps[Math.min(step, steps.length - 1)]
  if (!review && !f) return null
  const multi = f?.type === "multiselect"
  const picks = f ? formPicks(f) : []
  const ownAllowed = !!f && canType(f, picks)
  const last = step >= steps.length - 1 && !multiStep
  const empty = !f || !hasValue(answers[f.key])
  const set = (v: FormAnswer[string]) => f && setAnswers((a) => ({ ...a, [f.key]: v }))

  /** click / a number key: pick and go on; space: pick (or tick) and stay; enter: pick and go on right away. */
  const pick = (o: (typeof picks)[number], how: "click" | "space" | "enter" = "click") => {
    if (!f) return
    if (multi && how === "enter") return next()
    if (multi) {
      const v = o.value as string
      // From the latest answers: two quick keys in a row both count.
      setAnswers((a) => {
        const prev = Array.isArray(a[f.key]) ? (a[f.key] as string[]) : []
        return { ...a, [f.key]: prev.includes(v) ? prev.filter((x) => x !== v) : [...prev, v] }
      })
      return
    }
    const from = { ...answers, [f.key]: o.value }
    setAnswers(from)
    setOwn((x) => ({ ...x, [f.key]: "" }))
    if (how === "enter") setTimeout(() => advance(from), 120)
    else if (how === "click" && !last) setTimeout(() => go(step + 1), 180)
  }

  const onKeyDown = (e: ReactKeyboardEvent) => {
    const t = e.target as HTMLElement
    const inText = t instanceof HTMLTextAreaElement || t instanceof HTMLInputElement
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey
    const handled = () => {
      e.preventDefault()
      e.stopPropagation()
    }
    if (confirming) {
      if (e.key === "Enter") return handled(), dismiss()
      if (e.key === "Escape") return handled(), keep()
      return
    }
    // esc in the text box only leaves it (back to the options); anywhere else it asks to dismiss.
    if (e.key === "Escape" && inText && picks.length) {
      handled()
      const options = card.current?.querySelectorAll<HTMLElement>(".chat-q-option")
      ;(card.current?.querySelector<HTMLElement>(".chat-q-option.on") ?? options?.[options.length - 1])?.focus()
      return
    }
    if (e.key === "Escape") return handled(), setConfirming(true)
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return handled(), next()
    if (inText) {
      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) return handled(), next()
      // ↑ from the start of the box goes back up to the options.
      if (e.key === "ArrowUp" && (t as HTMLTextAreaElement).selectionStart === 0 && picks.length) {
        handled()
        card.current?.querySelector<HTMLElement>(".chat-q-option:last-of-type")?.focus()
      }
      return
    }
    const rows = [...(card.current?.querySelectorAll<HTMLElement>(".chat-q-option, .chat-q-text, .chat-q-review-row") ?? [])]
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && plain && rows.length) {
      handled()
      const at = rows.indexOf(t)
      const to = at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))
      rows[to].focus()
      return
    }
    // ←/→: the previous / next question (→ skips one that isn't required, and stops at the review).
    if (e.key === "ArrowLeft" && plain && step > 0) return handled(), go(review ? steps.length - 1 : step - 1)
    if (e.key === "ArrowRight" && plain && multiStep && !review) {
      handled()
      if (!blocked) go(step + 1)
      return
    }
    const option = t.closest<HTMLElement>(".chat-q-option")
    if ((e.key === "Enter" || e.key === " ") && plain && option) return handled(), pick(picks[Number(option.dataset.index)], e.key === " " ? "space" : "enter")
    if (e.key === "Enter" && plain && t === card.current) return handled(), next()
    // Characters stay in the form (not off to the locked composer): a number picks, anything else is a typed answer.
    if (plain && e.key.length === 1) {
      e.stopPropagation()
      if (!onChar(e.key, handled)) e.preventDefault()
    }
  }

  /** 1-9 pick (on the review: back to that question), the number after the options goes to the text box, and any
   * other character starts a typed answer (the box takes focus before the key lands, so it lands there). */
  const onChar = (key: string, consume: () => void) => {
    const n = /^[1-9]$/.test(key) ? Number(key) - 1 : -1
    const box = card.current?.querySelector<HTMLElement>(".chat-q-text")
    if (n >= 0 && review && steps[n]) return consume(), go(n), true
    if (n >= 0 && picks[n]) {
      consume()
      pick(picks[n])
      card.current?.querySelectorAll<HTMLElement>(".chat-q-option")[n]?.focus()
      return true
    }
    if (n >= 0 && n === picks.length && ownAllowed && box) return consume(), box.focus(), true
    if (box && key !== " ") return box.focus(), true
    return false
  }
  typeKey.current = sent || confirming ? null : onChar

  const heading = review ? "Review your answers" : f!.title || pending.title
  const label = multiStep ? pending.title : heading !== pending.title ? pending.title : "Question"

  return (
    <div ref={card} tabIndex={-1} className={`chat-ask question${sent ? " sent" : ""}`} onKeyDown={onKeyDown}>
      <div className="chat-q-top">
        <span className="chat-q-badge">?</span>
        <span className="chat-q-title">{label}</span>
        {multiStep && (
          <span className="chat-q-dots">
            {steps.map((s, i) => (
              <button
                key={s.key}
                tabIndex={-1}
                title={s.title || s.key}
                disabled={i > reached}
                className={`chat-q-dot${i === step ? " current" : ""}${hasValue(answers[s.key]) ? " done" : ""}`}
                onClick={() => go(i)}
              />
            ))}
          </span>
        )}
        <button className="chat-q-dismiss" tabIndex={-1} title="Dismiss (esc)" onClick={() => setConfirming(true)}>
          <Icon name="close" />
        </button>
      </div>
      {error && <div className="chat-q-error">Couldn't send: {error}</div>}
      <div key={review ? "review" : step} className={`chat-q-body ${dir}`}>
        <div className="chat-q-heading" dangerouslySetInnerHTML={inlineMd(heading)} />
        {review ? (
          <div className="chat-q-review">
            {steps.map((s, i) => {
              const answer = answerLabel(s, answers[s.key])
              const lacking = missing(s, answers)
              return (
                <button key={s.key} className={`chat-q-review-row${lacking ? " missing" : ""}`} onClick={() => go(i)}>
                  <span className="chat-q-review-q" dangerouslySetInnerHTML={inlineMd(s.title || s.key)} />
                  <span className={`chat-q-review-a${answer ? "" : " unset"}`}>{answer ?? (lacking ? "Required" : "Skipped")}</span>
                  <Icon name="pencil" />
                </button>
              )
            })}
          </div>
        ) : (
          <QuestionStep
            f={f!}
            answers={answers}
            own={own}
            picks={picks}
            typed={typed}
            last={last}
            onPick={(o) => pick(o)}
            onType={(v) => {
              const field = f!
              setOwn((x) => ({ ...x, [field.key]: v }))
              if (field.type === "number" || field.type === "integer") set(v === "" ? "" : Number(v))
              else if (multi) {
                const picked = (Array.isArray(answers[field.key]) ? (answers[field.key] as string[]) : []).filter((x) =>
                  field.options?.some((o) => o.value === x),
                )
                set(v.trim() ? [...picked, v.trim()] : picked)
              } else set(v)
            }}
          />
        )}
      </div>
      {confirming ? (
        <div className="chat-q-foot chat-q-confirm">
          <span className="chat-q-confirm-text">Dismiss this question? The agent won't get an answer.</span>
          <div className="chat-ask-actions">
            <button className="btn" onClick={keep}>
              Keep
            </button>
            <button className="btn danger" onClick={dismiss}>
              Dismiss
            </button>
          </div>
        </div>
      ) : (
      <div className="chat-q-foot">
        <div className="chat-ask-actions">
          {step > 0 && (
            <button className="btn" onClick={() => go(review ? steps.length - 1 : step - 1)}>
              Back
            </button>
          )}
          <button className="btn primary" disabled={blocked || sent} onClick={next}>
            {sent && <span className="chat-q-spinner" />}
            {sent ? "Sending" : review || last ? "Submit" : empty && !f?.required ? "Skip" : "Next"}
          </button>
        </div>
      </div>
      )}
    </div>
  )
}

/** One question's choices and typed answer. */
function QuestionStep({
  f,
  answers,
  own,
  picks,
  typed,
  last,
  onPick,
  onType,
}: {
  f: FormField
  answers: FormAnswer
  own: Record<string, string>
  picks: ReturnType<typeof formPicks>
  typed: RefObject<HTMLTextAreaElement | null>
  last: boolean
  onPick(o: ReturnType<typeof formPicks>[number]): void
  onType(v: string): void
}) {
  const multi = f.type === "multiselect"
  const numeric = f.type === "number" || f.type === "integer"
  const ownAllowed = canType(f, picks)
  // Its number comes after the options' (it focuses the box), when there are options to come after.
  const ownKey = picks.length > 0 && picks.length < 9 ? picks.length + 1 : null
  const value = own[f.key] ?? (!picks.length && answers[f.key] !== undefined ? String(answers[f.key]) : "")
  const placeholder = f.placeholder ?? (picks.length ? "Type your own answer…" : "Your answer")
  return (
    <>
      {f.description && <div className="chat-q-help chat-md" dangerouslySetInnerHTML={{ __html: md.render(f.description) }} />}
      {multi && <div className="chat-q-help">Pick any</div>}
      {picks.length > 0 && (
        <div className={`chat-q-options${multi ? " multi" : ""}`} role={multi ? "group" : "radiogroup"}>
          {picks.map((o, i) => {
            const cur = answers[f.key]
            const on = multi ? Array.isArray(cur) && cur.includes(o.value as string) : cur === o.value
            return (
              <button
                key={String(o.value)}
                data-index={i}
                role={multi ? "checkbox" : "radio"}
                aria-checked={on}
                className={`chat-q-option${on ? " on" : ""}`}
                // ↵ is the form's (it can go on), so this is a click or space.
                onClick={() => onPick(o)}
              >
                <span className="chat-q-mark" />
                <span className="chat-q-text-col">
                  <span className="chat-q-label" dangerouslySetInnerHTML={inlineMd(o.label)} />
                  {o.description && <span className="chat-q-desc" dangerouslySetInnerHTML={inlineMd(o.description)} />}
                </span>
                {i < 9 && <kbd className="chat-q-key">{i + 1}</kbd>}
              </button>
            )
          })}
        </div>
      )}
      {f.type === "external" && f.url && (
        <button className="btn" onClick={() => void window.ctrl.openExternal(f.url!)}>
          Open link
        </button>
      )}
      {ownAllowed &&
        (numeric ? (
          <input
            className="chat-q-input chat-q-text"
            type="number"
            placeholder={placeholder}
            value={value}
            onChange={(e) => onType(e.target.value)}
          />
        ) : (
          <div className={`chat-q-own${ownKey ? " keyed" : ""}`}>
            <textarea
              ref={typed}
              rows={1}
              className="chat-q-input chat-q-text"
              placeholder={placeholder}
              enterKeyHint={last ? "send" : "next"}
              value={value}
              onChange={(e) => {
                onType(e.target.value)
                fitHeight(e.target)
              }}
            />
            {ownKey && <kbd className="chat-q-key">{ownKey}</kbd>}
          </div>
        ))}
    </>
  )
}

/** The composer's model: the session's own, switched for its next turns (the TUI follows). */
function ModelButton({ sessionID, harness, directory, onPicked }: { sessionID: string; harness: Harness; directory?: string; onPicked(): void }) {
  const [model, setModel] = useState<ModelRef | null>(null)
  const [choices, setChoices] = useState<ModelChoices | null>(null)
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    let live = true
    const load = () => void window.ctrl.chatModel(sessionID).then((m) => live && setModel(m), () => {})
    setModel(null)
    load()
    const off = window.ctrl.onChatModelChanged((id) => id === sessionID && load())
    return () => {
      live = false
      off()
    }
  }, [sessionID])

  useEffect(() => {
    let live = true
    const load = () => void window.ctrl.listModels(harness, directory).then((c) => live && setChoices(c), () => {})
    load()
    // Adding, renaming or removing an AI Gateway key, or refreshing its models, changes the list.
    let seen = ""
    const off = window.ctrl.onState(({ gateway: g }) => {
      const sig = `${g.enabled}|${g.keys.map((k) => `${k.id}:${k.label}`)}|${g.keysInOpencode}|${g.models.refreshedAt}|${JSON.stringify(g.models.counts)}`
      if (seen && sig !== seen) load()
      seen = sig
    })
    return () => {
      live = false
      off()
    }
  }, [harness, directory])

  const { favorites } = useFavorites()
  const [flash, setFlash] = useState(0)
  const pick = (ref: ModelRef, keepOpen?: boolean) => {
    setModel(ref)
    void window.ctrl.chatSetModel(sessionID, ref)
    if (keepOpen) return
    setOpen(false)
    onPicked()
  }

  // ⇧⌘/ moves to the next favorite this session's key has, ⌘/ opens the menu (Settings → Shortcuts).
  const latest = useRef({ model, choices, favorites, pick })
  latest.current = { model, choices, favorites, pick }
  useEffect(
    () =>
      window.ctrl.onShortcut((name) => {
        const { model, choices, favorites, pick } = latest.current
        if (!choices || !trigger.current?.offsetParent) return
        if (name === "model-menu") setOpen((o) => !o)
        if (name !== "next-favorite-model") return
        const next = nextFavorite(model, favorites, choices)
        if (!next) return setOpen(true)
        pick(next)
        setFlash((n) => n + 1)
      }),
    [],
  )
  useEffect(() => window.ctrl.onUiModelMenu((o) => latest.current.choices && trigger.current?.offsetParent && setOpen(o)), [])

  return (
    <>
      <button
        ref={trigger}
        key={flash}
        className={`chat-model${open ? " open" : ""}${flash ? " flash" : ""}`}
        disabled={!choices}
        title="Model for the next messages"
        onClick={() => setOpen((o) => !o)}
      >
        <span className="chat-model-name">{(model && modelLabel(model, choices)) || "Model"}</span>
        <Icon name="chevron-down" />
      </button>
      {open && choices && trigger.current && (
        <ModelPopover
          anchor={trigger.current}
          align="right"
          choices={choices}
          value={model}
          onPick={pick}
          onClose={() => {
            setOpen(false)
            onPicked()
          }}
        />
      )}
    </>
  )
}

const money = (usd: number) => (usd < 0.01 && usd > 0 ? "<$0.01" : `$${usd.toFixed(2)}`)
const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n))

/** Last stats per session, so coming back to one (or the view remounting) shows them right away. */
const statsCache = new Map<string, ChatStats>()
/** While a turn runs, spend and context are re-read this often (each step of a turn adds to them). */
const STATS_RUNNING_MS = 15_000

/**
 * Spend and context used, under the composer. Read on open, when a turn ends, when the model changes and every
 * STATS_RUNNING_MS while one runs. A failed read keeps what's shown.
 */
/** `text` once it has lasted `ms`, gone at once: a shell that runs for a moment doesn't flash by. */
function useSettled(text: string, ms: number) {
  const [shown, setShown] = useState(text)
  const showing = useRef(!!text)
  useEffect(() => {
    if (!text || showing.current) {
      showing.current = !!text
      setShown(text)
      return
    }
    const timer = setTimeout(() => {
      showing.current = true
      setShown(text)
    }, ms)
    return () => clearTimeout(timer)
  }, [text, ms])
  return shown
}

const WORK_KINDS = [
  { kind: "subagent", icon: "subagent", stop: "Stop this subagent" },
  { kind: "shell", icon: "terminal", stop: "Kill this shell" },
] as const

/**
 * The subagents and the shells the session still has running, each with its icon ("1 subagent", "2 shells").
 * Click one for its list, each row with a stop button, for harnesses that can list them.
 */
function Work({ sessionID, activity }: { sessionID: string; activity?: SessionActivity }) {
  const count = (n: number | undefined, word: string) => (n ? `${n} ${word}${n === 1 ? "" : "s"}` : "")
  const labels = {
    subagent: useSettled(count(activity?.subagents, "subagent"), 1000),
    shell: useSettled(count(activity?.shells, "shell"), 1000),
  }
  const any = !!(labels.subagent || labels.shell)
  const [list, setList] = useState<RunningWork[] | null>(null)
  const [open, setOpen] = useState<RunningWork["kind"] | null>(null)
  const root = useRef<HTMLSpanElement>(null)

  // The counts changed (something started or ended), or a list opens: read it again.
  useEffect(() => {
    if (!any) {
      setList(null)
      setOpen(null)
      return
    }
    let live = true
    void window.ctrl.chatWork(sessionID).then(
      (l) => live && setList(l),
      () => {},
    )
    return () => {
      live = false
    }
  }, [sessionID, labels.subagent, labels.shell, open])

  useEffect(() => {
    if (!open) return
    const down = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(null)
    document.addEventListener("mousedown", down)
    window.addEventListener("blur", () => setOpen(null), { once: true })
    return () => document.removeEventListener("mousedown", down)
  }, [open])

  if (!any) return null
  const stop = (w: RunningWork) => {
    setList((l) => l && l.filter((x) => x.id !== w.id))
    void window.ctrl.chatStopWork(sessionID, w.id).catch(() => {})
  }
  return (
    <span
      className="chat-work-all"
      ref={root}
      onKeyDown={(e) => {
        if (!open || e.key !== "Escape") return
        e.stopPropagation()
        setOpen(null)
      }}
    >
      {WORK_KINDS.map((k) => {
        const label = labels[k.kind]
        if (!label) return null
        const content = (
          <>
            <Icon name={k.icon} />
            {label}
          </>
        )
        const title = `${k.kind === "shell" ? "Shells" : "Subagents"} this session still has running`
        if (!list)
          return (
            <span key={k.kind} className="chat-work" title={title}>
              {content}
            </span>
          )
        const rows = open === k.kind ? list.filter((w) => w.kind === k.kind) : []
        return (
          <span key={k.kind} className="chat-work-wrap">
            <button
              className={`chat-work button${open === k.kind ? " open" : ""}`}
              title={title}
              onClick={() => setOpen((o) => (o === k.kind ? null : k.kind))}
            >
              {content}
            </button>
            {rows.length > 0 && (
              <div className="chat-work-menu">
                {rows.map((w) => (
                  <div key={w.id} className={`chat-work-row ${w.kind}`} title={w.title}>
                    <Icon name={k.icon} />
                    <span className="chat-work-title">{w.title || w.kind}</span>
                    <span className="chat-work-age">{age(w.started)}</span>
                    <button className="chat-work-stop" title={k.stop} onClick={() => stop(w)}>
                      <Icon name="close" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </span>
        )
      })}
    </span>
  )
}

function Stats({ sessionID, running, activity }: { sessionID: string; running: boolean; activity?: SessionActivity }) {
  const [stats, setStats] = useState<ChatStats | null>(() => statsCache.get(sessionID) ?? null)
  // After spend and context, so they don't move when it comes and goes.
  const working = <Work sessionID={sessionID} activity={activity} />
  useEffect(() => {
    let live = true
    setStats(statsCache.get(sessionID) ?? null)
    const load = () =>
      void window.ctrl.chatStats(sessionID).then(
        (s) => {
          statsCache.set(sessionID, s)
          if (live) setStats(s)
        },
        () => {},
      )
    load()
    const timer = running ? setInterval(load, STATS_RUNNING_MS) : undefined
    const off = window.ctrl.onChatModelChanged((id) => id === sessionID && load())
    return () => {
      live = false
      clearInterval(timer)
      off()
    }
  }, [sessionID, running])
  if (!stats) return <span className="chat-stats">{working}</span>
  const ctx = stats.context
  const pct = ctx?.limit ? Math.min(100, Math.round((ctx.used / ctx.limit) * 100)) : null
  return (
    <span className="chat-stats">
      <span title="Spent in this session">{money(stats.cost)}</span>
      {ctx && (
        <span
          className={pct !== null && pct >= 80 ? "warn" : ""}
          title={`Context: ${ctx.used.toLocaleString()}${ctx.limit ? ` of ${ctx.limit.toLocaleString()}` : ""} tokens`}
        >
          {pct !== null ? `${pct}% context` : `${tokens(ctx.used)} tokens`}
        </span>
      )}
      {working}
    </span>
  )
}

/** The model's variants, in a small menu that opens upward (the composer sits at the bottom). */
