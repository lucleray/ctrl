// Asks a demo question form in a session of a running preview (or demo), to look at the question UI without
// waiting for an agent to ask one. Covers every field type: single pick with a typed answer, multi-select,
// yes/no, a number and free text.
// Usage: node scripts/demo/question.mjs <sandbox dir> <session id> [--short]
//   --short  a single question, no review step
import { execFileSync } from "node:child_process"
import { demoEnv, opencodeBin } from "./env.mjs"

const [dir, sessionID] = process.argv.slice(2)
if (!dir || !sessionID) throw new Error("usage: question.mjs <sandbox dir> <session id> [--short]")
const short = process.argv.includes("--short")

const pick = {
  key: "approach",
  type: "string",
  title: "How should the retries back off?",
  description: "Failed deliveries are retried by `deliverWebhook`. Each option keeps the **max 8 attempts** cap.",
  required: true,
  custom: true,
  options: [
    { value: "exponential", label: "Exponential with jitter", description: "1s, 2s, 4s… up to 1h, ±20% so retries don't line up" },
    { value: "fixed", label: "Fixed interval", description: "Every 5 minutes, simplest to reason about" },
    { value: "svix", label: "Copy Svix's schedule", description: "5s, 5m, 30m, 2h, 5h, 10h, 10h" },
  ],
}

const form = short
  ? { title: "Retry strategy", fields: [pick] }
  : {
      title: "Retry failed webhook deliveries",
      fields: [
        pick,
        {
          key: "events",
          type: "multiselect",
          title: "Which events should notify the team?",
          options: [
            { value: "failing", label: "Endpoint failing", description: "After 3 failed attempts in a row" },
            { value: "disabled", label: "Endpoint disabled", description: "Retries ran out" },
            { value: "recovered", label: "Endpoint recovered" },
          ],
        },
        { key: "disable", type: "boolean", title: "Auto-disable endpoints that keep failing?", required: true },
        { key: "days", type: "integer", title: "After how many days of failures?", placeholder: "5", when: [{ key: "disable", op: "eq", value: true }] },
        { key: "notes", type: "string", title: "Anything else I should know?", description: "Optional. Shift+Enter for a new line." },
      ],
    }

const out = execFileSync(opencodeBin(), ["api", "POST", `/api/session/${sessionID}/form`, "--data", JSON.stringify(form)], {
  env: demoEnv(dir),
  encoding: "utf8",
})
console.log(out.trim())
