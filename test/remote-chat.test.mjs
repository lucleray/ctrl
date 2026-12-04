// opencode messages as a chat (src/main/remote-chat.ts), for the phone and the desktop chat view, against
// a fake opencode client. Run with `npm test`.
import assert from "node:assert/strict"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-chat-test-")
let chatPage, chatInbox, chatImage

before(async () => {
  ;[{ chatPage, chatInbox, chatImage }] = await load(tmp, "src/main/remote-chat.ts")
})

const t = (created, completed) => ({ created, ...(completed ? { completed } : {}) })
const png = { mime: "image/png", data: Buffer.from("img").toString("base64") }

/** A client whose message.list returns these messages (newest first, like order: "desc") and records its calls. */
function fakeClient(messages, { next = null, inbox = [] } = {}) {
  const calls = []
  return {
    calls,
    message: { list: async (q) => (calls.push(q), { data: messages, cursor: { next } }) },
    session: {
      inbox: { list: async () => ({ data: inbox }) },
      message: { get: async ({ messageID }) => ({ data: messages.find((m) => m.id === messageID) }) },
    },
  }
}

const tool = (name, input, status, extra = {}) => ({ type: "tool", name, state: { status, input, ...extra } })

const MESSAGES = [
  {
    id: "m4",
    type: "assistant",
    time: t(4),
    content: [
      { type: "reasoning", text: "first" },
      { type: "reasoning", text: "second" },
      { type: "text", text: "Here goes" },
      tool("bash", { description: "Run the tests", command: "npm test\n  --watch" }, "completed"),
      tool("bash", JSON.stringify({ command: "sleep 100" }), "completed", { metadata: { status: "running" } }),
      tool("read", { filePath: "/a/b.ts" }, "error"),
      tool("task", { prompt: "x".repeat(200) }, "running"),
    ],
  },
  { id: "m3", type: "synthetic", time: t(3), metadata: { source: "shell", state: "completed", exit: 1 }, description: "npm run build" },
  { id: "m3b", type: "synthetic", time: t(3), metadata: { source: "instructions" } },
  { id: "m2", type: "assistant", time: t(2, 2), content: [{ type: "text", text: "  " }] },
  { id: "m1", type: "user", time: t(1), text: "look", files: [png, { mime: "text/plain", data: "x" }] },
  { id: "m0", type: "user", time: t(0), text: " " },
]

describe("chatPage", () => {
  test("oldest first; empty and internal messages left out", async () => {
    const page = await chatPage(fakeClient(MESSAGES), "ses_a")
    assert.deepEqual(
      page.items.map((i) => [i.id, i.kind]),
      [
        ["m1", "user"],
        ["m3", "note"],
        ["m4", "assistant"],
      ],
    )
    assert.equal(page.items[0].images, 1)
    assert.deepEqual(page.items[1], { id: "m3", kind: "note", time: 3, source: "shell", outcome: "failed", text: "npm run build" })
  })

  test("parts: one thinking marker, tool statuses and summaries", async () => {
    const { items } = await chatPage(fakeClient(MESSAGES), "ses_a")
    const m4 = items.at(-1)
    assert.equal(m4.live, true)
    assert.deepEqual(
      m4.parts.map((p) => [p.type, p.status ?? "", p.summary ?? p.text ?? ""]),
      [
        ["reasoning", "", ""],
        ["text", "", "Here goes"],
        ["tool", "done", "Run the tests"],
        ["tool", "background", "sleep 100"],
        ["tool", "error", "/a/b.ts"],
        ["tool", "running", "x".repeat(139) + "…"],
      ],
    )
    assert.equal(m4.parts[2].command, undefined, "the phone gets no detail")
  })

  test("detail adds thinking text and full commands, for the desktop", async () => {
    const { items } = await chatPage(fakeClient(MESSAGES), "ses_a", undefined, true)
    const parts = items.at(-1).parts
    assert.equal(parts[0].text, "first\n\nsecond")
    assert.equal(parts[2].command, "npm test\n  --watch")
    assert.equal(parts[5].detail, "x".repeat(200))
  })

  test("a question: hidden while it waits, then each question with its answer", async () => {
    const questions = [
      { header: "Backoff", question: "How should retries back off?", options: [{ label: "Exponential" }] },
      { header: "Events", question: "Which events?", multiple: true, options: [] },
    ]
    const answers = { metadata: { answers: [["Exponential"], ["Failing", "Disabled"]] } }
    const msg = (...content) => [{ id: "q", type: "assistant", time: t(1, 2), content: [{ type: "text", text: "Asking" }, ...content] }]
    const parts = async (...content) => (await chatPage(fakeClient(msg(...content)), "ses_a")).items[0].parts

    assert.deepEqual((await parts(tool("question", { questions }, "running"))).map((p) => p.type), ["text"])
    assert.deepEqual((await parts(tool("question", { questions }, "completed", answers)))[1], {
      type: "question",
      status: "answered",
      title: "2 questions",
      rows: [
        { question: "How should retries back off?", answer: "Exponential" },
        { question: "Which events?", answer: "Failing, Disabled" },
      ],
    })
    const dismissed = (await parts(tool("question", { questions: [questions[0]] }, "error")))[1]
    assert.equal(dismissed.status, "dismissed")
    assert.equal(dismissed.title, "Backoff")
    assert.equal(dismissed.rows[0].answer, null)
  })

  test("a form posted on its own goes back in the chat where it was asked, as the same frozen card", async () => {
    const field = { key: "answer", type: "string", title: "Wait or split?", options: [{ value: "wait", label: "Wait (Recommended)" }] }
    const form = (id, asked, answer, extra = {}) => ({ id, sessionID: "ses_a", title: "Wait or split?", fields: [field], answer, asked, ...extra })
    const msgs = [
      { id: "m2", type: "user", time: t(30), text: "later" },
      { id: "m1", type: "assistant", time: t(10, 20), content: [{ type: "text", text: "I pinned a question" }] },
    ]
    const asked = [form("frm_1", 15, { answer: "wait" }), form("frm_2", 25, null, { title: "Two", fields: [field, { ...field, key: "b", title: "Why?" }] })]
    const { items } = await chatPage(fakeClient(msgs), "ses_a", undefined, false, asked)
    assert.deepEqual(items.map((i) => i.id), ["m1", "frm_1", "frm_2", "m2"])
    // Its one question is its title too: a plain "Question" on top. The answer shows as its option's label.
    assert.deepEqual(items[1].parts, [
      { type: "question", status: "answered", title: "Question", rows: [{ question: "Wait or split?", answer: "Wait (Recommended)" }] },
    ])
    assert.deepEqual(items[2].parts[0], {
      type: "question",
      status: "dismissed",
      title: "Two",
      rows: [
        { question: "Wait or split?", answer: null },
        { question: "Why?", answer: null },
      ],
    })

    // Pages only take the forms of their own span: the newest everything after its oldest message, an older
    // page up to when its newest message ended.
    const full = Array.from({ length: 40 }, (_, i) => ({ id: `u${i}`, type: "user", time: t(100 + i), text: "hi" }))
    const newest = await chatPage(fakeClient(full, { next: "c1" }), "ses_a", undefined, false, [form("old", 50, {}), form("new", 120, {})])
    assert.deepEqual(newest.items.filter((i) => i.id.startsWith("u") === false).map((i) => i.id), ["new"])
    const older = await chatPage(fakeClient(msgs, { next: "c0" }), "ses_a", "c1", false, [form("in", 20, {}), form("after", 50, {})])
    assert.deepEqual(older.items.map((i) => i.id), ["m1", "in", "m2"])
  })

  test("a short first page has no cursor; a cursor asks for the page before it", async () => {
    const client = fakeClient(MESSAGES, { next: "c1" })
    assert.equal((await chatPage(client, "ses_a")).cursor, null)
    assert.deepEqual(client.calls[0], { sessionID: "ses_a", limit: 40, order: "desc" })
    const full = Array.from({ length: 40 }, (_, i) => ({ id: `u${i}`, type: "user", time: t(i), text: "hi" }))
    assert.equal((await chatPage(fakeClient(full, { next: "c1" }), "ses_a")).cursor, "c1")
    await chatPage(client, "ses_a", "c0")
    assert.deepEqual(client.calls[1], { sessionID: "ses_a", cursor: "c0" })
  })

  test("stopped background work and failed turns", async () => {
    const { items } = await chatPage(
      fakeClient([
        { id: "a", type: "assistant", time: t(2, 3), error: { message: "Rate limited" }, content: [] },
        { id: "n", type: "synthetic", time: t(1), metadata: { source: "subagent", state: "cancelled" }, description: "review" },
      ]),
      "ses_a",
    )
    assert.equal(items[0].outcome, "stopped")
    assert.equal(items[1].error, "Rate limited")
  })

  test("compactions: running, done and failed, auto or by /compact", async () => {
    const { items } = await chatPage(
      fakeClient([
        { id: "c3", type: "compaction", time: t(3), status: "failed", reason: "manual", error: { type: "x", message: "Too long" } },
        { id: "c2", type: "compaction", time: t(2), status: "running", reason: "auto", summary: "", recent: "" },
        { id: "c1", type: "compaction", time: t(1), status: "completed", reason: "auto", summary: "s", recent: "r" },
      ]),
      "ses_a",
    )
    assert.deepEqual(items, [
      { id: "c1", kind: "compaction", time: 1, status: "completed", reason: "auto" },
      { id: "c2", kind: "compaction", time: 2, status: "running", reason: "auto" },
      { id: "c3", kind: "compaction", time: 3, status: "failed", reason: "manual", error: "Too long" },
    ])
  })
})

describe("inbox and images", () => {
  test("queued messages oldest first, with their image count", async () => {
    const inbox = [
      { id: 2, type: "user", time: { created: 2 }, payload: { text: "b", files: [png, png] } },
      { id: 1, type: "user", time: { created: 1 }, payload: { text: "a" } },
      { id: 3, type: "other", time: { created: 0 } },
    ]
    assert.deepEqual(await chatInbox(fakeClient([], { inbox }), "ses_a"), [
      { id: "1", text: "a", images: 0 },
      { id: "2", text: "b", images: 2 },
    ])
  })

  test("the index-th image of a message you sent, or null", async () => {
    const client = fakeClient(MESSAGES)
    const img = await chatImage(client, "ses_a", "m1", 0)
    assert.equal(img.mime, "image/png")
    assert.equal(img.body.toString(), "img")
    assert.equal(await chatImage(client, "ses_a", "m1", 1), null)
    assert.equal(await chatImage(client, "ses_a", "m4", 0), null)
  })
})
