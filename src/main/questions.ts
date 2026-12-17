import { randomUUID } from "node:crypto"
import { answerLabel, fieldShown } from "../shared/form"
import type { ChatPending, FormAnswer, FormField } from "./remote"
import type { ChatItem, ChatPart } from "./remote-chat"

/**
 * Questions an agent asks you: a form above the composer while it waits, then a frozen card in the
 * conversation once answered or dismissed.
 *
 * Agents ask through **ctrl's `ask_user` tool**, the same for every harness: ctrl serves it over MCP
 * (src/main/ask.ts) and keeps the question here (`Questions`) until you answer it, on the desktop or the phone.
 * The tool call blocks until then. Once settled, ctrl keeps it (`AskedForm` with its `input`, in state.json), and
 * the chat puts the card where the tool call is (`Questions.place`). Harnesses' own question tools are off.
 *
 * Two older ways still show, for opencode:
 *
 * - **opencode's `question` tool** (sessions from before): its tool call stays in the transcript, with the
 *   answers in its metadata. `toolQuestion` reads it back (src/main/remote-chat.ts).
 * - **a form posted on its own** (`POST /api/session/<id>/form`, e.g. `orch ask`): nothing of it stays in the
 *   transcript, and opencode forgets it once it's settled. ctrl keeps it (`AskedForm`, in state.json) when it
 *   settles (src/main/opencode.ts), and `askedItems` puts it back in the chat at the time it was asked.
 *
 * All end in `frozenQuestion`, so the card reads the same whichever way it was asked.
 */

/** A question as the chat draws it once it's over: answer null when it was dismissed. */
export type SettledQuestion = { title: string; fields: FormField[]; answer: FormAnswer | null }

/** A question kept once it settled: asked with ctrl's tool (`input` set), or a form posted on its own. */
export type AskedForm = SettledQuestion & {
  id: string
  sessionID: string
  /** When it was asked: where the chat puts a form posted on its own */
  asked: number
  /** ctrl's `ask_user` tool: its arguments (`askKey`), to find its tool call in the transcript */
  input?: string
}

/** Where ctrl keeps the forms posted on their own once they've settled (Store in the app). */
export type AskedForms = {
  list(sessionID: string): AskedForm[]
  add(form: AskedForm): void
}

/** Forms kept per session (the newest): enough for any conversation's history, and state.json stays small. */
export const ASKED_MAX = 50

/** One way to keep them, in memory (tests, and until main hands the service the Store's). */
export function memoryAskedForms(): AskedForms {
  const bySession = new Map<string, AskedForm[]>()
  return {
    list: (sessionID) => bySession.get(sessionID) ?? [],
    add: (form) => bySession.set(form.sessionID, keepAsked(bySession.get(form.sessionID) ?? [], form)),
  }
}

/** A session's list with this form in it: once (a form settles once, but ctrl may hear about it twice), the newest ASKED_MAX. */
export function keepAsked(list: AskedForm[], form: AskedForm): AskedForm[] {
  return [...list.filter((f) => f.id !== form.id), form].sort((a, b) => a.asked - b.asked).slice(-ASKED_MAX)
}

/** The card: each question shown with its answer (option labels, Yes/No), "Answered" or "Dismissed". */
export function frozenQuestion({ title, fields, answer }: SettledQuestion): Extract<ChatPart, { type: "question" }> {
  const rows = fields
    .filter((f) => f.type !== "external" && fieldShown(f, answer ?? {}))
    .map((f) => ({ question: f.title || f.description || f.key, answer: answer ? answerLabel(f, answer[f.key]) : null }))
  const answered = rows.some((r) => r.answer)
  // One question whose text is the title too (cut or not): a plain "Question" on top, not the same words twice.
  const cut = title.endsWith("…") ? title.slice(0, -1) : null
  const repeats = rows.length === 1 && (rows[0].question === title || (!!cut && rows[0].question.startsWith(cut)))
  return { type: "question", status: answered ? "answered" : "dismissed", title: repeats ? "Question" : title, rows }
}

/**
 * opencode's `question` tool call as a settled question: each question a field, `metadata.answers` (one list
 * of picked labels or typed text per question) the answer. null while it still waits.
 */
export function toolQuestion(
  input: Record<string, unknown>,
  state?: { status?: string; metadata?: Record<string, any> },
): SettledQuestion | null {
  const status = state?.status
  if (status !== "completed" && status !== "error") return null
  const questions = (Array.isArray(input.questions) ? input.questions : []) as { question?: unknown; header?: unknown }[]
  const answers = Array.isArray(state?.metadata?.answers) ? (state!.metadata!.answers as unknown[]) : []
  const fields: FormField[] = questions.map((q, i) => ({ key: `q${i}`, type: "string", title: String(q.question ?? q.header ?? "") }))
  const answer: FormAnswer = {}
  answers.forEach((a, i) => {
    const list = (Array.isArray(a) ? a : a == null ? [] : [a]).map(String).filter((x) => x.trim())
    if (list.length) answer[`q${i}`] = list
  })
  const header = typeof questions[0]?.header === "string" ? questions[0].header : ""
  const title = questions.length > 1 ? `${questions.length} questions` : header || "Question"
  return { title, fields, answer: status === "completed" ? answer : null }
}

/**
 * The forms of a page's time span as chat items, to go between its messages. `from`: the page's oldest
 * message (0 on a page that holds the whole history); `to`: when its newest one ended (null for the newest
 * page, which takes everything after `from`).
 */
export function askedItems(forms: AskedForm[], from: number, to: number | null): ChatItem[] {
  return forms
    .filter((f) => !f.input && f.asked >= from && (to === null || f.asked <= to))
    .map((f) => ({ id: f.id, kind: "assistant", time: f.asked, live: false, parts: [frozenQuestion(f)] }))
}

// ---------- ctrl's ask_user tool ----------

/** The MCP server's name in every harness: its tool is `ctrl_ask_user` in opencode, `mcp_ctrl_ask_user` in fx. */
export const ASK_SERVER = "ctrl"

/** The tool every harness gets (src/main/ask.ts serves it), in MCP's terms. */
export const ASK_TOOL = {
  name: "ask_user",
  description:
    "Ask the user one or more questions and wait for the answers. Use it whenever you need the user to decide or tell you something: " +
    "they see a form in ctrl (desktop or phone) and the call returns once they answer or dismiss it. Offer options when there are clear " +
    "choices; the user can also type their own answer unless custom is false. Don't also ask the same question in your reply.",
  inputSchema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            question: { type: "string", description: "The complete question" },
            header: { type: "string", description: "A very short label for it (max 30 chars)" },
            options: {
              type: "array",
              description: "Choices to pick from; leave out for a free-text answer",
              items: {
                type: "object",
                properties: {
                  label: { type: "string", description: "The choice, 1-5 words" },
                  description: { type: "string", description: "What picking it means" },
                },
                required: ["label"],
              },
            },
            multiple: { type: "boolean", description: "Allow picking several options (default false)" },
            custom: { type: "boolean", description: "Allow typing an answer besides the options (default true)" },
          },
          required: ["question"],
        },
      },
    },
    required: ["questions"],
  },
}

type AskQuestion = { question: string; header?: string; options: { label: string; description?: string }[]; multiple: boolean; custom: boolean }

/** The tool's arguments, as far as they make sense (a call that isn't one: no questions). */
function askQuestions(input: unknown): AskQuestion[] {
  const raw = (input as { questions?: unknown } | null)?.questions
  const list = Array.isArray(raw) ? raw : []
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "")
  return list.flatMap((q): AskQuestion[] => {
    const question = str(q?.question) || str(q?.header)
    if (!question) return []
    const options = (Array.isArray(q.options) ? q.options : []).flatMap((o: any) => {
      const label = str(typeof o === "string" ? o : o?.label)
      return label ? [{ label, ...(str(o?.description) ? { description: str(o.description) } : {}) }] : []
    })
    return [{ question, ...(str(q.header) ? { header: str(q.header) } : {}), options, multiple: q.multiple === true, custom: q.custom !== false }]
  })
}

/** The form the tool's arguments ask for: a field per question (`q0`, `q1`, …), options valued by their label. */
export function askForm(input: unknown): { title: string; fields: FormField[] } | null {
  const questions = askQuestions(input)
  if (!questions.length) return null
  const fields = questions.map((q, i): FormField => ({
    key: `q${i}`,
    type: q.multiple && q.options.length ? "multiselect" : "string",
    title: q.question,
    ...(q.options.length
      ? { options: q.options.map((o) => ({ value: o.label, label: o.label, ...(o.description ? { description: o.description } : {}) })), custom: q.custom }
      : {}),
  }))
  const title = questions.length > 1 ? `${questions.length} questions` : questions[0].header || "Question"
  return { title, fields }
}

/** What the tool returns to the agent: each question with its answer. null: dismissed. */
export function askReply(fields: FormField[], answer: FormAnswer | null): { text: string; isError: boolean } {
  if (!answer) return { text: "The user dismissed the question without answering.", isError: true }
  const lines = fields.map((f) => `- ${JSON.stringify(f.title ?? f.key)}: ${answerLabel(f, answer[f.key]) ?? "(no answer)"}`)
  return { text: `The user answered:\n${lines.join("\n")}`, isError: false }
}

/** The tool's arguments as one string, the same whichever harness echoes them back (keys sorted). */
export function askKey(input: unknown): string {
  const sorted = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sorted)
      : v && typeof v === "object"
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])]))
        : v
  return JSON.stringify(sorted(input ?? null))
}

type Waiting = AskedForm & { input: string; done: (answer: FormAnswer | null) => void }

/**
 * ctrl's questions waiting on you, whichever harness asked: the MCP server (src/main/ask.ts) asks, the chat
 * views show them as forms (chat.ts merges them with the harness's permissions) and answer them. Settled ones go
 * to `kept`, so the chat shows them where the tool call is, after a restart too.
 */
export class Questions {
  private waiting = new Map<string, Waiting>()

  constructor(
    private deps: {
      kept: AskedForms
      /** A question came, or was answered or withdrawn, in this session. */
      changed(sessionID: string): void
      now?: () => number
    },
  ) {}

  /**
   * Shows the question in the session and resolves with the answer (null: dismissed, or withdrawn through
   * `signal`, e.g. the turn was stopped). Throws when the arguments hold no question.
   */
  ask(sessionID: string, input: unknown, signal?: AbortSignal): Promise<FormAnswer | null> {
    const form = askForm(input)
    if (!form) return Promise.reject(new Error("ask_user needs at least one question"))
    return new Promise((resolve) => {
      const id = `ask_${randomUUID()}`
      const now = this.deps.now?.() ?? Date.now()
      this.waiting.set(id, { id, sessionID, ...form, answer: null, asked: now, input: askKey(input), done: resolve })
      signal?.addEventListener("abort", () => this.answer(id, null), { once: true })
      this.deps.changed(sessionID)
    })
  }

  /** Whether that form is one of ctrl's questions (else it's the harness's). */
  has(id: string) {
    return this.waiting.has(id)
  }

  /** Whether a question waits in this session: it needs you. */
  waits(sessionID: string) {
    return [...this.waiting.values()].some((w) => w.sessionID === sessionID)
  }

  /** Answers it (null: dismisses it); the tool call returns. Once: a second answer finds nothing. */
  answer(id: string, answer: FormAnswer | null) {
    const w = this.waiting.get(id)
    if (!w) return
    this.waiting.delete(id)
    const { done, ...kept } = w
    this.deps.kept.add({ ...kept, answer })
    done(answer)
    this.deps.changed(w.sessionID)
  }

  /** The forms waiting in this session, oldest first. */
  pending(sessionID: string): ChatPending[] {
    return [...this.waiting.values()]
      .filter((w) => w.sessionID === sessionID)
      .map((w) => ({ id: w.id, kind: "question", detail: `Question: ${w.title}`, title: w.title, fields: w.fields }))
  }

  /**
   * Puts each question where its tool call is (a tool part with `ask`): nothing while it waits (the form above
   * the composer is the question), then the frozen card. Calls are matched to kept questions by their arguments,
   * the newest call to the newest question. One ctrl has no record of (asked before a restart cut it short)
   * shows dismissed.
   */
  place(sessionID: string, items: ChatItem[]): ChatItem[] {
    if (!items.some((i) => i.kind === "assistant" && i.parts.some((p) => p.type === "tool" && p.ask !== undefined))) return items
    const kept = [...this.deps.kept.list(sessionID)].filter((f) => f.input)
    const waiting = [...this.waiting.values()].filter((w) => w.sessionID === sessionID)
    const out = [...items]
    for (let i = out.length - 1; i >= 0; i--) {
      const item = out[i]
      if (item.kind !== "assistant") continue
      const parts: ChatPart[] = []
      for (let j = item.parts.length - 1; j >= 0; j--) {
        const p = item.parts[j]
        if (p.type !== "tool" || p.ask === undefined) {
          parts.unshift(p)
          continue
        }
        const key = askKey(p.ask)
        const w = waiting.findLastIndex((x) => x.input === key)
        if (w >= 0) {
          waiting.splice(w, 1)
          continue
        }
        const k = kept.findLastIndex((x) => x.input === key)
        if (k >= 0) {
          parts.unshift(frozenQuestion(kept.splice(k, 1)[0]))
          continue
        }
        // Not asked yet (the harness shows the call before it reaches ctrl), or asked before ctrl restarted.
        const form = p.status === "done" || p.status === "error" ? askForm(p.ask) : null
        if (form) parts.unshift(frozenQuestion({ ...form, answer: null }))
      }
      out[i] = { ...item, parts }
    }
    return out
  }
}
