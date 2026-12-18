import type { OpenCode } from "@opencode/client"
import type { HarnessChat } from "./harness"
import type { ChatPending, FormAnswer } from "./remote"
import { chatImage, chatInbox, chatPage } from "./remote-chat"
import type { AskedForm } from "./questions"
import { spend, type GatewayModelInfo, type Step } from "./gateway/prices"
import type { ChatAttachment, ChatCommand, ChatStats, ModelRef } from "../shared/types"

type Client = ReturnType<typeof OpenCode.make>

const COMMANDS: ChatCommand[] = [{ name: "compact", description: "Summarize the conversation to free up context" }]

type Deps = {
  /** The connected client; throws while opencode isn't connected. */
  client(): Client
  /** Resolves once opencode is first connected and synced (OpenCodeService.ready). */
  connected?(): Promise<unknown>
  /** Permissions and questions waiting in a session (OpenCodeService.pendingFor). */
  pending(sessionID: string): ChatPending[]
  /** The session's settled forms that its messages don't have (src/main/questions.ts). */
  asked(sessionID: string): AskedForm[]
  /** That form was just answered here (answer null: dismissed). */
  settled(id: string, answer: FormAnswer | null): void
  /** That permission or form isn't waiting anymore (answered or withdrawn while ctrl missed the event). */
  gone(id: string): void
  /** AI Gateway's price and context window for a model, when it lists it (src/main/gateway/prices.ts). */
  model?(providerID: string, id: string): GatewayModelInfo | undefined
}

type Tokens = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }

type Assistant = {
  id: string
  type: string
  time?: { completed?: number }
  model?: ModelRef
  tokens?: Tokens
  cost?: number
}

/** A message's model, tokens and opencode's own cost: what ctrl prices it from. */
type Priced = { model?: ModelRef; tokens?: Tokens; cost: number }

/** Assistant messages per page while adding up a session's spend. */
const SPEND_PAGE = 50

/**
 * opencode sessions as a chat (src/main/harness.ts → HarnessChat), over its client: the desktop's chat view
 * and remote control's phone view both read and write through here. Messages become chat items in
 * src/main/remote-chat.ts.
 */
export class OpenCodeChat implements HarnessChat {
  /** Context window per model ("provider::id"), read once per run: model.list is too heavy to call per stats. */
  private contextLimits = new Map<string, number | null>()
  /** Per session, its finished assistant messages by id: listed once, then only the newer ones. */
  private spent = new Map<string, Map<string, Priced>>()

  onChange?: (sessionID: string, modelChanged: boolean) => void

  constructor(private deps: Deps) {}

  /**
   * The client, once opencode is connected: the chat view asks for the model and spend once, as it opens, and
   * after a restart that's before opencode is up (it would show "Model" and no spend until something changed).
   */
  private async connectedClient() {
    await this.deps.connected?.()
    return this.deps.client()
  }

  page(sessionID: string, cursor?: string, detail = false) {
    return chatPage(this.deps.client(), sessionID, cursor, detail, this.deps.asked(sessionID))
  }

  pending(sessionID: string) {
    return this.deps.pending(sessionID)
  }

  inbox(sessionID: string) {
    return chatInbox(this.deps.client(), sessionID)
  }

  image(sessionID: string, messageID: string, index: number) {
    return chatImage(this.deps.client(), sessionID, messageID, index)
  }

  /** Steer, never queue: a message sent mid-turn reaches the agent at its next step (src/main/chat.ts). */
  async send(sessionID: string, text: string, attachments: ChatAttachment[]) {
    const files = attachments.map(({ uri, label }, i) => {
      const pdf = uri.startsWith("data:application/pdf;")
      const name = pdf ? `document-${i + 1}.pdf` : `photo-${i + 1}.${uri.slice(11, uri.indexOf(";"))}`
      // Where its placeholder sits in the text, like opencode's TUI sends it.
      const start = label ? text.indexOf(label) : -1
      return { uri, name, ...(start >= 0 ? { mention: { start, end: start + label!.length, text: label! } } : {}) }
    })
    const sent = await this.deps.client().session.prompt({ sessionID, text, delivery: "steer", ...(files.length ? { files } : {}) })
    return sent?.id
  }

  async stop(sessionID: string) {
    await this.deps.client().session.interrupt({ sessionID })
  }

  async reply(sessionID: string, requestID: string, decision: "once" | "always" | "reject") {
    await this.deps.client().permission.reply({ sessionID, requestID, decision })
  }

  async answer(sessionID: string, formID: string, answer: FormAnswer | null) {
    const client = this.deps.client()
    try {
      if (answer) await client.session.form.reply({ sessionID, formID, answer })
      else await client.session.form.cancel({ sessionID, formID })
      // Don't wait for form.replied: a missed event would leave the card up, faded, with nothing to click.
      this.deps.settled(formID, answer)
    } catch (err) {
      console.error("[ctrl] form answer failed", formID, err)
      const e = err as { message?: string; _tag?: string; status?: number }
      if (!/not ?found|404|409|conflict/i.test(`${e?._tag} ${e?.status} ${e?.message ?? err}`)) throw err
      this.deps.gone(formID)
      throw new Error("This question was already answered or withdrawn")
    }
  }

  model = {
    /** The session's model, else what opencode would use in its folder (a session that never picked one). */
    get: async (sessionID: string): Promise<ModelRef | null> => {
      const client = await this.connectedClient()
      const session = await client.session.get({ sessionID })
      if (session.model) return { providerID: session.model.providerID, id: session.model.id, variant: session.model.variant }
      const fallback = await client.model.default({ location: { directory: session.location.directory } }).catch(() => null)
      return fallback?.data ? { providerID: fallback.data.providerID, id: fallback.data.id } : null
    },
    set: async (sessionID: string, model: ModelRef) => {
      await this.deps.client().session.switchModel({
        sessionID,
        model: { providerID: String(model.providerID), id: String(model.id), ...(model.variant ? { variant: String(model.variant) } : {}) },
      })
    },
  }

  commands = {
    list: (): ChatCommand[] => COMMANDS,
    run: async (sessionID: string, name: string) => {
      if (name !== "compact") throw new Error(`Unknown command: /${name}`)
      // Queued: a turn that's running finishes first, then opencode compacts.
      await this.deps.client().session.compact({ sessionID, delivery: "queue" })
    },
  }

  /**
   * Spend so far and how full the context is. Spend: each assistant message at AI Gateway's price for its
   * model, else what opencode says it cost; titles and compactions (no message) at opencode's cost.
   */
  async stats(sessionID: string): Promise<ChatStats> {
    const client = await this.connectedClient()
    const [session, { all, newest }] = await Promise.all([client.session.get({ sessionID }), this.assistantMessages(sessionID)])
    const used = (m: Priced) => {
      const t = m.tokens
      return t ? t.input + t.output + t.reasoning + t.cache.read + t.cache.write : 0
    }
    const steps: Step[] = []
    let theirs = 0
    for (const m of all) {
      theirs += m.cost
      const t = m.tokens ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
      const usage = { input: t.input, output: t.output + t.reasoning, cacheRead: t.cache.read, cacheWrite: t.cache.write }
      const model = m.tokens && m.model ? this.deps.model?.(String(m.model.providerID), String(m.model.id)) : undefined
      steps.push({ model, usage, cost: m.cost })
    }
    const cost = Math.max(0, (session.cost ?? 0) - theirs) + spend(steps)
    // Interrupted or failed steps report zero tokens: skip back to the newest one that used some.
    const last = newest.find((m) => m.model && used(m) > 0)
    const context: ChatStats["context"] = last?.model
      ? { used: used(last), limit: await this.contextLimit(last.model, session.location.directory) }
      : null
    return { cost, context }
  }

  /**
   * Every assistant message of the session, and the newest page of them (newest first). Finished ones are
   * kept, so later calls list pages only until they reach one they know.
   */
  private async assistantMessages(sessionID: string): Promise<{ all: Priced[]; newest: Priced[] }> {
    const client = this.deps.client()
    const known = this.spent.get(sessionID) ?? new Map<string, Priced>()
    const priced = (m: Assistant): Priced => ({ model: m.model, tokens: m.tokens, cost: m.cost ?? 0 })
    const first = await client.message.list({ sessionID, limit: SPEND_PAGE, order: "desc", type: "assistant" })
    const assistants = (data: unknown) => (data as Assistant[]).filter((m) => m.type === "assistant")
    const newest = assistants(first.data)
    const done = new Map<string, Priced>()
    let running: Priced | undefined
    let page = first
    pages: for (;;) {
      for (const m of assistants(page.data)) {
        if (known.has(m.id)) break pages
        // Only the newest message can still be running; older ones are as done as they'll get.
        if (m === newest[0] && !m.time?.completed) running = priced(m)
        else done.set(m.id, priced(m))
      }
      if (!page.data.length || !page.cursor?.next) break
      page = await client.message.list({ sessionID, cursor: page.cursor.next })
    }
    // Kept only once every page is read: a failed page leaves no gap behind the messages already known.
    for (const [id, m] of done) known.set(id, m)
    this.spent.set(sessionID, known)
    return { all: [...known.values(), ...(running ? [running] : [])], newest: newest.map((m) => known.get(m.id) ?? priced(m)) }
  }

  private async contextLimit(model: ModelRef, directory: string) {
    const gateway = this.deps.model?.(String(model.providerID), String(model.id))?.context
    if (gateway) return gateway
    const key = `${model.providerID}::${model.id}`
    if (!this.contextLimits.has(key)) {
      const list = await this.deps.client().model.list({ location: { directory } }).catch(() => null)
      for (const m of list?.data ?? []) this.contextLimits.set(`${m.providerID}::${m.id}`, m.limit?.context || null)
      if (!this.contextLimits.has(key)) return null
    }
    return this.contextLimits.get(key) ?? null
  }
}
