import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { OPENCODE_INTEGRATION, KEY_PROVIDER_PREFIX, MODELS_MAX_AGE_MS } from "./service"
import { GATEWAY_URL } from "./relay"

/** Dollars per token, by prompt size: the last tier whose `min` the prompt reaches applies. */
type Rate = { min: number; cost: number }[]

/** A model's price, as AI Gateway lists it (cache prices fall back to the input price). */
export type ModelPrice = { input: Rate; output: Rate; cacheRead?: Rate; cacheWrite?: Rate }

/** What ctrl knows about a model from AI Gateway's catalog: its price and context window. */
export type GatewayModelInfo = { price?: ModelPrice; context?: number }

/**
 * Tokens one model call (or one opencode message) used, the same for every harness: `input` is the prompt's
 * uncached part, `output` includes reasoning.
 */
export type TokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number }

/** A step of a session: the model it ran on, the tokens it used, and what the harness says it cost, if it does. */
export type Step = { model: GatewayModelInfo | undefined; usage: TokenUsage; cost?: number }

const rateAt = (rate: Rate, size: number) => {
  let cost = rate[0].cost
  for (const t of rate) if (size >= t.min) cost = t.cost
  return cost
}

/** What a step cost at the model's price, in dollars. */
export function usageCost(price: ModelPrice, u: TokenUsage): number {
  const size = u.input + u.cacheRead + u.cacheWrite
  const input = rateAt(price.input, size)
  return (
    u.input * input +
    u.output * rateAt(price.output, size) +
    u.cacheRead * (price.cacheRead ? rateAt(price.cacheRead, size) : input) +
    u.cacheWrite * (price.cacheWrite ? rateAt(price.cacheWrite, size) : input)
  )
}

/** A session's spend: each step at its model's price, else what the harness said it cost (0 when it didn't). */
export function spend(steps: Step[]): number {
  let total = 0
  for (const s of steps) total += s.model?.price ? usageCost(s.model.price, s.usage) : (s.cost ?? 0)
  return total
}

type GatewayTier = { cost?: string; min?: number }
type GatewayPricing = Record<string, string | GatewayTier[] | unknown>
type GatewayModel = { id: string; type?: string; context_window?: number; pricing?: GatewayPricing }

function rate(pricing: GatewayPricing, key: string): Rate | undefined {
  const tiers = pricing[`${key}_tiers`]
  if (Array.isArray(tiers)) {
    const rate = (tiers as GatewayTier[])
      .map((t) => ({ min: t.min ?? 0, cost: Number(t.cost) }))
      .filter((t) => Number.isFinite(t.cost))
      .sort((a, b) => a.min - b.min)
    if (rate.length) return rate
  }
  const cost = Number(pricing[key])
  return typeof pricing[key] === "string" && Number.isFinite(cost) ? [{ min: 0, cost }] : undefined
}

/** A model from AI Gateway's /v1/models, as ctrl keeps it. */
export function modelInfo(m: GatewayModel): GatewayModelInfo {
  const info: GatewayModelInfo = {}
  if (m.context_window) info.context = m.context_window
  const p = m.pricing
  const input = p && rate(p, "input")
  const output = p && rate(p, "output")
  if (p && input && output) {
    const cacheRead = rate(p, "input_cache_read")
    const cacheWrite = rate(p, "input_cache_write")
    info.price = { input, output, ...(cacheRead ? { cacheRead } : {}), ...(cacheWrite ? { cacheWrite } : {}) }
  }
  return info
}

/** Providers whose model ids are AI Gateway's: opencode's own, ctrl's per-key ones, fx's. */
export const isGatewayProvider = (providerID: string) =>
  providerID === OPENCODE_INTEGRATION || providerID.startsWith(KEY_PROVIDER_PREFIX) || providerID === "gateway"

type Persisted = { at: number; models: Record<string, GatewayModelInfo> }

type Deps = { fetch: typeof fetch; now?(): number }

/**
 * AI Gateway's public model catalog (no key needed): each model's price and context window, so ctrl computes
 * a session's spend the same way for every harness. Kept in a file across launches, fetched again once a day.
 */
export class ModelPrices {
  private data: Persisted | null = null
  private refreshing: Promise<void> | null = null

  constructor(
    private file: string,
    private deps: Deps,
  ) {
    try {
      this.data = JSON.parse(readFileSync(file, "utf8"))
    } catch {}
  }

  /** An AI Gateway model (`vendor/model`), when the catalog lists it. */
  get(providerID: string, id: string): GatewayModelInfo | undefined {
    return isGatewayProvider(providerID) ? this.data?.models[id] : undefined
  }

  refreshIfStale(): Promise<void> {
    const now = this.deps.now?.() ?? Date.now()
    if (this.data && now - this.data.at < MODELS_MAX_AGE_MS) return Promise.resolve()
    return this.refresh()
  }

  refresh(): Promise<void> {
    this.refreshing ??= (async () => {
      const res = await this.deps.fetch(`${GATEWAY_URL}/v1/models`)
      if (!res.ok) throw new Error(`AI Gateway answered ${res.status}`)
      const body = (await res.json()) as { data?: GatewayModel[] }
      const models: Record<string, GatewayModelInfo> = {}
      for (const m of body.data ?? []) {
        const info = modelInfo(m)
        if (info.price || info.context) models[m.id] = info
      }
      this.data = { at: this.deps.now?.() ?? Date.now(), models }
      mkdirSync(dirname(this.file), { recursive: true })
      writeFileSync(this.file, JSON.stringify(this.data))
    })().finally(() => {
      this.refreshing = null
    })
    return this.refreshing
  }
}
