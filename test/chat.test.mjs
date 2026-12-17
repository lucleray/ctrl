// Sessions as a chat: the router every chat view goes through (src/main/chat.ts) and opencode's side of it
// (src/main/opencode-chat.ts), against fake harnesses and a fake opencode client. Run with `npm test`.
import assert from "node:assert/strict"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-chat-route-test-")
let createChat, BACKGROUND_GRACE_MS, OpenCodeChat

before(async () => {
  ;[{ createChat, BACKGROUND_GRACE_MS }, { OpenCodeChat }] = await load(tmp, "src/main/chat.ts", "src/main/opencode-chat.ts")
})

// ---------- OpenCodeChat ----------

/** A fake opencode client that records every call as [method, input]. */
function fakeClient({ session = {}, messages = [], models = [], fallback = null, sentID = "msg_1", formError = null } = {}) {
  const calls = []
  const rec = (name, result) => async (input) => (calls.push([name, input]), typeof result === "function" ? result(input) : result)
  const client = {
    session: {
      // sentID null: opencode answers without a message
      prompt: rec("session.prompt", sentID === null ? undefined : { id: sentID }),
      compact: rec("session.compact", { id: "cmp_1" }),
      interrupt: rec("session.interrupt", undefined),
      get: rec("session.get", { location: { directory: "/proj" }, ...session }),
      switchModel: rec("session.switchModel", { ok: true }),
      form: { reply: rec("form.reply", () => { if (formError) throw formError }), cancel: rec("form.cancel", undefined) },
      inbox: { list: rec("session.inbox.list", { data: [] }) },
      message: { get: rec("session.message.get", { data: null }) },
    },
    permission: { reply: rec("permission.reply", undefined) },
    message: { list: rec("message.list", { data: messages, cursor: { next: null } }) },
    model: {
      list: rec("model.list", { data: models }),
      default: rec("model.default", () => {
        if (fallback instanceof Error) throw fallback
        return { data: fallback }
      }),
    },
  }
  return { client, calls }
}

function openCodeChat(opts) {
  const { client, calls } = fakeClient(opts)
  const pendingAsked = []
  const gone = []
  const settled = []
  const chat = new OpenCodeChat({
    client: () => client,
    pending: (id) => (pendingAsked.push(id), [{ id: "per_1", kind: "permission", detail: "Waiting for permission: bash" }]),
    asked: () => opts?.asked ?? [],
    settled: (id, answer) => settled.push([id, answer]),
    gone: (id) => gone.push(id),
    model: opts?.model,
  })
  return { chat, calls, pendingAsked, gone, settled }
}

const tokens = (n) => ({ input: n, output: 1, reasoning: 1, cache: { read: 1, write: 1 } })

describe("OpenCodeChat", () => {
  test("/compact queues a compaction (after a running turn)", async () => {
    const { chat, calls } = openCodeChat()
    assert.deepEqual(
      chat.commands.list("ses_a").map((c) => c.name),
      ["compact"],
    )
    await chat.commands.run("ses_a", "compact", "")
    assert.deepEqual(calls, [["session.compact", { sessionID: "ses_a", delivery: "queue" }]])
    await assert.rejects(chat.commands.run("ses_a", "nope", ""), /Unknown command/)
  })

  test("send steers, names attachments and marks where their placeholder sits", async () => {
    const { chat, calls } = openCodeChat()
    const text = "see [Image 1] and [PDF 2]"
    const id = await chat.send("ses_a", text, [
      { uri: "data:image/png;base64,AAA", label: "[Image 1]" },
      { uri: "data:application/pdf;base64,BBB", label: "[PDF 2]" },
      { uri: "data:image/jpeg;base64,CCC", label: "[Image 3]" },
      { uri: "data:image/webp;base64,DDD" },
    ])
    assert.equal(id, "msg_1")
    assert.deepEqual(calls, [
      [
        "session.prompt",
        {
          sessionID: "ses_a",
          text,
          delivery: "steer",
          files: [
            { uri: "data:image/png;base64,AAA", name: "photo-1.png", mention: { start: 4, end: 13, text: "[Image 1]" } },
            { uri: "data:application/pdf;base64,BBB", name: "document-2.pdf", mention: { start: 18, end: 25, text: "[PDF 2]" } },
            // Its placeholder isn't in the text, and the last has none: no mention.
            { uri: "data:image/jpeg;base64,CCC", name: "photo-3.jpeg" },
            { uri: "data:image/webp;base64,DDD", name: "photo-4.webp" },
          ],
        },
      ],
    ])
  })

  test("send without attachments sends no files", async () => {
    const { chat, calls } = openCodeChat({ sentID: null })
    assert.equal(await chat.send("ses_a", "hi", []), undefined)
    assert.deepEqual(calls, [["session.prompt", { sessionID: "ses_a", text: "hi", delivery: "steer" }]])
  })

  test("stop, reply and answer go to the session's interrupt, permission and form", async () => {
    const { chat, calls, settled } = openCodeChat()
    assert.equal(await chat.stop("ses_a"), undefined)
    await chat.reply("ses_a", "per_1", "always")
    await chat.answer("ses_a", "frm_1", { pick: "a" })
    await chat.answer("ses_a", "frm_2", null)
    assert.deepEqual(calls, [
      ["session.interrupt", { sessionID: "ses_a" }],
      ["permission.reply", { sessionID: "ses_a", requestID: "per_1", decision: "always" }],
      ["form.reply", { sessionID: "ses_a", formID: "frm_1", answer: { pick: "a" } }],
      ["form.cancel", { sessionID: "ses_a", formID: "frm_2" }],
    ])
    // Answered: the card goes right away, without waiting for opencode's event, with what was answered.
    assert.deepEqual(settled, [
      ["frm_1", { pick: "a" }],
      ["frm_2", null],
    ])
  })

  test("answering a form opencode no longer has drops its card and says so; other failures pass through", async () => {
    const missing = Object.assign(new Error("Form not found: frm_1"), { _tag: "FormNotFoundError" })
    const stale = openCodeChat({ formError: missing })
    await assert.rejects(stale.chat.answer("ses_a", "frm_1", { pick: "a" }), /already answered or withdrawn/)
    assert.deepEqual(stale.gone, ["frm_1"])

    const down = openCodeChat({ formError: new Error("socket hang up") })
    await assert.rejects(down.chat.answer("ses_a", "frm_1", { pick: "a" }), /socket hang up/)
    assert.deepEqual(down.gone, [])
  })

  test("pending comes from the service", () => {
    const { chat, pendingAsked } = openCodeChat()
    assert.equal(chat.pending("ses_a")[0].id, "per_1")
    assert.deepEqual(pendingAsked, ["ses_a"])
  })

  test("model: the session's own, else its folder's default, else null", async () => {
    const own = openCodeChat({ session: { model: { providerID: "p", id: "m", variant: "high" } } })
    assert.deepEqual(await own.chat.model.get("ses_a"), { providerID: "p", id: "m", variant: "high" })
    assert.deepEqual(own.calls.map((c) => c[0]), ["session.get"])

    const fallback = openCodeChat({ fallback: { providerID: "p2", id: "m2", extra: 1 } })
    assert.deepEqual(await fallback.chat.model.get("ses_a"), { providerID: "p2", id: "m2" })
    assert.deepEqual(fallback.calls[1], ["model.default", { location: { directory: "/proj" } }])

    assert.equal(await openCodeChat({ fallback: new Error("down") }).chat.model.get("ses_a"), null)
    assert.equal(await openCodeChat({ fallback: null }).chat.model.get("ses_a"), null)
  })

  test("model.set switches the model, with its variant only when there is one", async () => {
    const { chat, calls } = openCodeChat()
    await chat.model.set("ses_a", { providerID: "p", id: "m", variant: "low" })
    await chat.model.set("ses_a", { providerID: "p", id: "m" })
    assert.deepEqual(calls, [
      ["session.switchModel", { sessionID: "ses_a", model: { providerID: "p", id: "m", variant: "low" } }],
      ["session.switchModel", { sessionID: "ses_a", model: { providerID: "p", id: "m" } }],
    ])
  })

  test("stats: cost, and context from the newest assistant message that used tokens", async () => {
    const model = { providerID: "p", id: "m" }
    const { chat, calls } = openCodeChat({
      session: { cost: 1.5 },
      messages: [
        { id: "a3", type: "assistant", model, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } },
        { id: "u1", type: "user" },
        { id: "a2", type: "assistant", model, tokens: tokens(100) },
        { id: "a1", type: "assistant", model, tokens: tokens(1) },
      ],
      models: [{ providerID: "p", id: "m", limit: { context: 200000 } }, { providerID: "p", id: "other", limit: {} }],
    })
    assert.deepEqual(await chat.stats("ses_a"), { cost: 1.5, context: { used: 104, limit: 200000 } })
    assert.deepEqual(calls.find((c) => c[0] === "message.list")[1], { sessionID: "ses_a", limit: 50, order: "desc", type: "assistant" })
    // The model list is read once per run, whatever the number of stats.
    await chat.stats("ses_a")
    assert.equal(calls.filter((c) => c[0] === "model.list").length, 1)
  })

  test("stats: no context without a message that used tokens, and no limit for an unknown model", async () => {
    assert.deepEqual(await openCodeChat({ messages: [{ type: "user" }] }).chat.stats("ses_a"), { cost: 0, context: null })
    const unknown = openCodeChat({ messages: [{ id: "a1", type: "assistant", model: { providerID: "x", id: "y" }, tokens: tokens(10) }] })
    assert.deepEqual(await unknown.chat.stats("ses_a"), { cost: 0, context: { used: 14, limit: null } })
  })

  test("stats: spend at AI Gateway's price where it lists the model, opencode's cost elsewhere", async () => {
    const gw = { providerID: "vercel", id: "acme/fast" }
    const other = { providerID: "local", id: "llama" }
    // $1 per 1M uncached input, $10 per 1M output (reasoning too), $0.1 per 1M cache read, cache write at input
    const info = { context: 100000, price: { input: [{ min: 0, cost: 1e-6 }], output: [{ min: 0, cost: 1e-5 }], cacheRead: [{ min: 0, cost: 1e-7 }] } }
    const usage = (input, output, reasoning, read, write) => ({ input, output, reasoning, cache: { read, write } })
    const done = { created: 1, completed: 2 }
    const messages = [
      { id: "a3", type: "assistant", time: { created: 3 }, model: gw, tokens: usage(1000, 0, 0, 0, 0), cost: 0.5 },
      { id: "a2", type: "assistant", time: done, model: other, tokens: usage(10, 10, 0, 0, 0), cost: 0.25 },
      { id: "a1", type: "assistant", time: done, model: gw, tokens: usage(1000, 100, 100, 1_000_000, 1000), cost: 9 },
    ]
    const { chat, calls } = openCodeChat({
      // 0.25 more than its messages: a title or a compaction, kept at opencode's price
      session: { cost: 10 },
      messages,
      model: (providerID, id) => (providerID === "vercel" && id === "acme/fast" ? info : undefined),
    })
    // a3: 0.001, a2: 0.25 (opencode's), a1: 0.001 + 0.002 + 0.1 + 0.001, rest: 0.25
    const { cost, context } = await chat.stats("ses_a")
    assert.equal(cost.toFixed(6), "0.605000")
    // AI Gateway's context window comes first: no model list needed.
    assert.deepEqual(context, { used: 1000, limit: 100000 })
    assert.equal(calls.filter((c) => c[0] === "model.list").length, 0)
    // Finished messages are kept; the running one (a3) is read again as it grows.
    messages[0].tokens = usage(2000, 0, 0, 0, 0)
    assert.equal((await chat.stats("ses_a")).cost.toFixed(6), "0.606000")
  })

  test("stats: lists older pages until it reaches the messages it knows", async () => {
    const pages = {
      first: { data: [{ id: "a3", type: "assistant", time: { created: 3, completed: 4 }, cost: 1 }], cursor: { next: "older" } },
      older: { data: [{ id: "a2", type: "assistant", time: { created: 2, completed: 3 }, cost: 2 }, { id: "a1", type: "assistant", time: { created: 1, completed: 2 }, cost: 4 }], cursor: { next: null } },
    }
    const { client, calls } = fakeClient()
    client.message.list = async (input) => (calls.push(["message.list", input]), input.cursor ? pages[input.cursor] : pages.first)
    client.session.get = async () => ({ cost: 7, location: { directory: "/proj" } })
    const chat = new OpenCodeChat({ client: () => client, pending: () => [], model: () => undefined })
    assert.equal((await chat.stats("ses_a")).cost, 7)
    assert.equal(calls.filter((c) => c[0] === "message.list").length, 2)
    // Next time the first page reaches a known message: no older page.
    calls.length = 0
    pages.first.data.unshift({ id: "a4", type: "assistant", time: { created: 5, completed: 6 }, cost: 8 })
    client.session.get = async () => ({ cost: 15, location: { directory: "/proj" } })
    assert.equal((await chat.stats("ses_a")).cost, 15)
    assert.deepEqual(calls.map((c) => c[1].cursor ?? "first"), ["first"])
  })

  test("page asks for the newest messages, with detail when asked", async () => {
    const { chat, calls } = openCodeChat({ messages: [{ id: "m1", type: "user", time: { created: 1 }, text: "hi" }] })
    const page = await chat.page("ses_a", undefined, true)
    assert.deepEqual(page, { items: [{ id: "m1", kind: "user", time: 1, text: "hi" }], cursor: null })
    assert.deepEqual(calls, [["message.list", { sessionID: "ses_a", limit: 40, order: "desc" }]])
  })

  test("every call fails the same way while opencode isn't connected", async () => {
    const chat = new OpenCodeChat({
      client: () => {
        throw new Error("The opencode service isn't connected")
      },
      pending: () => [],
    })
    await assert.rejects(chat.send("ses_a", "hi", []), /isn't connected/)
    await assert.rejects(chat.stop("ses_a"), /isn't connected/)
    await assert.rejects(chat.stats("ses_a"), /isn't connected/)
  })
})

// ---------- createChat (the router) ----------

/** A harness chat that records calls; `inbox` lists what the session's queue holds, sentID null: send gives no id. */
function fakeHarnessChat({ inbox = [], sentID = "msg_9" } = {}) {
  const calls = []
  const rec = (name, result) => async (...args) => (calls.push([name, ...args]), result)
  return {
    calls,
    chat: {
      page: rec("page", { items: [], cursor: null }),
      pending: (id) => (calls.push(["pending", id]), [{ id: "per_1", kind: "permission", detail: "x" }]),
      send: rec("send", sentID ?? undefined),
      stop: rec("stop", undefined),
      reply: rec("reply", undefined),
      inbox: async (id) => (calls.push(["inbox", id]), inbox),
      answer: rec("answer", undefined),
      image: rec("image", { mime: "image/png", body: Buffer.from("x") }),
      model: { get: rec("model.get", { providerID: "p", id: "m" }), set: rec("model.set", undefined) },
      stats: rec("stats", { cost: 2, context: null }),
    },
  }
}

/**
 * A router over two harnesses: "op:" sessions have `harness` (a chat, maybe background), "tx:" ones have no
 * chat. Scheduled background checks wait in `scheduled` until the test runs them.
 */
function router({ harness, status = "idle", background = true, slash, media } = {}) {
  const backgrounded = []
  const scheduled = []
  const op = { harness: "opencode", sessions: [], problem: null, chat: harness.chat }
  if (background) op.background = async (id) => void backgrounded.push(id)
  const tx = { harness: "fx", sessions: [], problem: null }
  const chat = createChat({
    source: (id) => (id.startsWith("op:") ? op : id.startsWith("tx:") ? tx : undefined),
    status: () => status,
    title: (id) => `title of ${id}`,
    schedule: (run, ms) => scheduled.push({ run, ms }),
    slash,
    media,
  })
  return { chat, backgrounded, scheduled }
}

describe("createChat", () => {
  test("each call goes to the session's harness", async () => {
    const h = fakeHarnessChat({ inbox: [{ id: "q1", text: "later", images: 0 }] })
    const { chat } = router({ harness: h })
    assert.equal(chat.can("op:1"), true)
    await chat.page("op:1", "cur", true)
    await chat.page("op:1")
    assert.deepEqual(chat.pending("op:1"), [{ id: "per_1", kind: "permission", detail: "x" }])
    assert.deepEqual(await chat.inbox("op:1"), [{ id: "q1", text: "later", images: 0 }])
    await chat.stop("op:1")
    await chat.reply("op:1", "per_1", "once")
    await chat.answer("op:1", "frm_1", null)
    assert.equal((await chat.image("op:1", "m1", 0)).mime, "image/png")
    assert.deepEqual(await chat.model("op:1"), { providerID: "p", id: "m" })
    await chat.setModel("op:1", { providerID: "p", id: "n" })
    assert.deepEqual(await chat.stats("op:1"), { cost: 2, context: null })
    assert.equal(chat.title("op:1"), "title of op:1")
    assert.deepEqual(h.calls, [
      ["page", "op:1", "cur", true],
      ["page", "op:1", undefined, false],
      ["pending", "op:1"],
      ["inbox", "op:1"],
      ["stop", "op:1"],
      ["reply", "op:1", "per_1", "once"],
      ["answer", "op:1", "frm_1", null],
      ["image", "op:1", "m1", 0],
      ["model.get", "op:1"],
      ["model.set", "op:1", { providerID: "p", id: "n" }],
      ["stats", "op:1"],
    ])
  })

  test("a message that is one of the harness's / commands runs it instead of being sent", async () => {
    const h = fakeHarnessChat()
    h.chat.commands = {
      list: () => [{ name: "compact", description: "d" }],
      run: async (...args) => void h.calls.push(["run", ...args]),
    }
    const { chat } = router({ harness: h })
    assert.deepEqual(chat.commands("op:1"), [{ name: "compact", description: "d" }])
    assert.equal(await chat.send("op:1", "  /compact  ", []), undefined)
    await chat.send("op:1", "/compact keep the plan", [])
    // Not a command it has, a command with an attachment, a slash mid-text: sent as messages.
    await chat.send("op:1", "/review", [])
    await chat.send("op:1", "/compact", [{ uri: "data:image/png;base64,A", label: "[Image 1]" }])
    await chat.send("op:1", "see /compact", [])
    assert.deepEqual(
      h.calls.map((c) => c.slice(0, 3)),
      [
        ["run", "op:1", "compact"],
        ["run", "op:1", "compact"],
        ["send", "op:1", "/review"],
        ["send", "op:1", "/compact"],
        ["send", "op:1", "see /compact"],
      ],
    )
    assert.deepEqual(h.calls[0][3], "")
    assert.deepEqual(h.calls[1][3], "keep the plan")
    // No commands: harnesses without them, and sessions without a chat.
    assert.deepEqual(router({ harness: fakeHarnessChat() }).chat.commands("op:1"), [])
    assert.deepEqual(chat.commands("tx:1"), [])
  })

  test("ctrl's own / commands come after the harness's, which win a shared name", async () => {
    const h = fakeHarnessChat()
    h.chat.commands = {
      list: () => [{ name: "compact", description: "d" }],
      run: async (...args) => void h.calls.push(["run", ...args]),
    }
    const ran = []
    const slash = {
      list: () => [
        { name: "archive", description: "a" },
        { name: "compact", description: "ctrl's" },
      ],
      has: (name) => name === "archive" || name === "compact",
      run: async (...args) => (ran.push(args), { left: true }),
    }
    const { chat } = router({ harness: h, slash })
    assert.deepEqual(
      chat.commands("op:1").map((c) => c.description),
      ["d", "a"],
    )
    // From the desktop: the Mac's screen follows. From the phone: it doesn't, the phone hears what's next.
    assert.equal(await chat.send("op:1", "/archive", []), undefined)
    assert.deepEqual(await chat.command("op:1", "/archive now", [], "phone"), { left: true })
    assert.deepEqual(await chat.command("op:1", "/compact", [], "phone"), {})
    assert.equal(await chat.command("op:1", "hello", [], "phone"), null)
    assert.deepEqual(ran, [
      ["op:1", "archive", "", { focus: true }],
      ["op:1", "archive", "now", { focus: false }],
    ])
    assert.deepEqual(
      h.calls.map((c) => c[0]),
      ["run"],
    )
    // Sessions without a chat have none.
    assert.deepEqual(chat.commands("tx:1"), [])
  })

  test("pages go through the media hook (replies' images) before they go out", async () => {
    const h = fakeHarnessChat()
    h.chat.page = async () => ({ items: [{ id: "m1", kind: "assistant", time: 1, live: false, parts: [] }], cursor: "c" })
    const seen = []
    const media = async (id, items) => (seen.push(id), items.map((i) => ({ ...i, media: { "a.png": { width: 1, height: 1 } } })))
    const { chat } = router({ harness: h, media })
    const page = await chat.page("op:1")
    assert.deepEqual(seen, ["op:1"])
    assert.equal(page.cursor, "c")
    assert.deepEqual(page.items[0].media, { "a.png": { width: 1, height: 1 } })
  })

  test("a session whose harness has no chat can't open as one", async () => {
    const { chat } = router({ harness: fakeHarnessChat() })
    for (const id of ["tx:1", "unknown"]) {
      assert.equal(chat.can(id), false)
      assert.deepEqual(chat.pending(id), [])
      await assert.rejects(chat.page(id), /can't open as a chat/)
      await assert.rejects(chat.send(id, "hi", []), /can't open as a chat/)
      await assert.rejects(chat.inbox(id), /can't open as a chat/)
      await assert.rejects(chat.stats(id), /can't open as a chat/)
    }
  })

  test("a harness chat without the optional parts gets empty answers", async () => {
    const { page, pending, send, stop, reply } = fakeHarnessChat().chat
    const { chat } = router({ harness: { chat: { page, pending, send, stop, reply } } })
    assert.deepEqual(await chat.inbox("op:1"), [])
    assert.equal(await chat.image("op:1", "m1", 0), null)
    assert.equal(await chat.model("op:1"), null)
    assert.equal(await chat.setModel("op:1", { providerID: "p", id: "m" }), undefined)
    assert.deepEqual(await chat.stats("op:1"), { cost: 0, context: null })
    assert.equal(await chat.answer("op:1", "frm_1", null), undefined)
  })

  test("a message sent mid-turn that still waits after the grace period moves what holds the turn to the background", async () => {
    const h = fakeHarnessChat({ inbox: [{ id: "msg_9", text: "hi", images: 0 }] })
    const { chat, backgrounded, scheduled } = router({ harness: h, status: "running" })
    assert.equal(await chat.send("op:1", "hi", [{ uri: "data:image/png;base64,A" }]), "msg_9")
    assert.deepEqual(h.calls[0], ["send", "op:1", "hi", [{ uri: "data:image/png;base64,A" }]])
    assert.equal(scheduled.length, 1)
    assert.equal(scheduled[0].ms, BACKGROUND_GRACE_MS)
    assert.equal(BACKGROUND_GRACE_MS, 3000)
    assert.deepEqual(backgrounded, [])
    await scheduled[0].run()
    assert.deepEqual(backgrounded, ["op:1"])
  })

  test("a message the agent already read leaves the turn alone", async () => {
    const h = fakeHarnessChat({ inbox: [{ id: "other", text: "x", images: 0 }] })
    const { chat, backgrounded, scheduled } = router({ harness: h, status: "running" })
    await chat.send("op:1", "hi", [])
    await scheduled[0].run()
    assert.deepEqual(h.calls.at(-1), ["inbox", "op:1"])
    assert.deepEqual(backgrounded, [])
  })

  test("no background check for a message that starts a turn, has no id, or a harness that can't move work", async () => {
    const idle = router({ harness: fakeHarnessChat(), status: "idle" })
    await idle.chat.send("op:1", "hi", [])
    assert.equal(idle.scheduled.length, 0)

    const noID = router({ harness: fakeHarnessChat({ sentID: null }), status: "running" })
    assert.equal(await noID.chat.send("op:1", "hi", []), undefined)
    assert.equal(noID.scheduled.length, 0)

    const noBackground = router({ harness: fakeHarnessChat(), status: "running", background: false })
    await noBackground.chat.send("op:1", "hi", [])
    assert.equal(noBackground.scheduled.length, 0)

    const { page, pending, send, stop, reply } = fakeHarnessChat().chat
    const noInbox = router({ harness: { chat: { page, pending, send, stop, reply } }, status: "running" })
    await noInbox.chat.send("op:1", "hi", [])
    assert.equal(noInbox.scheduled.length, 0)
  })

  test("a failed background check is logged, not thrown", async () => {
    const h = fakeHarnessChat()
    h.chat.inbox = async () => {
      throw new Error("gone")
    }
    const { chat, backgrounded, scheduled } = router({ harness: h, status: "running" })
    await chat.send("op:1", "hi", [])
    const errors = []
    const original = console.error
    console.error = (...args) => errors.push(args.join(" "))
    try {
      await scheduled[0].run()
    } finally {
      console.error = original
    }
    assert.deepEqual(backgrounded, [])
    assert.match(errors[0], /moving to the background failed/)
  })
})
