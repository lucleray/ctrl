// ctrl's own question tool (src/main/questions.ts, src/main/ask.ts): the form it asks for, the questions waiting
// on you, where answered ones show in the chat, the MCP server harnesses call, and opencode's config for it.
// Run with `npm test`.
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-questions-test-")
let Q, A, Transcript, createChat

before(async () => {
  let T, C
  ;[Q, A, T, C] = await load(tmp, "src/main/questions.ts", "src/main/ask.ts", "src/main/acp/transcript.ts", "src/main/chat.ts")
  Transcript = T.Transcript
  createChat = C.createChat
})

const INPUT = {
  questions: [
    { question: "Which color?", header: "Color", options: [{ label: "Red" }, { label: "Blue", description: "The sky" }] },
    { question: "Which sizes?", options: ["S", "M"], multiple: true, custom: false },
    { question: "Anything else?" },
  ],
}

function questions() {
  const kept = new Map()
  const changes = []
  const q = new Q.Questions({
    kept: {
      list: (id) => kept.get(id) ?? [],
      add: (f) => kept.set(f.sessionID, [...(kept.get(f.sessionID) ?? []), f]),
    },
    changed: (id) => changes.push(id),
    now: () => 5,
  })
  return { q, kept, changes }
}

const askPart = (ask, status = "done") => ({ type: "tool", name: "ctrl_ask_user", summary: "", status, ask })
const reply = (...parts) => ({ id: "a1", kind: "assistant", time: 1, live: false, parts })

describe("the ask_user tool's form", () => {
  test("a field per question: options valued by label, several picks, typed answers unless custom is false", () => {
    const form = Q.askForm(INPUT)
    assert.equal(form.title, "3 questions")
    assert.deepEqual(form.fields, [
      { key: "q0", type: "string", title: "Which color?", options: [{ value: "Red", label: "Red" }, { value: "Blue", label: "Blue", description: "The sky" }], custom: true },
      { key: "q1", type: "multiselect", title: "Which sizes?", options: [{ value: "S", label: "S" }, { value: "M", label: "M" }], custom: false },
      { key: "q2", type: "string", title: "Anything else?" },
    ])
    assert.equal(Q.askForm({ questions: [INPUT.questions[0]] }).title, "Color")
    assert.equal(Q.askForm({ questions: [{ question: "  " }] }), null)
    assert.equal(Q.askForm(null), null)
  })

  test("the agent gets each question with its answer, or a dismissal as an error", () => {
    const { fields } = Q.askForm(INPUT)
    assert.deepEqual(Q.askReply(fields, { q0: "Blue", q1: ["S", "M"] }), {
      text: 'The user answered:\n- "Which color?": Blue\n- "Which sizes?": S, M\n- "Anything else?": (no answer)',
      isError: false,
    })
    assert.equal(Q.askReply(fields, null).isError, true)
  })

  test("arguments compare the same whatever their key order", () => {
    assert.equal(Q.askKey({ b: 1, a: [{ y: 1, x: 2 }] }), Q.askKey({ a: [{ x: 2, y: 1 }], b: 1 }))
  })
})

describe("Questions", () => {
  test("a question waits in its session until answered, then is kept and the call gets the answer", async () => {
    const { q, kept, changes } = questions()
    const answer = q.ask("s1", INPUT)
    assert.equal(q.waits("s1"), true)
    assert.equal(q.waits("s2"), false)
    const [pending] = q.pending("s1")
    assert.equal(pending.kind, "question")
    assert.equal(pending.title, "3 questions")
    assert.equal(q.has(pending.id), true)
    q.answer(pending.id, { q0: "Red" })
    q.answer(pending.id, { q0: "Blue" })
    assert.deepEqual(await answer, { q0: "Red" })
    assert.equal(q.waits("s1"), false)
    assert.deepEqual(kept.get("s1").map((f) => [f.answer, f.asked, f.input]), [[{ q0: "Red" }, 5, Q.askKey(INPUT)]])
    assert.deepEqual(changes, ["s1", "s1"])
  })

  test("withdrawn (the turn stopped) counts as dismissed; no question at all is refused", async () => {
    const { q, kept } = questions()
    const abort = new AbortController()
    const answer = q.ask("s1", INPUT, abort.signal)
    abort.abort()
    assert.equal(await answer, null)
    assert.equal(kept.get("s1")[0].answer, null)
    await assert.rejects(q.ask("s1", { questions: [] }), /at least one question/)
  })

  test("the chat shows nothing while it waits, then the answered card where the call is", async () => {
    const { q } = questions()
    const text = { type: "text", text: "Picked" }
    const answer = q.ask("s1", INPUT)
    assert.deepEqual(q.place("s1", [reply(askPart(INPUT, "running"), text)])[0].parts, [text])
    q.answer(q.pending("s1")[0].id, { q0: "Blue" })
    await answer
    const [card, after] = q.place("s1", [reply(askPart({ ...INPUT }), text)])[0].parts
    assert.equal(card.type, "question")
    assert.equal(card.status, "answered")
    assert.deepEqual(card.rows[0], { question: "Which color?", answer: "Blue" })
    assert.deepEqual(after, text)
  })

  test("a call ctrl has no record of: nothing while it runs, dismissed once over", () => {
    const { q } = questions()
    assert.deepEqual(q.place("s1", [reply(askPart(INPUT, "running"))])[0].parts, [])
    assert.equal(q.place("s1", [reply(askPart(INPUT, "error"))])[0].parts[0].status, "dismissed")
    const plain = [reply({ type: "tool", name: "shell", summary: "ls", status: "done" })]
    assert.equal(q.place("s1", plain), plain)
  })
})

describe("chat routing", () => {
  test("ctrl's questions come after the harness's pending, and their answers go to ctrl", async () => {
    const { q } = questions()
    const calls = []
    const harness = {
      harness: "opencode",
      sessions: [],
      problem: null,
      chat: {
        page: async () => ({ items: [reply(askPart(INPUT))], cursor: null }),
        pending: () => [{ id: "per_1", kind: "permission", detail: "x" }],
        answer: async (...args) => void calls.push(args),
      },
    }
    const chat = createChat({ source: () => harness, status: () => "idle", title: () => "", questions: q })
    const answer = q.ask("s1", INPUT)
    const pending = chat.pending("s1")
    assert.deepEqual(pending.map((p) => p.kind), ["permission", "question"])
    await chat.answer("s1", pending[1].id, { q0: "Red" })
    assert.deepEqual(await answer, { q0: "Red" })
    await chat.answer("s1", "frm_x", null)
    assert.deepEqual(calls, [["s1", "frm_x", null]])
    assert.equal((await chat.page("s1")).items[0].parts[0].type, "question")
  })
})

describe("fx's tool calls", () => {
  test("ctrl's tool carries its arguments; others don't", () => {
    const t = new Transcript(() => 1)
    t.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } })
    t.apply({
      sessionUpdate: "tool_call",
      toolCallId: "c1",
      name: "mcp_ctrl_ask_user",
      rawInput: INPUT,
      _meta: { fx: { toolCall: { mcp: { server: "ctrl", tool: "ask_user" } } } },
    })
    t.apply({ sessionUpdate: "tool_call", toolCallId: "c2", name: "mcp_other_ask_user", rawInput: INPUT, _meta: { fx: { toolCall: { mcp: { server: "other", tool: "ask_user" } } } } })
    const [, item] = t.page(undefined, true).items
    assert.deepEqual(item.parts[0].ask, INPUT)
    assert.equal(item.parts[1].ask, undefined)
  })
})

describe("AskServer", () => {
  async function server() {
    const { q } = questions()
    const s = new A.AskServer({
      questions: q,
      session: async (route, meta) => (route === "opencode" ? (meta["ai.opencode/sessionID"] ?? null) : null),
    })
    const address = await s.start()
    const rpc = (body, route = "opencode", init = {}) =>
      fetch(s.url(route), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), ...init })
    return { s, q, address, rpc }
  }
  const call = (id, sessionID, args = INPUT) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "ask_user", arguments: args, _meta: { "ai.opencode/sessionID": sessionID } } })

  test("speaks MCP: initialize, tools/list, and only under its secret", async () => {
    const { s, rpc, address } = await server()
    try {
      const init = await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } })).json()
      assert.equal(init.result.protocolVersion, "2025-11-25")
      assert.deepEqual(init.result.capabilities, { tools: {} })
      assert.equal((await rpc({ jsonrpc: "2.0", method: "notifications/initialized" })).status, 202)
      const list = await (await rpc({ jsonrpc: "2.0", id: 2, method: "tools/list" })).json()
      assert.deepEqual(list.result.tools.map((t) => t.name), ["ask_user"])
      assert.equal((await rpc({ jsonrpc: "2.0", id: 3, method: "server/discover" })).status, 200)
      assert.equal((await fetch(`http://127.0.0.1:${address.port}/wrong/opencode`, { method: "POST", body: "{}" })).status, 404)
      assert.equal((await fetch(s.url("opencode"))).status, 405)
    } finally {
      s.stop()
    }
  })

  test("a call waits for the answer; a cancelled one withdraws its question; an unknown session gets an error", async () => {
    const { s, q, rpc } = await server()
    try {
      const res = rpc(call(7, "ses_a"))
      while (!q.waits("ses_a")) await new Promise((r) => setTimeout(r, 2))
      q.answer(q.pending("ses_a")[0].id, { q0: "Blue" })
      const body = await (await res).json()
      assert.equal(body.id, 7)
      assert.equal(body.result.isError, false)
      assert.match(body.result.content[0].text, /"Which color\?": Blue/)

      const cancelled = rpc(call(8, "ses_b"))
      while (!q.waits("ses_b")) await new Promise((r) => setTimeout(r, 2))
      await rpc({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 8 } })
      assert.equal((await (await cancelled).json()).result.isError, true)
      assert.equal(q.waits("ses_b"), false)

      const unknown = await (await rpc({ ...call(9, null), params: { name: "ask_user", arguments: INPUT } })).json()
      assert.match(unknown.result.content[0].text, /which session/)
    } finally {
      s.stop()
    }
  })

  test("a harness that takes a stream gets progress while it waits, then the answer", async () => {
    const { q } = questions()
    const s = new A.AskServer({ questions: q, session: async (_r, meta) => meta["ai.opencode/sessionID"] ?? null }, 5)
    await s.start()
    try {
      const body = call(4, "ses_a")
      body.params._meta.progressToken = 4
      const res = await fetch(s.url("opencode"), {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify(body),
      })
      assert.match(res.headers.get("content-type"), /text\/event-stream/)
      const reader = res.body.getReader()
      let text = ""
      while (!text.includes("notifications/progress")) text += new TextDecoder().decode((await reader.read()).value)
      q.answer(q.pending("ses_a")[0].id, { q0: "Red" })
      for (let r = await reader.read(); !r.done; r = await reader.read()) text += new TextDecoder().decode(r.value)
      const events = text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)))
      assert.equal(events[0].params.progressToken, 4)
      const last = events.at(-1)
      assert.equal(last.id, 4)
      assert.match(last.result.content[0].text, /Red/)
    } finally {
      s.stop()
    }
  })

  test("listens where it did last time when it can", async () => {
    const { s, address } = await server()
    s.stop()
    const again = new A.AskServer({ questions: questions().q, session: async () => null })
    try {
      assert.deepEqual(await again.start(address), address)
    } finally {
      again.stop()
    }
  })
})

describe("opencode's config", () => {
  test("adds ctrl's server and turns opencode's question tool off, once; null takes both out", () => {
    const config = { mcp: { servers: { kit: { type: "local", command: ["kit"] } } }, permissions: [{ action: "read", resource: "*", effect: "allow" }] }
    const on = A.withAskServer(config, "http://127.0.0.1:1/s/opencode")
    assert.deepEqual(on.mcp.servers.ctrl, { type: "remote", url: "http://127.0.0.1:1/s/opencode", oauth: false, codemode: false, protocol: "legacy" })
    assert.deepEqual(on.permissions.at(-1), { action: "question", resource: "*", effect: "deny" })
    assert.equal(A.withAskServer(on, "http://127.0.0.1:1/s/opencode"), null)
    assert.deepEqual(A.withAskServer(on, null), config)
    assert.deepEqual(A.withAskServer(A.withAskServer({}, "http://x"), null), {})
  })

  test("written into the file, which only appears when there's something to write", () => {
    const file = join(tmp, "opencode.json")
    assert.equal(A.writeAskServer(null, file), false)
    writeFileSync(file, JSON.stringify({ model: "a/b" }))
    assert.equal(A.writeAskServer("http://x", file), true)
    assert.equal(A.writeAskServer("http://x", file), false)
    assert.equal(JSON.parse(readFileSync(file, "utf8")).mcp.servers.ctrl.url, "http://x")
    assert.equal(A.writeAskServer(null, file), true)
    assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { model: "a/b" })
    writeFileSync(file, "{ // jsonc")
    assert.throws(() => A.writeAskServer("http://x", file), /isn't plain JSON/)
  })
})
