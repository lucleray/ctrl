import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import type { FavoriteModel, ModelChoices, ModelOption, ModelRef } from "../shared/types"
import { useFavorites } from "./favorites"
import { Icon } from "./icons"

export const keyOf = (m: ModelRef) => `${m.providerID}::${m.id}`

type Props = {
  choices: ModelChoices | null
  error?: string
  value: ModelRef | null
  onChange(model: ModelRef): void
  /** Off: the picker is greyed out and shows `fallback`, what applies instead */
  enabled: boolean
  fallback: { label: string; detail: string }
}

type Row =
  | { kind: "heading"; key: string; label: string }
  | { kind: "model"; key: string; model: ModelOption }
  /** model: where it resolves for the current key; unset when that key doesn't have it. n: its ⌘ number */
  | { kind: "favorite"; key: string; favorite: FavoriteModel; model?: ModelOption; n: number }

/** "Opus 5.5 · fast": a favorite's label. */
export const favoriteLabel = (f: FavoriteModel, name: string) => (f.variant ? `${name} · ${f.variant}` : name)

/** The model + variant a favorite stands for in `models`: the one of `preferProvider` if it has it. */
export function resolveFavorite(f: FavoriteModel, models: ModelOption[], preferProvider?: string): ModelOption | undefined {
  const all = models.filter((m) => m.id === f.id)
  return all.find((m) => m.providerID === preferProvider) ?? all[0]
}

/** The ref to switch to for a picked model: an explicit variant (favorites), else the current one when it has it. */
export function nextRef(m: ModelRef, current: ModelRef | null, choices: ModelChoices, exact?: boolean): ModelRef {
  const next = choices.models.find((x) => keyOf(x) === keyOf(m))
  const want = exact ? m.variant : current?.variant
  const variant = want && next?.variants.includes(want) ? want : undefined
  return { providerID: m.providerID, id: m.id, ...(variant ? { variant } : {}) }
}

/** The same model and variant through another key; null when that key doesn't list the model. */
export function onKey(value: ModelRef, providerID: string, choices: ModelChoices): ModelRef | null {
  const m = choices.models.find((x) => x.providerID === providerID && x.id === value.id)
  return m ? nextRef({ providerID, id: m.id }, value, choices) : null
}

/** The key a session's model goes through, when models come per AI Gateway key and there's more than one. */
export function currentKey(value: ModelRef | null, choices: ModelChoices | null) {
  if (!choices?.byKey || choices.providers.length < 2) return null
  return choices.providers.find((p) => p.id === value?.providerID) ?? choices.providers[0]
}

const VENDORS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  google: "Google",
  xai: "xAI",
  meta: "Meta",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  alibaba: "Alibaba",
  moonshotai: "Moonshot AI",
  zai: "Z.ai",
  vmc: "Your team's virtual models",
  private: "Your team's private models",
  router: "Routers",
}
const vendorName = (v: string) => VENDORS[v] ?? v.charAt(0).toUpperCase() + v.slice(1)

export function ModelPicker({ choices, error, value, onChange, enabled, fallback }: Props) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const current = value && choices?.models.find((m) => keyOf(m) === keyOf(value))
  const key = currentKey(value, choices)
  const [scope, setScope] = useState<string | null>(null)

  return (
    <>
      <button
        ref={trigger}
        className={`model-trigger ${open ? "open" : ""}`}
        disabled={!enabled || !choices}
        onClick={() => setOpen((o) => !o)}
      >
        <span className="model-trigger-text">
          {!choices ? (
            <span className="model-trigger-name muted">{error ? "Couldn't load models" : "Loading models…"}</span>
          ) : enabled && value ? (
            <>
              <span className="model-trigger-name">{current?.name ?? value.id}</span>
              <span className="model-trigger-provider">{current ? current.providerName : `${value.providerID} · unavailable`}</span>
            </>
          ) : (
            <>
              <span className="model-trigger-name">{enabled ? "Choose a model…" : fallback.label}</span>
              <span className="model-trigger-provider">{enabled ? "Pick one from the list" : fallback.detail}</span>
            </>
          )}
        </span>
        <Icon name="chevron-down" />
      </button>
      {open && enabled && choices && (
        <ModelPopover
          anchor={trigger.current!}
          choices={choices}
          value={value}
          scope={scope}
          onPick={(m, exact) => {
            setOpen(false)
            setScope(null)
            onChange(nextRef(m, value, choices, exact))
            trigger.current?.focus()
          }}
          onClose={() => {
            setOpen(false)
            setScope(null)
            trigger.current?.focus()
          }}
        />
      )}
      {enabled && value && key && choices && (
        <div className="model-variant">
          <span className="model-variant-label">Key</span>
          <div className="segmented">
            {choices.providers.map((p) => (
              <button
                key={p.id}
                className={p.id === key.id ? "on" : ""}
                onClick={() => {
                  const next = onKey(value, p.id, choices)
                  if (next) return onChange(next)
                  // That key doesn't list this model: pick one of its own.
                  setScope(p.id)
                  setOpen(true)
                }}
              >
                {p.name}
              </button>
            ))}
          </div>
        </div>
      )}
      {enabled && value && current && current.variants.length > 0 && (
        <div className="model-variant">
          <span className="model-variant-label">Variant</span>
          <div className="segmented">
            {[undefined, ...current.variants].map((v) => (
              <button
                key={v ?? ""}
                className={(value.variant ?? undefined) === v ? "on" : ""}
                title={v ? undefined : "The model's default variant"}
                onClick={() => onChange({ providerID: value.providerID, id: value.id, ...(v ? { variant: v } : {}) })}
              >
                {v ?? "Default"}
              </button>
            ))}
          </div>
        </div>
      )}
    </>
  )
}

function matches(m: ModelOption, terms: string[]) {
  const hay = `${m.name} ${m.id} ${m.providerName} ${m.providerID}`.toLowerCase()
  return terms.every((t) => hay.includes(t))
}

/** The searchable model list, under (or above) `anchor`. Also the chat view's composer picker (ChatView.tsx). */
export function ModelPopover({
  anchor,
  choices,
  value,
  scope,
  onPick,
  onClose,
  align = "left",
}: {
  /** Which edge of the anchor the list lines up with */
  align?: "left" | "right"
  anchor: HTMLElement
  choices: ModelChoices
  value: ModelRef | null
  /** With a model list per key: whose models to show; unset = the key `value` goes through */
  scope?: string | null
  /** exact: m.variant is the one to use (a favorite), rather than keeping the current one */
  onPick(m: ModelRef, exact?: boolean): void
  onClose(): void
}) {
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState("")
  const byKey = !!choices.byKey
  // Per key, the list is that key's models (the key itself is picked elsewhere); otherwise tabs per provider.
  const keyScope = byKey ? (scope ?? (choices.providers.find((p) => p.id === value?.providerID) ?? choices.providers[0])?.id ?? null) : null
  const [tab, setTab] = useState<string | null>(null)
  const provider = byKey ? keyScope : tab
  const selectedKey = value ? keyOf(value) : ""
  const [active, setActive] = useState(selectedKey)
  const { favorites, toggle, has } = useFavorites()
  const showTabs = !byKey && choices.providers.length > 1

  const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
  const filtered = useMemo(
    () => choices.models.filter((m) => (!provider || m.providerID === provider) && matches(m, terms)),
    [choices, provider, query],
  )

  const rows = useMemo(() => {
    const out: Row[] = []
    const scoped = provider ? choices.models.filter((m) => m.providerID === provider) : choices.models
    const favs = favorites
      .map((f, i) => ({ f, n: i + 1, model: resolveFavorite(f, scoped, value?.providerID) }))
      .filter(({ f, model }) => (model ? matches(model, terms) : !terms.length || terms.every((t) => f.id.toLowerCase().includes(t))))
    if (favs.length) {
      out.push({ kind: "heading", key: "h:favorites", label: "Favorites" })
      for (const { f, n, model } of favs) out.push({ kind: "favorite", key: `f:${f.id}#${f.variant ?? ""}`, favorite: f, model, n })
    }
    let last = ""
    for (const m of filtered) {
      // Providers only matter on the "All" tab; otherwise models are grouped by who makes them.
      const group = showTabs && !tab ? m.providerName : m.vendor ? vendorName(m.vendor) : m.providerName
      if (group !== last) {
        last = group
        out.push({ kind: "heading", key: `h:${m.providerID}:${group}`, label: group })
      }
      out.push({ kind: "model", key: keyOf(m), model: m })
    }
    return out
  }, [filtered, provider, query, favorites, showTabs, tab])

  const pickable = rows.filter((r) => r.kind === "model" || (r.kind === "favorite" && r.model))

  // Keep the highlight on a visible row as the filter changes.
  useEffect(() => {
    if (!pickable.some((r) => r.key === active)) setActive(pickable[0]?.key ?? "")
  }, [rows])

  // Position under the trigger (or above it when there's no room), right-aligned.
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" })
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.getBoundingClientRect()
      const below = window.innerHeight - r.bottom - 16
      const above = r.top - 16
      const up = below < 320 && above > below
      const width = Math.min(Math.max(r.width, 320), 420, window.innerWidth - 24)
      const left = Math.max(12, Math.min(align === "right" ? r.right - width : r.left, window.innerWidth - width - 12))
      setStyle({
        left,
        width,
        maxHeight: Math.min(480, up ? above : below),
        ...(up ? { bottom: window.innerHeight - r.top + 6 } : { top: r.bottom + 6 }),
      })
    }
    place()
    window.addEventListener("resize", place)
    return () => window.removeEventListener("resize", place)
  }, [anchor, align])

  // Once placed (hidden elements can't take focus or scroll): focus search, then show the favorites, or else
  // the current model.
  const placed = style.visibility !== "hidden"
  useEffect(() => {
    if (!placed) return
    input.current?.focus()
    if (favorites.length) return
    list.current
      ?.querySelector<HTMLElement>(`[data-key="${CSS.escape(selectedKey)}"]`)
      ?.scrollIntoView({ block: "center" })
  }, [placed])

  useEffect(() => {
    if (!placed) return
    list.current
      ?.querySelector<HTMLElement>(`[data-key="${CSS.escape(active)}"]`)
      ?.scrollIntoView({ block: "nearest" })
  }, [active])

  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Node
      if (!root.current?.contains(t) && !anchor.contains(t)) onClose()
    }
    // The settings page scrolling would leave the popover floating in the wrong spot.
    const scroll = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) onClose()
    }
    document.addEventListener("mousedown", down)
    document.addEventListener("scroll", scroll, true)
    window.addEventListener("blur", onClose)
    return () => {
      document.removeEventListener("mousedown", down)
      document.removeEventListener("scroll", scroll, true)
      window.removeEventListener("blur", onClose)
    }
  }, [anchor, onClose])

  const pick = (key: string) => {
    const row = rows.find((r) => r.key === key)
    if (row?.kind === "favorite" && row.model) {
      const { model, favorite } = row
      return onPick({ providerID: model.providerID, id: model.id, ...(favorite.variant ? { variant: favorite.variant } : {}) }, true)
    }
    const m = choices.models.find((x) => keyOf(x) === key)
    if (m) onPick({ providerID: m.providerID, id: m.id })
  }

  const move = (delta: number) => {
    if (!pickable.length) return
    const i = pickable.findIndex((r) => r.key === active)
    const next = Math.max(0, Math.min(pickable.length - 1, (i === -1 ? -1 : i) + delta))
    setActive(pickable[next].key)
  }

  const tabs = [{ id: null as string | null, name: "All" }, ...choices.providers]
  const scopeName = byKey && choices.providers.length > 1 ? choices.providers.find((p) => p.id === keyScope)?.name : undefined

  /** ☆ on a row: the current model stars with the variant in use, others with their default. */
  const star = (m: ModelOption) => {
    const variant = value && keyOf(value) === keyOf(m) && value.variant && m.variants.includes(value.variant) ? value.variant : undefined
    return { id: m.id, ...(variant ? { variant } : {}) }
  }

  return (
    <div
      ref={root}
      className="model-popover"
      style={style}
      onKeyDown={(e) => {
        // Don't let Esc/arrows reach the settings page behind us.
        e.stopPropagation()
        if (e.key === "Escape") onClose()
        else if (e.key === "ArrowDown") (e.preventDefault(), move(1))
        else if (e.key === "ArrowUp") (e.preventDefault(), move(-1))
        else if (e.key === "PageDown") (e.preventDefault(), move(8))
        else if (e.key === "PageUp") (e.preventDefault(), move(-8))
        else if (e.key === "Enter") (e.preventDefault(), active && pick(active))
        else if (e.metaKey && /^[1-9]$/.test(e.key)) {
          e.preventDefault()
          const row = rows.find((r) => r.kind === "favorite" && r.n === Number(e.key))
          if (row) pick(row.key)
        } else if (e.key === "Tab" && showTabs) {
          e.preventDefault()
          const i = tabs.findIndex((t) => t.id === tab)
          setTab(tabs[(i + (e.shiftKey ? tabs.length - 1 : 1)) % tabs.length].id)
        }
      }}
    >
      <div className="model-search">
        <Icon name="search" />
        <input
          ref={input}
          placeholder={scopeName ? `Search ${scopeName}'s models…` : "Search models…"}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          spellCheck={false}
        />
        {query && (
          <button className="icon-btn" title="Clear" onClick={() => setQuery("")}>
            <Icon name="close" />
          </button>
        )}
      </div>

      {showTabs && (
        <div className="model-tabs">
          {tabs.map((t) => (
            <button key={t.id ?? "all"} className={`model-tab ${tab === t.id ? "on" : ""}`} onClick={() => setTab(t.id)}>
              {t.name}
            </button>
          ))}
        </div>
      )}

      <div className="model-list" ref={list}>
        {pickable.length === 0 && <div className="model-empty">{query ? `No models match “${query}”` : "No models"}</div>}
        {rows.map((r) => {
          if (r.kind === "heading")
            return (
              <div key={r.key} className="model-heading">
                {r.label}
              </div>
            )
          if (r.kind === "favorite") {
            const m = r.model
            const selected = !!m && !!value && keyOf(value) === keyOf(m) && (value.variant ?? "") === (r.favorite.variant ?? "")
            return (
              <div
                key={r.key}
                data-key={r.key}
                className={`model-row ${r.key === active ? "active" : ""} ${selected ? "selected" : ""} ${m ? "" : "missing"}`}
                title={m ? undefined : "This key doesn't have this model"}
                onMouseMove={() => m && r.key !== active && setActive(r.key)}
                onClick={() => m && pick(r.key)}
              >
                <span className="model-name">{favoriteLabel(r.favorite, m?.name ?? r.favorite.id)}</span>
                {selected && <Icon name="check" />}
                {m && r.n <= 9 && <kbd className="model-kbd">⌘{r.n}</kbd>}
                <button
                  className="model-star on"
                  title="Remove from favorites"
                  onClick={(e) => {
                    e.stopPropagation()
                    toggle(r.favorite)
                  }}
                >
                  <Icon name="star" />
                </button>
              </div>
            )
          }
          const selected = r.key === selectedKey
          const f = star(r.model)
          const starred = has(f)
          return (
            <div
              key={r.key}
              data-key={r.key}
              className={`model-row ${r.key === active ? "active" : ""} ${selected ? "selected" : ""}`}
              onMouseMove={() => r.key !== active && setActive(r.key)}
              onClick={() => pick(r.key)}
            >
              <span className="model-name">{r.model.name}</span>
              {selected && <Icon name="check" />}
              <button
                className={`model-star ${starred ? "on" : ""}`}
                title={starred ? "Remove from favorites" : f.variant ? `Add to favorites with ${f.variant}` : "Add to favorites"}
                onClick={(e) => {
                  e.stopPropagation()
                  toggle(f)
                }}
              >
                <Icon name="star" />
              </button>
            </div>
          )
        })}
      </div>
    </div>
  )
}
