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
}

/**
 * Encrypts keys at rest: Electron's safeStorage, whose own key lives in the macOS Keychain. Only called when a
 * key is saved or used, never at launch, since the first call can make macOS ask about the Keychain.
 */
export type Crypto = {
  encrypt(plain: string): string
  decrypt(secret: string): string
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
      plain = this.guard(() => this.deps.crypto.decrypt(key.secret))
      this.plain.set(key.id, plain)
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

  /** Every key's balance, again. */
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
