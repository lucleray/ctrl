import { useEffect, useState } from "react"
import { sameFavorite, type FavoriteModel } from "../shared/types"

let current: FavoriteModel[] = []
const listeners = new Set<(f: FavoriteModel[]) => void>()
let subscribed = false

function subscribe() {
  if (subscribed) return
  subscribed = true
  const set = (f: FavoriteModel[] | undefined) => {
    current = f ?? []
    for (const l of listeners) l(current)
  }
  void window.ctrl.getState().then((s) => set(s.settings.favoriteModels))
  window.ctrl.onState((s) => s.settings.favoriteModels !== current && set(s.settings.favoriteModels))
}

/** Settings → favoriteModels, live, with a toggle that stars or unstars one model + variant. */
export function useFavorites() {
  const [favorites, setFavorites] = useState(current)
  useEffect(() => {
    subscribe()
    setFavorites(current)
    listeners.add(setFavorites)
    return () => void listeners.delete(setFavorites)
  }, [])
  const toggle = (f: FavoriteModel) => {
    const next = current.some((x) => sameFavorite(x, f)) ? current.filter((x) => !sameFavorite(x, f)) : [...current, f.variant ? f : { id: f.id }]
    current = next
    for (const l of listeners) l(next)
    void window.ctrl.setSettings({ favoriteModels: next })
  }
  return { favorites, toggle, has: (f: FavoriteModel) => favorites.some((x) => sameFavorite(x, f)) }
}
