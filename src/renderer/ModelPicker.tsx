import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react"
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

/** The model + variant a favorite stands for in `models`: the one of `preferProvider` if it has it. */
export function resolveFavorite(f: FavoriteModel, models: ModelOption[], preferProvider?: string): ModelOption | undefined {
  const all = models.filter((m) => m.id === f.id && (!f.variant || m.variants.includes(f.variant)))
  return all.find((m) => m.providerID === preferProvider) ?? all[0]
}

const refOf = (m: ModelOption, variant?: string): ModelRef => ({ providerID: m.providerID, id: m.id, ...(variant && m.variants.includes(variant) ? { variant } : {}) })

/**
 * The ref as the list knows it: with models per key, one on a provider the list doesn't have (opencode's own
 * AI Gateway provider, from before keys had theirs) is the same model through the default key.
 */
export function normalize(value: ModelRef | null, choices: ModelChoices | null): ModelRef | null {
  if (!value || !choices?.byKey || !choices.defaultProvider) return value
  if (choices.models.some((m) => keyOf(m) === keyOf(value)) || choices.providers.some((p) => p.id === value.providerID)) return value
  const id = choices.models.some((m) => m.providerID === choices.defaultProvider && m.id === value.id) ? value.id : null
  return id ? { ...value, providerID: choices.defaultProvider } : value
}

/** The model a ref names, and its variant if the model has it ("default" and unknown ones count as none). */
export function describe(ref: ModelRef | null, choices: ModelChoices | null) {
  const value = normalize(ref, choices)
  const model = value && choices?.models.find((m) => keyOf(m) === keyOf(value))
  const variant = model && value?.variant && model.variants.includes(value.variant) ? value.variant : undefined
  return { model, variant }
}

/** "Claude Opus 5.5 · xhigh" */
export function modelLabel(value: ModelRef | null, choices: ModelChoices | null) {
  const { model, variant } = describe(value, choices)
  if (!model) return value?.id ?? ""
  return variant ? `${model.name} · ${variant}` : model.name
}

/**
 * The favorite after the current model + variant, among those the session's key has (any provider without
 * keys); the first one when the current isn't a favorite. Null without any.
 */
export function nextFavorite(ref: ModelRef | null, favorites: FavoriteModel[], choices: ModelChoices): ModelRef | null {
  const value = normalize(ref, choices)
  const scope = choices.byKey ? (choices.providers.find((p) => p.id === value?.providerID) ?? choices.providers[0])?.id : undefined
  const models = scope ? choices.models.filter((m) => m.providerID === scope) : choices.models
  const usable = favorites.flatMap((f) => {
    const m = resolveFavorite(f, models, value?.providerID)
    return m ? [refOf(m, f.variant)] : []
  })
  if (!usable.length) return null
  const { model, variant } = describe(value, choices)
  const i = usable.findIndex((r) => model && r.id === model.id && (r.variant ?? "") === (variant ?? ""))
  return usable[(i + 1) % usable.length]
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
  const { model } = describe(value, choices)
  const keyName = choices?.byKey && choices.providers.length > 1 ? model?.providerName : undefined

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
              <span className="model-trigger-name">{modelLabel(value, choices)}</span>
              <span className="model-trigger-provider">
                {model ? (keyName ? `AI Gateway key: ${keyName}` : model.providerName) : `${value.providerID} · unavailable`}
              </span>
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
          onPick={(m, keepOpen) => {
            onChange(m)
            if (keepOpen) return
            setOpen(false)
            trigger.current?.focus()
          }}
          onClose={() => {
            setOpen(false)
            trigger.current?.focus()
          }}
        />
      )}
    </>
  )
}

function matches(m: ModelOption, terms: string[]) {
  const hay = `${m.name} ${m.id} ${m.providerName} ${m.providerID}`.toLowerCase()
  return terms.every((t) => hay.includes(t))
}

type View = { kind: "home" } | { kind: "all" } | { kind: "model"; model: ModelOption } | { kind: "keys" }

/** One row of the menu: what it shows and does. Rows without `run` are headings or greyed-out favorites. */
type Item = {
  key: string
  label: ReactNode
  detail?: ReactNode
  heading?: boolean
  run?(): void
  /** Opens another view (shows ›) */
  opens?: boolean
  checked?: boolean
  disabled?: string
  star?: { on: boolean; toggle(): void; title: string }
  /** Number key (1–9) that picks it on the favorites */
  num?: number
  /** Second, muted line */
  sub?: ReactNode
  /** Leading icon */
  icon?: string
}

/**
 * The model menu (the chat composer's and Settings'). Opens on your favorites (model + variant, number keys 1–9), with
 * "More models" for the whole list (a model with variants opens them) and, with 2+ AI Gateway keys, the key the
 * session goes through. Favorites the key doesn't have are greyed out.
 */
export function ModelPopover({
  anchor,
  choices,
  value: raw,
  onPick,
  onClose,
  align = "left",
}: {
  /** Which edge of the anchor the menu lines up with */
  align?: "left" | "right"
  anchor: HTMLElement
  choices: ModelChoices
  value: ModelRef | null
  /** The model and variant to switch to; keepOpen: the menu stays (a key switch) */
  onPick(m: ModelRef, keepOpen?: boolean): void
  onClose(): void
}) {
  const root = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const value = normalize(raw, choices)
  const { favorites, toggle, has } = useFavorites()
  const byKey = !!choices.byKey
  const keys = byKey && choices.providers.length > 1 ? choices.providers : []
  const [scope, setScope] = useState(() =>
    byKey ? ((choices.providers.find((p) => p.id === value?.providerID) ?? choices.providers[0])?.id ?? null) : null,
  )
  const scopeName = keys.find((k) => k.id === scope)?.name
  const scoped = useMemo(() => (scope ? choices.models.filter((m) => m.providerID === scope) : choices.models), [choices, scope])
  const [view, setView] = useState<View>({ kind: "home" })
  const [query, setQuery] = useState("")
  const current = describe(value, choices)

  const go = (next: View) => {
    setView(next)
    setQuery("")
  }
  const back = () => go(view.kind === "model" ? { kind: "all" } : { kind: "home" })

  const items = useMemo((): Item[] => {
    if (view.kind === "home") {
      const out: Item[] = []
      const maker = (m: ModelOption | undefined) => (m?.vendor ? vendorName(m.vendor) : m?.providerName)
      const isCurrent = (m: ModelOption | undefined, variant?: string) =>
        !!m && !!value && keyOf(m) === keyOf(value) && (variant ?? "") === (current.variant ?? "")
      const currentIsFavorite = favorites.some((f) => current.model && f.id === current.model.id && (f.variant ?? "") === (current.variant ?? ""))
      if (current.model && !currentIsFavorite) {
        const m = current.model
        const f = { id: m.id, ...(current.variant ? { variant: current.variant } : {}) }
        out.push({ key: "h:current", label: "Current", heading: true })
        out.push({
          key: "current",
          label: m.name,
          sub: [current.variant ?? "Default", maker(m)].filter(Boolean).join(" · "),
          checked: true,
          run: onClose,
          star: { on: false, toggle: () => toggle(f), title: "Add to favorites" },
        })
      }
      if (favorites.length) out.push({ key: "h:fav", label: "Favorites", heading: true, icon: "star" })
      favorites.forEach((f, i) => {
        const m = resolveFavorite(f, scoped, value?.providerID)
        const known = m ?? choices.models.find((x) => x.id === f.id)
        out.push({
          key: `f:${f.id}#${f.variant ?? ""}`,
          label: known?.name ?? f.id,
          sub: m ? [f.variant ?? "Default", maker(m)].filter(Boolean).join(" · ") : scopeName ? `Not available with ${scopeName}` : "Not available",
          checked: isCurrent(m, f.variant),
          disabled: m ? undefined : "This key doesn't have this model",
          run: m ? () => onPick(refOf(m, f.variant)) : undefined,
          num: i < 9 && m ? i + 1 : undefined,
          star: { on: true, toggle: () => toggle(f), title: "Remove from favorites" },
        })
      })
      if (out.length) out.push({ key: "h:sep", label: "", heading: true })
      out.push({ key: "more", label: "More models", icon: "list", opens: true, run: () => go({ kind: "all" }) })
      if (keys.length) out.push({ key: "keys", label: "AI Gateway key", icon: "key", detail: scopeName, opens: true, run: () => go({ kind: "keys" }) })
      return out
    }
    if (view.kind === "keys")
      return keys.map((k) => ({
        key: `k:${k.id}`,
        label: k.name,
        checked: k.id === scope,
        run: () => {
          setScope(k.id)
          // Same model and variant through that key, or that key's list when it doesn't have the model.
          // Same model and variant through that key when it has it; back to the menu either way.
          const same = current.model && choices.models.find((m) => m.providerID === k.id && m.id === current.model!.id)
          if (same) onPick(refOf(same, current.variant), true)
          go({ kind: "home" })
        },
      }))
    if (view.kind === "model") {
      const m = view.model
      return [undefined, ...m.variants].map((v) => {
        const f = { id: m.id, ...(v ? { variant: v } : {}) }
        const on = has(f)
        return {
          key: `v:${v ?? ""}`,
          label: v ?? "Default",
          checked: !!value && keyOf(value) === keyOf(m) && (current.variant ?? "") === (v ?? ""),
          run: () => onPick(refOf(m, v)),
          star: { on, toggle: () => toggle(f), title: on ? "Remove from favorites" : "Add to favorites" },
        }
      })
    }
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean)
    const out: Item[] = []
    const several = !byKey && choices.providers.length > 1
    let last = ""
    for (const m of scoped) {
      if (!matches(m, terms)) continue
      const group = several ? m.providerName : m.vendor ? vendorName(m.vendor) : m.providerName
      if (group !== last) {
        last = group
        out.push({ key: `h:${m.providerID}:${group}`, label: group, heading: true })
      }
      const f = { id: m.id }
      const on = has(f)
      out.push({
        key: keyOf(m),
        label: m.name,
        checked: !!value && keyOf(value) === keyOf(m),
        opens: m.variants.length > 0,
        run: () => (m.variants.length ? go({ kind: "model", model: m }) : onPick(refOf(m))),
        star: m.variants.length ? undefined : { on, toggle: () => toggle(f), title: on ? "Remove from favorites" : "Add to favorites" },
      })
    }
    return out
  }, [view, query, scoped, favorites, value, scope, choices])

  // Greyed-out favorites can still be highlighted, to unstar them.
  const pickable = items.filter((i) => i.run || (view.kind === "home" && i.star))
  const [active, setActive] = useState("")
  useEffect(() => {
    if (pickable.some((i) => i.key === active)) return
    setActive((pickable.find((i) => i.checked) ?? pickable[0])?.key ?? "")
  }, [items])

  // Position under the trigger (or above it when there's no room).
  const [style, setStyle] = useState<CSSProperties>({ visibility: "hidden" })
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.getBoundingClientRect()
      const below = window.innerHeight - r.bottom - 16
      const above = r.top - 16
      const up = below < 320 && above > below
      const width = Math.min(Math.max(r.width, 300), 360, window.innerWidth - 24)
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

  const placed = style.visibility !== "hidden"
  // Focus follows the view: the search in the full list, the menu itself elsewhere (for the arrow keys).
  useEffect(() => {
    if (!placed) return
    if (view.kind === "all") input.current?.focus()
    else root.current?.focus()
  }, [placed, view])

  useEffect(() => {
    if (!placed) return
    list.current?.querySelector<HTMLElement>(`[data-key="${CSS.escape(active)}"]`)?.scrollIntoView({ block: "nearest" })
  }, [active, placed])

  useEffect(() => {
    const down = (e: MouseEvent) => {
      const t = e.target as Node
      if (!root.current?.contains(t) && !anchor.contains(t)) onClose()
    }
    // The settings page scrolling would leave the popover floating in the wrong spot. Only a scroll that moves the
    // anchor counts: the chat's message list following new output scrolls next to it, not under it.
    const scroll = (e: Event) => {
      const t = e.target
      if (root.current?.contains(t as Node)) return
      if (t === document || (t instanceof Node && t.contains(anchor))) onClose()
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

  const move = (delta: number) => {
    if (!pickable.length) return
    const i = pickable.findIndex((r) => r.key === active)
    setActive(pickable[Math.max(0, Math.min(pickable.length - 1, (i === -1 ? -1 : i) + delta))].key)
  }

  const title = view.kind === "keys" ? "AI Gateway key" : view.kind === "model" ? view.model.name : null

  return (
    <div
      ref={root}
      tabIndex={-1}
      className="model-popover"
      style={style}
      onKeyDown={(e) => {
        // Don't let Esc/arrows reach the settings page behind us.
        e.stopPropagation()
        const row = items.find((i) => i.key === active)
        if (e.key === "Escape") (e.preventDefault(), view.kind === "home" ? onClose() : back())
        else if (e.key === "ArrowDown") (e.preventDefault(), move(1))
        else if (e.key === "ArrowUp") (e.preventDefault(), move(-1))
        else if (e.key === "PageDown") (e.preventDefault(), move(8))
        else if (e.key === "PageUp") (e.preventDefault(), move(-8))
        else if (e.key === "Enter") (e.preventDefault(), row?.run?.())
        else if (e.key === "ArrowRight" && row?.opens && (view.kind !== "all" || !query)) (e.preventDefault(), row.run?.())
        else if ((e.key === "ArrowLeft" || e.key === "Backspace") && view.kind !== "home" && !query) (e.preventDefault(), back())
        else if (view.kind === "home" && /^[1-9]$/.test(e.key) && !e.metaKey && !e.ctrlKey) {
          e.preventDefault()
          items.find((i) => i.num === Number(e.key))?.run?.()
        } else if (view.kind === "home" && (e.key === "Backspace" || e.key === "Delete") && row?.star?.on) {
          // Unstar the highlighted favorite.
          e.preventDefault()
          row.star.toggle()
        } else if (view.kind !== "all" && e.key.length === 1 && !e.metaKey && !e.ctrlKey && /\S/.test(e.key)) {
          // Typing on the favorites searches the whole list.
          e.preventDefault()
          setView({ kind: "all" })
          setQuery(e.key)
        }
      }}
    >
      {view.kind === "all" ? (
        <div className="model-search">
          <button className="icon-btn" title="Back" onClick={back}>
            <Icon name="chevron-left" />
          </button>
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
      ) : (
        title && (
          <button className="model-back" onClick={back}>
            <Icon name="chevron-left" />
            {title}
          </button>
        )
      )}

      <div className="model-list" ref={list}>
        {pickable.length === 0 && <div className="model-empty">{query ? `No models match “${query}”` : "No models"}</div>}
        {items.map((r) =>
          r.heading ? (
            r.label ? (
              <div key={r.key} className="model-heading">
                {r.icon && <Icon name={r.icon} />}
                {r.label}
              </div>
            ) : (
              <div key={r.key} className="model-sep" />
            )
          ) : (
            <div
              key={r.key}
              data-key={r.key}
              className={`model-row ${r.sub ? "two" : ""} ${r.key === active ? "active" : ""} ${r.checked ? "selected" : ""} ${r.disabled ? "missing" : ""}`}
              title={r.disabled}
              onMouseMove={() => r.key !== active && (r.run || r.star) && setActive(r.key)}
              onClick={() => r.run?.()}
            >
              {r.icon && (
                <span className="model-icon">
                  <Icon name={r.icon} />
                </span>
              )}
              <span className="model-text">
                <span className="model-name">{r.label}</span>
                {r.sub && <span className="model-sub">{r.sub}</span>}
              </span>
              {r.detail && <span className="model-detail">{r.detail}</span>}
              {r.checked && <Icon name="check" />}
              {r.num && <kbd className="model-num">{r.num}</kbd>}
              {r.star && (
                <button
                  className={`model-star ${r.star.on ? "on" : ""}`}
                  title={r.star.title}
                  onClick={(e) => {
                    e.stopPropagation()
                    r.star!.toggle()
                  }}
                >
                  <Icon name="star" />
                </button>
              )}
              {r.opens && (
                <span className="model-chevron">
                  <Icon name="chevron-right" />
                </span>
              )}
            </div>
          ),
        )}
      </div>
    </div>
  )
}

