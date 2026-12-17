import type { Harness, ModelRef, SessionItem } from "../shared/types"

/**
 * New sessions the harness hasn't written anywhere yet. fx only writes a session at its first prompt (it has an
 * id from `session/new`, but nothing on disk), while opencode creates one right away. ctrl keeps a record of
 * each new session until its harness lists it, so a new session shows in the sidebar ("New session") whatever
 * the harness, keeps its space, parent and draft, and survives switching away and ctrl restarting, with or
 * without a process behind it.
 */
export type Unstarted = {
  harness: Harness
  directory: string
  created: number
  /** Model picked when it was created, used again when it has to be started anew (its space's instructions are read then) */
  model?: ModelRef
}

/**
 * The harnesses' sessions plus the unstarted ones none of them lists yet (unsorted). `started`: the unstarted
 * sessions the harness now has for good (their record can go). A session the harness lists but hasn't started
 * (fx shows an empty session while its process holds it) keeps its record, so it's still listed once that
 * process is gone.
 */
export function withUnstarted(
  listed: SessionItem[],
  unstarted: Record<string, Unstarted>,
  opts: { title(id: string): string | undefined; started(id: string): boolean },
): { sessions: SessionItem[]; started: string[] } {
  const ids = new Set(listed.map((s) => s.id))
  const extra: SessionItem[] = []
  const started: string[] = []
  for (const [id, u] of Object.entries(unstarted)) {
    if (ids.has(id)) {
      if (opts.started(id)) started.push(id)
      continue
    }
    extra.push({
      id,
      harness: u.harness,
      title: opts.title(id) ?? "New session",
      directory: u.directory,
      updated: u.created,
      status: "idle",
    })
  }
  return { sessions: extra.length ? [...listed, ...extra] : listed, started }
}
