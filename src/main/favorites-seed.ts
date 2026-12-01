import type { FavoriteModel, ModelRef } from "../shared/types"

/**
 * Favorites to start with, from the models sessions use: the 3 model + variant pairs the most sessions are on,
 * each used by at least 2 of them. None when nothing is used twice.
 */
export function topFavorites(models: (ModelRef | undefined)[], max = 3, min = 2): FavoriteModel[] {
  const counts = new Map<string, { favorite: FavoriteModel; n: number }>()
  for (const m of models) {
    if (!m?.id) continue
    // opencode reports "default" for a session that never picked a variant.
    const variant = m.variant && m.variant !== "default" ? m.variant : undefined
    const key = `${m.id}#${variant ?? ""}`
    const entry = counts.get(key) ?? { favorite: { id: m.id, ...(variant ? { variant } : {}) }, n: 0 }
    entry.n++
    counts.set(key, entry)
  }
  return [...counts.values()]
    .filter((e) => e.n >= min)
    .sort((a, b) => b.n - a.n)
    .slice(0, max)
    .map((e) => e.favorite)
}
