import { forwardRef, memo, useEffect, useImperativeHandle, useRef } from "react"
import { Terminal } from "@xterm/xterm"
import { FitAddon } from "@xterm/addon-fit"
import { WebglAddon } from "@xterm/addon-webgl"
import { UnicodeGraphemesAddon } from "@xterm/addon-unicode-graphemes"
import { WebLinksAddon } from "@xterm/addon-web-links"
import type { TermInfo } from "../shared/types"
import { onLinkHover, onLinkLeave, resolveLink } from "./wrapped-links" // wrapped-links

/** fx picks fx-light or fx-dark from the background it reads back (OSC 11), so these decide its look. */
const PALETTES: Record<"light" | "dark", Record<string, string>> = {
  light: { background: "#ffffff", foreground: "#1f1f1f", cursor: "#1f1f1f", selectionBackground: "#cfe0fc" },
  dark: { background: "#1c1c1b", foreground: "#e9e9e7", cursor: "#e9e9e7", selectionBackground: "#3a4a63" },
}

const palette = (dark: boolean) => PALETTES[dark ? "dark" : "light"]

// xterm.js doesn't encode these the way native macOS terminals do, so translate
// them into sequences fx understands.
function translateKey(e: KeyboardEvent): string | null {
  const mods = (e.shiftKey ? "s" : "") + (e.ctrlKey ? "c" : "") + (e.altKey ? "a" : "") + (e.metaKey ? "m" : "")
  switch (`${mods}:${e.key}`) {
    case "s:Enter":
      return "\x1b[13;2u" // CSI-u shift+return → newline
    case "m:ArrowLeft":
      return "\x01" // ctrl+a → line start
    case "m:ArrowRight":
      return "\x05" // ctrl+e → line end
    case "m:Backspace":
      return "\x15" // ctrl+u → delete to line start
    default:
      return null
  }
}

// The TUI owns plain clicks (it tracks the mouse), so links open on ⌘-click like
// iTerm and VS Code.
const openLink = (event: MouseEvent, uri: string) => {
  if (!event.metaKey) return
  event.preventDefault()
  void window.ctrl.openExternal(uri)
}

type Chunk = { data: string; end: number }
type Pane = { term: Terminal; write(data: string, end: number): void }

/** Live terminals by id, so one IPC listener can route output to each. */
const panes = new Map<string, Pane>()
/** Output for terminals whose pane isn't attached yet. */
const early = new Map<string, Chunk[]>()

window.ctrl.onPtyData((termID, data, end) => {
  const pane = panes.get(termID)
  if (pane) return pane.write(data, end)
  const queue = early.get(termID) ?? []
  queue.push({ data, end })
  early.set(termID, queue)
  // Not ours (yet): don't hold onto unbounded output for a pane that may never mount.
  if (queue.length > 2000) queue.shift()
})

window.ctrl.onPtyReset((termID) => panes.get(termID)?.term.reset())

// SGR mouse reports: wheel buttons are 64-67 (plus modifier bits), 32 marks motion.
const MOUSE_REPORT = /\x1b\[<(\d+);\d+;\d+[Mm]/g
/** A locked (archived) terminal still scrolls, but takes no keys, clicks or pastes. */
const onlyWheel = (data: string) => data.replace(MOUSE_REPORT, (seq, b) => ((Number(b) & 96) === 64 ? "" : seq)) === ""

export type TerminalHandle = {
  focus(): void
  /** Bracketed paste into the terminal on screen, so it's inserted as text (no submit, no @file search) */
  paste(text: string): void
}

type Props = {
  terms: TermInfo[]
  activeID: string | null
  dark: boolean
  fontSize: number
  /** Terminals showing one of these sessions are read-only until it's unarchived */
  archived: Record<string, number>
  /** A chat view covers it: it keeps running but never takes focus */
  concealed?: boolean
}

/**
 * One xterm per fx process run as a terminal, stacked; only the active one is visible.
 * They all keep the same size, so switching never reflows.
 */
export const TerminalStack = forwardRef<TerminalHandle, Props>(function TerminalStack(
  { terms, activeID, dark, fontSize, archived, concealed = false },
  ref,
) {
  const activeRef = useRef(activeID)
  activeRef.current = activeID
  const concealedRef = useRef(concealed)
  concealedRef.current = concealed
  const isLocked = (t: TermInfo) => !!(t.sessionID && archived[t.sessionID])
  const lockedIDs = useRef(new Set<string>())
  lockedIDs.current = new Set(terms.filter(isLocked).map((t) => t.id))

  useImperativeHandle(
    ref,
    () => ({
      focus: () => (activeRef.current && !concealedRef.current ? panes.get(activeRef.current)?.term.focus() : undefined),
      paste: (text) => {
        const id = activeRef.current
        if (!id || lockedIDs.current.has(id)) return
        window.ctrl.ptyWrite(id, `\x1b[200~${text}\x1b[201~`)
        panes.get(id)?.term.focus()
      },
    }),
    [],
  )

  useEffect(() => {
    if (activeID && !concealed) requestAnimationFrame(() => panes.get(activeID)?.term.focus())
  }, [activeID, concealed])

  const active = terms.find((t) => t.id === activeID)
  return (
    <div className={`terminal-stack${concealed ? " concealed" : ""}`} style={{ background: palette(dark).background }}>
      {terms.filter((t) => t.view !== "chat").map((t) => (
        <TermPane
          key={t.id}
          id={t.id}
          active={t.id === activeID}
          dark={dark}
          fontSize={fontSize}
          locked={isLocked(t)}
        />
      ))}
      {!active && <EmptyState />}
    </div>
  )
})

const TermPane = memo(function TermPane({
  id,
  active,
  dark,
  fontSize,
  locked,
}: {
  id: string
  active: boolean
  dark: boolean
  fontSize: number
  /** Archived session on screen: scrolling only, other input is dropped */
  locked: boolean
}) {
  const el = useRef<HTMLDivElement>(null)
  const termRef = useRef<Terminal>(null)
  const fitRef = useRef<FitAddon>(null)
  const initial = useRef({ dark, fontSize })
  const theme = useRef(palette(dark))
  theme.current = palette(dark)
  const lockedRef = useRef(locked)
  lockedRef.current = locked

  useEffect(() => {
    const t = new Terminal({
      fontFamily: '"SF Mono", Menlo, Monaco, monospace',
      fontSize: initial.current.fontSize,
      lineHeight: 1.15,
      allowProposedApi: true,
      macOptionIsMeta: true,
      cursorBlink: true,
      // fx renders inline and leaves the transcript in scrollback.
      scrollback: 10_000,
      theme: theme.current,
      // OSC 8 hyperlinks (e.g. markdown links the TUI renders)
      linkHandler: { activate: openLink, allowNonHttpProtocols: true },
    })
    termRef.current = t
    const fit = new FitAddon()
    fitRef.current = fit
    t.loadAddon(fit)
    // Joins ZWJ emoji (🏄‍♂️), flags and accents into one cell group, so widths match what's drawn.
    t.loadAddon(new UnicodeGraphemesAddon())
    // Bare URLs in the output
    t.loadAddon(
      new WebLinksAddon(
        (event, uri) => {
          if (!event.metaKey) return
          event.preventDefault()
          void resolveLink(uri).then(window.ctrl.openExternal) // wrapped-links (was: openLink)
        },
        { hover: (_e, uri, range) => onLinkHover(t, uri, range), leave: onLinkLeave }, // wrapped-links
      ),
    )
    t.attachCustomKeyEventHandler((e) => {
      const seq = translateKey(e)
      if (!seq) return true
      // Swallow keydown/keypress/keyup so xterm doesn't also send its own encoding.
      if (e.type === "keydown" && !lockedRef.current) window.ctrl.ptyWrite(id, seq)
      e.preventDefault()
      return false
    })
    t.open(el.current!)
    try {
      t.loadAddon(new WebglAddon())
    } catch {}
    fit.fit()

    // Chunks before the backlog arrives are queued; afterwards, skip what the backlog already holds.
    let attached = false
    let end = 0
    const write = (data: string, chunkEnd: number) => {
      if (!attached) {
        const queue = early.get(id) ?? []
        queue.push({ data, end: chunkEnd })
        early.set(id, queue)
        return
      }
      if (chunkEnd <= end) return
      t.write(chunkEnd - data.length < end ? data.slice(data.length - (chunkEnd - end)) : data)
      end = chunkEnd
    }
    panes.set(id, { term: t, write })
    void window.ctrl.ptyAttach(id).then((backlog) => {
      t.write(backlog.data)
      attached = true
      end = backlog.end
      const queued = early.get(id) ?? []
      early.delete(id)
      for (const c of queued) write(c.data, c.end)
    })

    // Debug hook for CTRL_EVAL test runs
    ;(window as unknown as { __terms: Map<string, Pane> }).__terms = panes

    const input = t.onData((d) => {
      if (!lockedRef.current || onlyWheel(d)) window.ctrl.ptyWrite(id, d)
    })
    const resize = t.onResize(({ cols, rows }) => window.ctrl.ptyResize(cols, rows))
    window.ctrl.ptyResize(t.cols, t.rows)

    let raf = 0
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => fit.fit())
    })
    ro.observe(el.current!)

    return () => {
      ro.disconnect()
      cancelAnimationFrame(raf)
      panes.delete(id)
      early.delete(id)
      input.dispose()
      resize.dispose()
      t.dispose()
    }
  }, [id])

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = theme.current
  }, [dark])

  useEffect(() => {
    const t = termRef.current
    if (!t || t.options.fontSize === fontSize) return
    t.options.fontSize = fontSize
    // New cell size → new cols/rows; onResize forwards them to the ptys.
    fitRef.current?.fit()
  }, [fontSize])

  useEffect(() => {
    // Hidden panes keep their size, but refit when shown in case the window changed meanwhile.
    if (active) requestAnimationFrame(() => fitRef.current?.fit())
  }, [active])

  return (
    <div className={`terminal-pane ${active ? "active" : ""}`} style={{ background: theme.current.background }}>
      <div className="terminal" ref={el} />
    </div>
  )
})

function EmptyState() {
  return (
    <div className="terminal-empty">
      <div className="terminal-empty-logo">ctrl</div>
      <div>Pick a session, or start a new one with ⌘N</div>
    </div>
  )
}
