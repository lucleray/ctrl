import { randomBytes } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { GatewayCredits, GatewayHarnessStatus, GatewayView } from "../../shared/types"
import { GATEWAY_URL } from "./relay"

/** opencode's id for Vercel AI Gateway, the provider its `vercel/…` models go through. */
export const OPENCODE_INTEGRATION = "vercel"

type StoredKey = {
  id: string
  label: string
  /** Last characters of the key, to tell keys apart without showing them */
  last4: string
  addedAt: number
  /** The key, encrypted (Crypto) */
  secret: string
}

type Persisted = {
  /** AI Gateway for every session: ctrl hands the active key to each harness */
  enabled: boolean
  active: string | null
  keys: StoredKey[]
  /**
   * The credential ctrl added to opencode for the active key, and the AI Gateway credential that was active in
   * opencode before, put back when ctrl stops managing it.
   */
  opencode?: { credentialID: string; keyID: string; previous?: string }
  /** Per key: the credential ctrl added to opencode for that key's own provider (keyProvider) */
  keyCredentials?: Record<string, string>
  /** Per key: the models AI Gateway listed for it, and when (kept across launches, refreshed every day) */
  models?: Record<string, { at: number; ids: KeyModel[] }>
}

/** opencode provider ids ctrl owns, one per saved key: `ctrl-<key id>`. */
export const KEY_PROVIDER_PREFIX = "ctrl-"
export const keyProvider = (keyID: string) => `${KEY_PROVIDER_PREFIX}${keyID}`

/** A key's opencode provider: AI Gateway's catalog (names, limits, variants), limited to what the key lists. */
export type KeyProviderConfig = { name: string; canonical: string; models: Record<string, { name?: string }> }

/**
 * A model a key lists, as AI Gateway describes it: name, release date (ms) and reasoning efforts, for the model
 * menu and for the models opencode's catalog doesn't know yet.
 */
export type KeyModel = { id: string; name?: string; released?: number; efforts?: string[] }

/** Model types AI Gateway lists that a coding session can talk to. */
const CHAT_TYPES = new Set(["language", "virtual", "router"])
/** How old a key's model list gets before ctrl asks AI Gateway again. */
export const MODELS_MAX_AGE_MS = 24 * 60 * 60_000

type GatewayModel = { id: string; name?: string; type?: string; released?: number; reasoning_options?: { values?: string[] }[] }

const keyModel = (m: GatewayModel): KeyModel => {
  const efforts = [...new Set((m.reasoning_options ?? []).flatMap((o) => o.values ?? []))]
  return {
    id: m.id,
    ...(m.name ? { name: m.name } : {}),
    ...(m.released ? { released: m.released * 1000 } : {}),
    ...(efforts.length ? { efforts } : {}),
  }
}

/**
 * Encrypts keys at rest, with a key kept in the macOS Keychain (src/main/gateway/crypto.ts). Only called when a
 * key is saved or used, never at launch.
 */
export type Crypto = {
  encrypt(plain: string): string
  decrypt(secret: string): string
  /** Saved by an older ctrl (safeStorage): encrypted again the first time it's read */
  isLegacy?(secret: string): boolean
}

type Credential = { id: string; integrationID: string; label: string; active: boolean }

/** The part of opencode's credential API ctrl uses. */
export type OpencodeCredentials = {
  list(): Promise<Credential[]>
  create(input: { integrationID: string; label: string; value: { type: "key"; key: string }; activate: boolean }): Promise<{ id: string }>
  activate(input: { credentialID: string }): Promise<void>
  remove(input: { credentialID: string }): Promise<void>
}

type Deps = {
  crypto: Crypto
  fetch: typeof fetch
  /** opencode's credentials, once its service is up; null while opencode isn't in use */
  opencode(): Promise<OpencodeCredentials> | null
  /** The relay's address (src/main/gateway/relay.ts); null while it doesn't listen */
  relay(): string | null
  /**
   * Writes the per-key providers into opencode's config (replacing every earlier `ctrl-` one); resolves to
   * whether anything changed. Unset: keys only reach opencode through the active one (no key per session).
   */
  opencodeProviders?(providers: Record<string, KeyProviderConfig>): Promise<boolean>
  /** Waits for opencode to load a config change (tests pass a no-op) */
  configSettle?(): Promise<void>
  onChange(): void
  now?(): number
}

const OFF: GatewayHarnessStatus = { state: "off" }

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Vercel AI Gateway keys (Settings → AI Gateway): kept encrypted in ai-gateway.json, one active, handed to every
 * harness while it's on. opencode gets the key as one of its own credentials (it keeps running turns after ctrl
 * quits, so it can't depend on ctrl); fx runs in host-managed auth mode against ctrl's relay.
 */
export class GatewayService {
  private data: Persisted
  private credits = new Map<string, GatewayCredits>()
  private plain = new Map<string, string>()
  private opencodeStatus: GatewayHarnessStatus = OFF
  /** Why the last encryption or decryption failed (Keychain unavailable or locked) */
  private storageError: string | null = null
  private queue: Promise<void> = Promise.resolve()

  constructor(
    private file: string,
    private deps: Deps,
  ) {
    let loaded: Partial<Persisted> = {}
    try {
      loaded = JSON.parse(readFileSync(file, "utf8"))
    } catch {}
    this.data = { enabled: false, active: null, keys: [], ...loaded }
  }

  private now() {
    return this.deps.now?.() ?? Date.now()
  }

  view(): GatewayView {
    const on = this.isOn()
    const relay = this.deps.relay()
    return {
      enabled: this.data.enabled,
      active: this.data.active,
      storage: this.storageError,
      keys: this.data.keys.map(({ id, label, last4, addedAt }) => ({ id, label, last4, addedAt, credits: this.credits.get(id) })),
      keysInOpencode: Object.keys(this.data.keyCredentials ?? {}),
      models: {
        refreshedAt: this.modelsRefreshedAt(),
        refreshing: this.refreshingModels !== null,
        error: this.modelsError,
        counts: Object.fromEntries(this.data.keys.flatMap((k) => (this.data.models?.[k.id] ? [[k.id, this.data.models[k.id].ids.length]] : []))),
      },
      harnesses: {
        opencode: on ? this.opencodeStatus : OFF,
        fx: !on ? OFF : relay ? { state: "on" } : { state: "error", detail: "ctrl's local relay isn't running" },
      },
    }
  }

  private isOn() {
    return this.data.enabled && !!this.activeKey()
  }

  private activeKey() {
    return this.data.keys.find((k) => k.id === this.data.active)
  }

  /** The active key while AI Gateway is on, for the relay. */
  key(): string | null {
    const active = this.isOn() ? this.activeKey() : undefined
    if (!active) return null
    try {
      return this.secret(active)
    } catch {
      return null
    }
  }

  private secret(key: StoredKey) {
    let plain = this.plain.get(key.id)
    if (plain === undefined) {
      const decrypted = this.guard(() => this.deps.crypto.decrypt(key.secret))
      plain = decrypted
      this.plain.set(key.id, plain)
      if (this.deps.crypto.isLegacy?.(key.secret)) {
        try {
          key.secret = this.deps.crypto.encrypt(decrypted)
          this.save()
        } catch {}
      }
    }
    return plain
  }

  /** Runs a Keychain-backed call, keeping its error for the settings page. */
  private guard<T>(fn: () => T): T {
    try {
      const out = fn()
      this.setStorageError(null)
      return out
    } catch (err) {
      this.setStorageError(`The macOS Keychain refused: ${message(err)}`)
      throw err
    }
  }

  private setStorageError(error: string | null) {
    if (error === this.storageError) return
    this.storageError = error
    this.deps.onChange()
  }

  /** Environment for the fx processes ctrl starts: AI Gateway through the relay, with no credential of fx's own. */
  fxEnv(): Record<string, string> {
    const base = this.deps.relay()
    if (!this.isOn() || !base) return {}
    // fx sends model calls to the chat URL (AI Gateway's language model endpoint), the rest to the base URL.
    return { FX_PROVIDER: "gateway", FX_AUTH_MODE: "host-managed", FX_GATEWAY_BASE_URL: base, FX_GATEWAY_CHAT_URL: `${base}/v4/ai/language-model` }
  }

  /** The key's balance, which also tells whether AI Gateway takes it. */
  async check(key: string): Promise<GatewayCredits> {
    try {
      const res = await this.deps.fetch(`${GATEWAY_URL}/v1/credits`, { headers: { authorization: `Bearer ${key}` } })
      const body = (await res.json().catch(() => ({}))) as { balance?: unknown; total_used?: unknown; error?: { message?: string } }
      if (res.status === 401 || res.status === 403) return { error: "AI Gateway doesn't accept this key" }
      if (!res.ok) return { error: body.error?.message ?? `AI Gateway answered ${res.status}` }
      return { balance: String(body.balance ?? "0"), used: String(body.total_used ?? "0") }
    } catch (err) {
      return { error: `Couldn't reach AI Gateway: ${message(err)}` }
    }
  }

  private refreshingModels: Promise<void> | null = null
  private modelsError: string | null = null

  /**
   * The chat models a key lists (AI Gateway's /v1/models: the public catalog plus the team's own), kept in
   * ai-gateway.json and fetched again once they're a day old (or when `fresh`).
   */
  async keyModels(id: string, fresh = false): Promise<KeyModel[]> {
    const cached = this.data.models?.[id]
    if (cached && !fresh && this.now() - cached.at < MODELS_MAX_AGE_MS) return cached.ids
    const stored = this.data.keys.find((k) => k.id === id)
    if (!stored) return []
    try {
      const res = await this.deps.fetch(`${GATEWAY_URL}/v1/models`, { headers: { authorization: `Bearer ${this.secret(stored)}` } })
      if (!res.ok) throw new Error(`AI Gateway answered ${res.status}`)
      const body = (await res.json()) as { data?: GatewayModel[] }
      const ids = (body.data ?? []).filter((m) => !m.type || CHAT_TYPES.has(m.type)).map(keyModel)
      this.data.models = { ...this.data.models, [id]: { at: this.now(), ids } }
      this.save()
      return ids
    } catch (err) {
      // A refresh asked for (fresh) reports the failure; the saved list stays either way.
      if (cached && !fresh) return cached.ids
      throw err
    }
  }

  /** The models ctrl last got from AI Gateway for a key, without asking it again: what the model menu lists. */
  catalog(id: string): KeyModel[] {
    return this.data.models?.[id]?.ids ?? []
  }

  /** When the oldest saved key's model list was fetched; null until every key has one. */
  modelsRefreshedAt(): number | null {
    const ats = this.data.keys.map((k) => this.data.models?.[k.id]?.at)
    if (!ats.length || ats.some((at) => at === undefined)) return null
    return Math.min(...(ats as number[]))
  }

  /**
   * Asks AI Gateway for every key's model list again (Settings → AI Gateway → Refresh, `ctrl models refresh`,
   * and once a day), then hands the new lists to opencode. One refresh at a time: a second call joins it.
   */
  refreshModels(): Promise<void> {
    this.refreshingModels ??= (async () => {
      this.deps.onChange()
      const failed: string[] = []
      await Promise.all(
        this.data.keys.map((k) =>
          this.keyModels(k.id, true).catch((err) => {
            failed.push(`${k.label}: ${message(err)}`)
          }),
        ),
      )
      this.modelsError = failed.length ? `Couldn't refresh the models of ${failed.join(", ")}` : null
      await this.syncOpencode()
    })().finally(() => {
      this.refreshingModels = null
      this.deps.onChange()
    })
    return this.refreshingModels
  }

  /** Refreshes the model lists once one is a day old; ctrl calls it at launch and every hour. */
  async refreshModelsIfStale() {
    if (!this.data.keys.length) return
    const at = this.modelsRefreshedAt()
    if (at !== null && this.now() - at < MODELS_MAX_AGE_MS) return
    await this.refreshModels()
  }

  /** The saved keys in order, with their opencode provider: what the model picker shows a tab for. */
  keyProviders(): { keyID: string; providerID: string; label: string }[] {
    if (!this.isOn() || !this.deps.opencodeProviders) return []
    return this.data.keys.map((k) => ({ keyID: k.id, providerID: keyProvider(k.id), label: k.label }))
  }

  /** The default key's provider, which sessions on opencode's own AI Gateway provider go through. */
  defaultProvider(): string | null {
    const active = this.isOn() && this.deps.opencodeProviders ? this.activeKey() : undefined
    return active ? keyProvider(active.id) : null
  }

  /** Checks the key, then saves it. The first key becomes active and turns AI Gateway on. Returns an error to show. */
  async add(label: string, key: string): Promise<string | null> {
    key = key.trim()
    if (!key) return "Paste a key"
    let secret: string
    try {
      if (this.data.keys.some((k) => this.secret(k) === key)) return "This key is already saved"
      secret = this.guard(() => this.deps.crypto.encrypt(key))
    } catch {
      return this.storageError
    }
    const credits = await this.check(key)
    if ("error" in credits) return credits.error
    const id = `key_${randomBytes(6).toString("hex")}`
    const first = this.data.keys.length === 0
    this.data.keys.push({ id, label: label.trim() || `Key ${this.data.keys.length + 1}`, last4: key.slice(-4), addedAt: this.now(), secret })
    this.plain.set(id, key)
    this.credits.set(id, credits)
    if (first || !this.activeKey()) this.data.active = id
    if (first) this.data.enabled = true
    this.changed()
    return null
  }

  remove(id: string) {
    const before = this.data.keys.length
    this.data.keys = this.data.keys.filter((k) => k.id !== id)
    if (this.data.keys.length === before) return
    this.plain.delete(id)
    this.credits.delete(id)
    if (this.data.models) delete this.data.models[id]
    if (this.data.active === id) this.data.active = this.data.keys[0]?.id ?? null
    this.changed()
  }

  rename(id: string, label: string) {
    const key = this.data.keys.find((k) => k.id === id)
    if (!key || !label.trim()) return
    key.label = label.trim()
    this.changed()
  }

  activate(id: string) {
    if (!this.data.keys.some((k) => k.id === id) || this.data.active === id) return
    this.data.active = id
    this.changed()
  }

  setEnabled(enabled: boolean) {
    if (this.data.enabled === enabled) return
    this.data.enabled = enabled
    this.changed()
  }

  /** Every key's balance, again (Settings → AI Gateway on open). Model lists only when they're a day old. */
  async refresh() {
    await Promise.all(
      this.data.keys.map(async (k) => {
        let key: string
        try {
          key = this.secret(k)
        } catch {
          return this.credits.set(k.id, { error: "Couldn't read the key from the macOS Keychain" })
        }
        this.credits.set(k.id, await this.check(key))
      }),
    )
    this.deps.onChange()
    await this.refreshModelsIfStale()
  }

  private changed() {
    this.save()
    this.deps.onChange()
    void this.syncOpencode()
  }

  /**
   * Makes opencode use the active key, or stop using ctrl's: one credential named after the key, added and
   * activated; switching keys replaces it; turning off removes it and reactivates the one that was active before.
   * Calls run one at a time.
   */
  syncOpencode(): Promise<void> {
    this.queue = this.queue.then(() => this.applyOpencode()).catch((err) => this.setOpencode({ state: "error", detail: message(err) }))
    return this.queue
  }

  /** Resolves once opencode has every change made so far. */
  settled(): Promise<void> {
    return this.queue
  }

  private async applyOpencode() {
    const pending = this.deps.opencode()
    const want = this.isOn() ? this.activeKey()! : undefined
    if (!pending) return this.setOpencode(want ? { state: "pending", detail: "opencode isn't running" } : OFF)
    if (want) this.setOpencode({ state: "pending" })
    const api = await pending
    await this.applyKeyProviders(api)
    await this.applyActive(api, want)
  }

  /**
   * One opencode provider per saved key (`ctrl-<key id>`, named after the key), listing the models that key
   * lists, each with its own credential: a session picks a key by picking a model of its provider.
   */
  private async applyKeyProviders(api: OpencodeCredentials) {
    const write = this.deps.opencodeProviders
    if (!write) return
    const keys = this.isOn() ? this.data.keys : []
    const providers: Record<string, KeyProviderConfig> = {}
    for (const k of keys) {
      const ids = await this.keyModels(k.id).catch(() => null)
      if (!ids) continue
      providers[keyProvider(k.id)] = { name: k.label, canonical: OPENCODE_INTEGRATION, models: Object.fromEntries(ids.map((m) => [m.id, m.name ? { name: m.name } : {}])) }
    }
    if (await write(providers)) await this.deps.configSettle?.()
    const creds = { ...this.data.keyCredentials }
    const list = await api.list()
    for (const [keyID, credentialID] of Object.entries(creds)) {
      if (providers[keyProvider(keyID)]) continue
      if (list.some((c) => c.id === credentialID)) await api.remove({ credentialID }).catch(() => {})
      delete creds[keyID]
    }
    for (const k of keys) {
      const integrationID = keyProvider(k.id)
      if (!providers[integrationID]) continue
      const current = list.find((c) => c.id === creds[k.id])
      if (current) {
        if (!current.active) await api.activate({ credentialID: current.id })
        continue
      }
      // opencode learns about a new provider when it reloads its config: retry until it does.
      for (let attempt = 0; ; attempt++) {
        try {
          const created = await api.create({ integrationID, label: `ctrl: ${k.label}`, value: { type: "key", key: this.secret(k) }, activate: true })
          creds[k.id] = created.id
          break
        } catch (err) {
          if (attempt >= 5) throw err
          await this.deps.configSettle?.()
        }
      }
    }
    this.data.keyCredentials = creds
    this.save()
    this.deps.onChange()
  }

  private async applyActive(api: OpencodeCredentials, want: StoredKey | undefined) {
    const list = (await api.list()).filter((c) => c.integrationID === OPENCODE_INTEGRATION)
    const ours = this.data.opencode
    const current = ours && list.find((c) => c.id === ours.credentialID)
    const label = want && `ctrl: ${want.label}`
    if (want && current && ours.keyID === want.id && current.label === label) {
      if (!current.active) await api.activate({ credentialID: current.id })
      return this.setOpencode({ state: "on" })
    }
    const previous = ours?.previous ?? list.find((c) => c.active && c.id !== ours?.credentialID)?.id
    if (want) {
      const created = await api.create({ integrationID: OPENCODE_INTEGRATION, label: label!, value: { type: "key", key: this.secret(want) }, activate: true })
      this.data.opencode = { credentialID: created.id, keyID: want.id, ...(previous ? { previous } : {}) }
    } else {
      if (previous && list.some((c) => c.id === previous)) await api.activate({ credentialID: previous })
      delete this.data.opencode
    }
    if (current) await api.remove({ credentialID: current.id })
    this.save()
    this.setOpencode(want ? { state: "on" } : OFF)
  }

  private setOpencode(status: GatewayHarnessStatus) {
    if (JSON.stringify(status) === JSON.stringify(this.opencodeStatus)) return
    this.opencodeStatus = status
    this.deps.onChange()
  }

  private save() {
    mkdirSync(dirname(this.file), { recursive: true })
    writeFileSync(this.file, JSON.stringify(this.data, null, 2), { mode: 0o600 })
    chmodSync(this.file, 0o600)
  }
}
