import type { FormAnswer, FormField } from "../main/remote"

/** What the desktop chat (src/renderer/ChatView.tsx) and the phone (src/remote/client.ts) share to draw an opencode question form. */

type Value = FormAnswer[string]

/** A field shows when it isn't hidden and its `when` conditions hold for the answers so far. */
export const fieldShown = (f: FormField, answers: FormAnswer) =>
  !f.hidden && (f.when ?? []).every((w) => (answers[w.key] === w.value) === (w.op === "eq"))

export const hasValue = (v: Value | undefined) => v !== undefined && v !== "" && !(Array.isArray(v) && !v.length)

/** A required field still unanswered blocks Next and Submit (an external link has nothing to answer). */
export const missing = (f: FormField, answers: FormAnswer) => !!f.required && f.type !== "external" && !hasValue(answers[f.key])

/** The answer as the user knows it: option labels instead of values, Yes/No for booleans, null when empty. */
export function answerLabel(f: FormField, v: Value | undefined): string | null {
  if (!hasValue(v)) return null
  const label = (x: string | number | boolean) =>
    typeof x === "boolean" ? (x ? "Yes" : "No") : (f.options?.find((o) => o.value === x)?.label ?? String(x))
  return Array.isArray(v) ? v.map(label).join(", ") : label(v!)
}

/** The answers a form starts with: its fields' defaults. */
export function initialAnswers(fields: FormField[]) {
  const answers: FormAnswer = {}
  for (const f of fields) {
    const d = f.default
    if (typeof d === "string" || typeof d === "number" || typeof d === "boolean") answers[f.key] = d
    else if (Array.isArray(d)) answers[f.key] = d.filter((x): x is string => typeof x === "string")
  }
  return answers
}

/** The choices drawn as a list: a yes/no field gets its two. */
export const formPicks = (f: FormField): { value: string | boolean; label: string; description?: string }[] =>
  f.type === "boolean"
    ? [
        { value: true, label: "Yes" },
        { value: false, label: "No" },
      ]
    : (f.options ?? [])

/** A typed answer is offered when there's nothing to pick, or the form allows its own on top of the options. */
export const canType = (f: FormField, picks = formPicks(f)) =>
  f.type !== "boolean" && f.type !== "external" && (!picks.length || f.custom === true)

/** One line for what was sent, shown for a moment once the form goes away: "Exponential · Yes · 5". */
export function answerSummary(fields: FormField[], answer: FormAnswer | null) {
  if (!answer) return "Dismissed"
  const parts = fields.map((f) => answerLabel(f, answer[f.key])).filter((x): x is string => !!x)
  return parts.length ? parts.join(" · ") : "Answered"
}
