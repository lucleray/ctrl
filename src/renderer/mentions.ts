import { resourceType } from "../shared/adapters"
import type { AppState, Harness, ResourceItem, SessionItem } from "../shared/types"
import { shortPath } from "./format"
import { sessionMention } from "./ReferenceDrop"

/** What the composer's `@` menu picks from: the app's sessions and spaces, and the session the composer is in. */
export type MentionSource = {
  state: Pick<AppState, "sessions" | "spaces" | "assignments" | "archived">
  /** The session the composer sends to (left out of the list), null on the new-session screen */
  sessionID: string | null
  /** Who reads the mention, which decides a session mention's format (sessionMention) */
  harness: Harness
}

export type Mention = {
  key: string
  kind: "session" | "resource"
  label: string
  /** Shown muted after the label: the space or folder, the resource's subtitle */
  hint?: string
  /** Icon name (resources) */
  icon?: string
  /** The session, for its status icon */
  session?: SessionItem
  /** What the token stands for in the sent message: a session mention, a link, a path */
  value: string
}

const SESSION_LIMIT = 5
const RESOURCE_LIMIT = 5

/** `@` and what follows it up to the caret, when it starts a word: the mention being typed. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const m = /(^|\s)@([^\s@]*)$/.exec(text.slice(0, caret))
  if (!m) return null
  return { start: caret - m[2].length - 1, query: m[2] }
}

function matches(query: string, ...fields: (string | undefined)[]) {
  const hay = fields.filter(Boolean).join(" ").toLowerCase()
  return query
    .toLowerCase()
    .split(/[\s]+/)
    .filter(Boolean)
    .every((token) => hay.includes(token))
}

/** The session IDs whose resources the menu lists: the composer's space first, then every other open session. */
export function mentionScopes(source: MentionSource): { space: string[]; rest: string[] } {
  const { state, sessionID } = source
  const spaceID = sessionID ? state.assignments[sessionID] : undefined
  const open = state.sessions.filter((s) => !state.archived[s.id]).map((s) => s.id)
  const space = sessionID ? (spaceID ? open.filter((id) => state.assignments[id] === spaceID) : [sessionID]) : []
  if (sessionID && !space.includes(sessionID)) space.push(sessionID)
  const inSpace = new Set(space)
  return { space, rest: open.filter((id) => !inSpace.has(id)) }
}

/**
 * Sessions and resources matching what's typed after `@`. Sessions most recent first (archived ones only when
 * searched for, last); resources of the composer's space first, then the others, most recently mentioned first.
 */
export function mentionCandidates(query: string, source: MentionSource, resources: ResourceItem[]): Mention[] {
  const { state, sessionID, harness } = source
  const spaceName = new Map(state.spaces.map((s) => [s.id, s.name]))
  const sessions = state.sessions
    .filter((s) => s.id !== sessionID && (query || !state.archived[s.id]))
    .filter((s) => !query || matches(query, s.title, spaceName.get(state.assignments[s.id]), shortPath(s.directory)))
    .sort((a, b) => Number(!!state.archived[a.id]) - Number(!!state.archived[b.id]))
    .slice(0, SESSION_LIMIT)
    .map(
      (s): Mention => ({
        key: `s:${s.id}`,
        kind: "session",
        label: s.title,
        hint: state.archived[s.id] ? "Archived" : (spaceName.get(state.assignments[s.id]) ?? shortPath(s.directory).split("/").pop()),
        session: s,
        value: sessionMention(s, harness),
      }),
    )

  const out: Mention[] = []
  const seen = new Set<string>()
  for (const r of resources) {
    // Sessions are listed above, from the live list.
    if (r.type === "session" || seen.has(r.id)) continue
    seen.add(r.id)
    const type = resourceType(r.type)
    const meta = r.meta?.missing ? undefined : r.meta
    const parsed = type?.describe(r.data) ?? { title: r.url }
    const label = meta?.title ?? parsed.title
    const hint = meta?.subtitle ?? parsed.subtitle
    const value = r.type === "worktree" ? r.data.path : r.url
    if (query && !matches(query, label, hint, value)) continue
    out.push({ key: `r:${r.id}`, kind: "resource", label, hint, icon: type?.icon ?? "link", value })
    if (out.length >= RESOURCE_LIMIT) break
  }
  return [...sessions, ...out]
}
