import { useEffect, useRef, useState } from "react"
import type { Harness, SessionItem } from "../shared/types"
import { Icon } from "./icons"

export const SESSION_DRAG = "application/x-ctrl-session"
/** A row of the resources panel, carrying `ResourceDrag` as JSON. */
export const RESOURCE_DRAG = "application/x-ctrl-resource"

/** What a resource row pastes when dropped: its link, or a mention for a referenced session. */
export type ResourceDrag = { text: string; session: boolean }

type Dragging = "session" | "resource" | "files"

function parseResourceDrag(raw: string): ResourceDrag | null {
  try {
    const r = JSON.parse(raw) as ResourceDrag
    return typeof r.text === "string" && r.text ? { text: r.text, session: !!r.session } : null
  } catch {
    return null
  }
}

/**
 * `@session[Title](id)`, which the agent reads with `ctrl session read <id>` (the ctrl skill and instruction), for either kind of
 * session (`ses_…` or `fx:…`). fx reads a leading "@" as a file attachment, so it gets `session[Title](id)`.
 */
export function sessionMention(s: Pick<SessionItem, "id" | "title">, target: Harness) {
  const title = s.title.replace(/[[\]()\n\r]/g, " ").replace(/\s+/g, " ").trim()
  return `${target === "fx" ? "" : "@"}session[${title}](${s.id})`
}

/** Backslash-escape like Terminal.app does when you drop a file on it. */
const escapePath = (path: string) => path.replace(/([\s\\'"()[\]{}$`!&*?;<>|#~])/g, "\\$1")

const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types.includes("Files")

/**
 * Drop zone over the session on screen (a chat, or an fx terminal), shown while a session is dragged
 * from the sidebar, a resource from the resources panel, or files from Finder. Dropping pastes a session
 * mention, the resource's link or the file paths into its prompt.
 */
export function ReferenceDrop(props: {
  sessions: SessionItem[]
  currentSessionID: string | null
  /** Harness of the terminal on screen, which decides the mention's format */
  target: Harness
  onReference(text: string, kind: "session" | "link" | "files"): void
}) {
  const [dragging, setDragging] = useState<Dragging | null>(null)
  const [over, setOver] = useState(false)
  // Drags from outside the window never fire dragstart/dragend, so count enter/leave instead.
  const depth = useRef(0)

  useEffect(() => {
    const reset = () => {
      depth.current = 0
      setDragging(null)
      setOver(false)
    }
    const start = (e: DragEvent) => {
      const types = e.dataTransfer?.types ?? []
      // Referenced sessions in the resources panel paste a mention, so they get the session card.
      const resource = types.includes(RESOURCE_DRAG) ? parseResourceDrag(e.dataTransfer!.getData(RESOURCE_DRAG)) : null
      setDragging(types.includes(SESSION_DRAG) || resource?.session ? "session" : resource ? "resource" : null)
    }
    const enter = (e: DragEvent) => {
      if (!hasFiles(e)) return
      depth.current++
      setDragging("files")
    }
    const leave = (e: DragEvent) => {
      if (hasFiles(e) && --depth.current <= 0) reset()
    }
    // Outside the drop zone (which stops propagation): refuse the drop, otherwise Chromium
    // navigates the window to file://… and will-navigate opens the file externally.
    const dragover = (e: DragEvent) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.dataTransfer!.dropEffect = "none"
    }
    const drop = (e: DragEvent) => {
      if (hasFiles(e)) e.preventDefault()
      reset()
    }
    document.addEventListener("dragstart", start)
    document.addEventListener("dragenter", enter)
    document.addEventListener("dragleave", leave)
    document.addEventListener("dragover", dragover)
    document.addEventListener("dragend", reset)
    document.addEventListener("drop", drop)
    return () => {
      document.removeEventListener("dragstart", start)
      document.removeEventListener("dragenter", enter)
      document.removeEventListener("dragleave", leave)
      document.removeEventListener("dragover", dragover)
      document.removeEventListener("dragend", reset)
      document.removeEventListener("drop", drop)
    }
  }, [])

  if (!dragging) return null
  return (
    <div
      className={`reference-drop ${over ? "over" : ""}`}
      onDragOver={(e) => {
        e.preventDefault()
        e.stopPropagation()
        e.dataTransfer.dropEffect = "copy"
        if (!over) setOver(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        if (dragging === "files") {
          const paths = [...e.dataTransfer.files].map((f) => window.ctrl.pathForFile(f)).filter(Boolean)
          if (paths.length) props.onReference(paths.map(escapePath).join(" "), "files")
          return
        }
        const resource = parseResourceDrag(e.dataTransfer.getData(RESOURCE_DRAG))
        if (resource) return props.onReference(resource.text, resource.session ? "session" : "link")
        const id = e.dataTransfer.getData(SESSION_DRAG)
        const session = props.sessions.find((s) => s.id === id)
        if (session && id !== props.currentSessionID) props.onReference(sessionMention(session, props.target), "session")
      }}
    >
      <div className="reference-card">
        <Icon name={dragging === "files" ? "doc" : "link"} />
        {dragging === "files" ? (
          <div>
            <div className="reference-title">Add to prompt</div>
            <div className="reference-desc">Pastes the file paths into the prompt</div>
          </div>
        ) : dragging === "resource" ? (
          <div>
            <div className="reference-title">Add to prompt</div>
            <div className="reference-desc">Pastes the link into the prompt</div>
          </div>
        ) : (
          <div>
            <div className="reference-title">Reference in this session</div>
            <div className="reference-desc">Adds a session mention so the agent can read its context</div>
          </div>
        )}
      </div>
    </div>
  )
}
