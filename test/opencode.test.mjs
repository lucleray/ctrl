// OpenCodeService's full sync against a fake opencode client: recent sessions first, older ones on demand,
// and only running or recent sessions' folders asked for pending input. Run with `npm test`.
import assert from "node:assert/strict"
import { before, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-opencode-test-")
let OpenCodeService

before(async () => {
  ;[{ OpenCodeService }] = await load(tmp, "src/main/opencode.ts")
})

const DAY = 24 * 60 * 60_000

/** `count` root sessions, newest first, one day apart, each in its own folder. */
function sessions(count) {
  const now = Date.now()
  return Array.from({ length: count }, (_, i) => ({
    id: `ses_${String(i).padStart(4, "0")}`,
    title: `s${i}`,
    location: { directory: `/dir/${i}` },
    time: { created: now - i * DAY, updated: now - i * DAY - 1000 },
  }))
}

/** Pages by offset like opencode's cursors; records every call. */
function fakeClient(all, active = {}, { shells = [], subagents = {} } = {}) {
  const calls = { list: [], asked: [], shells: [], backgrounded: [], removed: [], interrupted: [] }
  const page = (from, limit = 50) => {
    const data = all.slice(from, from + limit)
    return { data, cursor: { next: from + limit < all.length ? String(from + limit) : undefined } }
  }
  const client = {
    session: {
      list: async (input) => {
        calls.list.push(input)
        return page(input.cursor ? Number(input.cursor) : 0, input.limit)
      },
      active: async () => active,
      get: async ({ sessionID }) => ({ id: sessionID, parentID: subagents[sessionID], title: `title of ${sessionID}`, time: { created: 5 } }),
      background: async ({ sessionID }) => void calls.backgrounded.push(sessionID),
      interrupt: async ({ sessionID }) => void calls.interrupted.push(sessionID),
    },
    shell: {
      list: async ({ location }) => (
        calls.shells.push(location.directory), { data: shells.filter((s) => s.cwd === location.directory) }
      ),
      remove: async ({ id, location }) => void calls.removed.push([id, location.directory]),
    },
    permission: { request: { list: async ({ location }) => (calls.asked.push(location.directory), { data: [] }) } },
    form: { list: async () => ({ data: [] }) },
    mcp: { list: async () => ({ data: [] }) },
  }
  return { client, calls }
}

function service(all, active, extra) {
  const { client, calls } = fakeClient(all, active, extra)
  const svc = new OpenCodeService(() => {})
  svc.client = client
  return { svc, calls }
}

test("full sync loads the last 30 days, asks running and recent sessions' folders, and loads older ones on demand", async () => {
  const all = sessions(700)
  const { svc, calls } = service(all, { ses_0002: { type: "running" } })
  await svc.sync()
  assert.equal(svc.sessions.length, 30)
  // The running session's folder, and the recently updated one's (a form can wait on an idle session).
  assert.deepEqual(calls.asked, ["/dir/2", "/dir/0"])
  assert.deepEqual(calls.list.map((c) => c.limit), [300])

  await svc.loadOlder()
  assert.equal(svc.sessions.length, 700)
  assert.ok(calls.list.slice(1).every((c) => c.limit === 300), "every page asks for 300")
  assert.equal(calls.list.length, 3)

  // Asked for once: free afterwards, and a re-sync brings them back.
  await svc.loadOlder()
  assert.equal(calls.list.length, 3)
  await svc.sync()
  await svc.loadOlder()
  assert.equal(svc.sessions.length, 700)
})

test("loadOlder before the first sync is remembered, and is a no-op when nothing is older", async () => {
  const { svc, calls } = service(sessions(10))
  await svc.loadOlder()
  assert.equal(calls.list.length, 0)
  await svc.sync()
  assert.equal(svc.sessions.length, 10)
  await svc.loadOlder()
  assert.equal(calls.list.length, 1)
})

test("loadOlder during a re-sync still ends with the older sessions loaded", async () => {
  const { svc } = service(sessions(400))
  await svc.sync()
  await svc.loadOlder()
  const resync = svc.sync()
  const during = svc.loadOlder()
  await Promise.all([resync, during])
  await svc.loadOlder()
  assert.equal(svc.sessions.length, 400)
})

test("background activity: shells and running subagents count towards their root session", async () => {
  const all = sessions(3).map((s, i) => ({ ...s, time: { ...s.time, updated: Date.now() - i * 60_000 } }))
  const shells = [
    { id: "sh_1", status: "running", cwd: "/dir/0", metadata: { sessionID: "ses_0000" } },
    { id: "sh_2", status: "exited", cwd: "/dir/0", metadata: { sessionID: "ses_0000" } },
    { id: "sh_3", status: "running", cwd: "/dir/1", metadata: { sessionID: "ses_sub2" } },
  ]
  // ses_sub2 is a subagent of ses_sub1, itself a subagent of ses_0001.
  const subagents = { ses_sub1: "ses_0001", ses_sub2: "ses_sub1" }
  const active = { ses_sub1: { type: "running" }, ses_sub2: { type: "running" } }
  const { svc, calls } = service(all, active, { shells, subagents })
  await svc.sync()
  assert.deepEqual(calls.shells.sort(), ["/dir/0", "/dir/1", "/dir/2"])
  assert.deepEqual(svc.activity("ses_0000"), { shells: 1, subagents: 0 })
  assert.deepEqual(svc.activity("ses_0001"), { shells: 1, subagents: 2 })
  assert.equal(svc.activity("ses_0002"), undefined)
  // Subagents never show up as sessions of their own.
  assert.equal(svc.sessions.length, 3)

  svc.apply({ type: "shell.exited", data: { id: "sh_1" } })
  assert.equal(svc.activity("ses_0000"), undefined)
  svc.apply({ type: "shell.created", data: { info: { id: "sh_4", status: "running", metadata: { sessionID: "ses_0002" } } } })
  assert.deepEqual(svc.activity("ses_0002"), { shells: 1, subagents: 0 })
})

test("shells are only listed in the folders of recently updated sessions", async () => {
  const { svc, calls } = service(sessions(5))
  await svc.sync()
  // One day apart: only the newest session was updated in the last 6 hours.
  assert.deepEqual(calls.shells, ["/dir/0"])
})

test("background: asks opencode to move what holds the turn to the background", async () => {
  const { svc, calls } = service(sessions(1))
  await svc.background("ses_0000")
  assert.deepEqual(calls.backgrounded, ["ses_0000"])
})

test("work: lists a session's shells and subagents, its subagents' included, and stops only its own", async () => {
  const all = sessions(2).map((s, i) => ({ ...s, time: { ...s.time, updated: Date.now() - i * 60_000 } }))
  const shells = [
    { id: "sh_1", status: "running", cwd: "/dir/0", command: "next dev", time: { started: 1 }, metadata: { sessionID: "ses_0000" } },
    { id: "sh_2", status: "running", cwd: "/dir/1", command: "pnpm test", time: { started: 9 }, metadata: { sessionID: "ses_sub1" } },
  ]
  const { svc, calls } = service(all, { ses_sub1: { type: "running" } }, { shells, subagents: { ses_sub1: "ses_0001" } })
  await svc.sync()
  assert.deepEqual(await svc.work.list("ses_0000"), [{ id: "sh_1", kind: "shell", title: "next dev", started: 1 }])
  // Oldest first: the subagent, then the shell it started.
  assert.deepEqual(await svc.work.list("ses_0001"), [
    { id: "ses_sub1", kind: "subagent", title: "title of ses_sub1", started: 5 },
    { id: "sh_2", kind: "shell", title: "pnpm test", started: 9 },
  ])

  // Another session's shell and subagent are left alone.
  await svc.work.stop("ses_0000", "sh_2")
  await svc.work.stop("ses_0000", "ses_sub1")
  assert.deepEqual([calls.removed, calls.interrupted], [[], []])
  await svc.work.stop("ses_0001", "sh_2")
  await svc.work.stop("ses_0001", "ses_sub1")
  assert.deepEqual(calls.removed, [["sh_2", "/dir/1"]])
  assert.deepEqual(calls.interrupted, ["ses_sub1"])
})

test("chat: every event about a session reaches the chat, and its waiting permissions are the chat's pending", () => {
  const { svc } = service([])
  const changes = []
  svc.chat.onChange = (sessionID, modelChanged) => changes.push([sessionID, modelChanged])
  svc.apply({ type: "permission.asked", data: { id: "per_1", sessionID: "ses_a", action: "bash", resources: ["npm test"] } })
  svc.apply({ type: "session.model.selected", data: { sessionID: "ses_a" } })
  svc.apply({ type: "mcp.status.changed", data: {} })
  assert.deepEqual(changes, [
    ["ses_a", false],
    ["ses_a", true],
  ])
  assert.deepEqual(svc.chat.pending("ses_a"), [{ id: "per_1", kind: "permission", detail: "Waiting for permission: bash npm test" }])
  assert.deepEqual(svc.chat.pending("ses_b"), [])
  svc.apply({ type: "permission.replied", data: { requestID: "per_1", sessionID: "ses_a" } })
  assert.deepEqual(svc.chat.pending("ses_a"), [])
})

test("chat: calls fail with a clear error while opencode isn't connected", async () => {
  const svc = new OpenCodeService(() => {})
  await assert.rejects(svc.chat.stop("ses_a"), /The opencode service isn't connected/)
})

test("a form posted on its own is kept once it settles, so the chat still shows it; the question tool's isn't", async () => {
  const { svc } = service(sessions(1))
  await svc.sync()
  const form = (id, metadata) => ({ id, sessionID: "ses_0000", title: "Wait or split?", fields: [{ key: "answer", type: "string" }], metadata })
  svc.apply({ type: "form.created", created: 42, data: { form: form("frm_own") } })
  svc.apply({ type: "form.created", created: 43, data: { form: form("frm_tool", { kind: "question", tool: { messageID: "msg_1", id: "call_1" } }) } })
  svc.apply({ type: "form.created", created: 44, data: { form: form("frm_gone") } })
  assert.equal(svc.pendingFor("ses_0000").length, 3)

  // Answered in ctrl, then opencode's event: kept once.
  svc.client.session.form = { reply: async () => {}, cancel: async () => {} }
  await svc.chat.answer("ses_0000", "frm_own", { answer: "wait" })
  svc.apply({ type: "form.replied", data: { id: "frm_own", sessionID: "ses_0000", answer: { answer: "wait" } } })
  svc.apply({ type: "form.replied", data: { id: "frm_tool", sessionID: "ses_0000", answer: { q0: "blue" } } })
  svc.apply({ type: "form.cancelled", data: { id: "frm_gone", sessionID: "ses_0000" } })
  assert.deepEqual(svc.pendingFor("ses_0000"), [])
  svc.client.message = { list: async () => ({ data: [], cursor: {} }) }
  const { items } = await svc.chat.page("ses_0000")
  assert.deepEqual(
    items.map((i) => [i.id, i.time, i.parts[0].status]),
    [
      ["frm_own", 42, "answered"],
      ["frm_gone", 44, "dismissed"],
    ],
  )
})
