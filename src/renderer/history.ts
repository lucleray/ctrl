/** What's on screen, as the back/forward buttons see it. A new chat screen isn't one: it becomes a session. */
export type Page = { kind: "session"; id: string } | { kind: "space"; id: string } | { kind: "settings" }

export type History = { pages: Page[]; index: number }

export const HISTORY_LIMIT = 20

export const EMPTY_HISTORY: History = { pages: [], index: -1 }

export const samePage = (a: Page | null | undefined, b: Page | null | undefined): boolean =>
  !!a && !!b && a.kind === b.kind && (a.kind === "settings" || a.id === (b as { id: string }).id)

/** A page was opened: it drops what was ahead (like a browser) and keeps the last HISTORY_LIMIT. */
export function visit(h: History, page: Page): History {
  if (samePage(h.pages[h.index], page)) return h
  const pages = [...h.pages.slice(0, h.index + 1), page].slice(-HISTORY_LIMIT)
  return { pages, index: pages.length - 1 }
}

/** One step back (-1) or forward (1), over pages that can't be opened anymore. Null when there's none. */
export function step(h: History, dir: -1 | 1, usable: (p: Page) => boolean = () => true): History | null {
  for (let i = h.index + dir; i >= 0 && i < h.pages.length; i += dir) {
    if (usable(h.pages[i]) && !samePage(h.pages[i], h.pages[h.index])) return { ...h, index: i }
  }
  return null
}
