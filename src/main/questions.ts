import { answerLabel, fieldShown } from "../shared/form"
import type { FormAnswer, FormField } from "./remote"
import type { ChatItem, ChatPart } from "./remote-chat"

/**
 * Questions an agent asked, once they're over: answered or dismissed, they stay in the conversation as a frozen
 * card, where they were asked.
 *
 * Every question reaches you as an opencode form (the card above the composer), asked one of two ways:
 *
 * - **the agent's `question` tool**: its tool call stays in the transcript, with the answers in its metadata.
 *   `toolQuestion` reads it back (src/main/remote-chat.ts, while it turns messages into chat items).
 * - **a form posted on its own** (`POST /api/session/<id>/form`, e.g. `orch ask`): nothing of it stays in the
 *   transcript, and opencode forgets it once it's settled. ctrl keeps it (`AskedForm`, in state.json) when it
 *   settles (src/main/opencode.ts), and `askedItems` puts it back in the chat at the time it was asked.
 *
 * Both end in `frozenQuestion`, so the card reads the same whichever way it was asked. A new way to ask a
 * question: turn it into a form's title, fields and answer, and draw it with `frozenQuestion` too.
 */

/** A question as the chat draws it once it's over: answer null when it was dismissed. */
export type SettledQuestion = { title: string; fields: FormField[]; answer: FormAnswer | null }

/** A form posted on its own (not the `question` tool's), kept once it settled. */
export type AskedForm = SettledQuestion & {
  id: string
  sessionID: string
  /** When it was asked: where the chat puts it */
  asked: number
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
    .filter((f) => f.asked >= from && (to === null || f.asked <= to))
    .map((f) => ({ id: f.id, kind: "assistant", time: f.asked, live: false, parts: [frozenQuestion(f)] }))
}
