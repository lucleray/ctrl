// ctrl's own `/` commands (src/main/slash.ts), against a fake host. Run with `npm test`.
import assert from "node:assert/strict"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-slash-test-")
let createSlash, findSpace

before(async () => {
  ;[{ createSlash, findSpace }] = await load(tmp, "src/main/slash.ts")
})

const SPACES = [
  { id: "spc_1", name: "ctrl" },
  { id: "spc_2", name: "Drains reliability" },
  { id: "spc_3", name: "Drains backlog" },
]

function fakeSlash({ spaces = SPACES, created = "ses_new" } = {}) {
  const calls = []
  const slash = createSlash({
    exists: (id) => id !== "ses_gone",
    spaces: () => spaces,
    archive: (id) => calls.push(["archive", id]),
    rename: async (id, title) => void calls.push(["rename", id, title]),
    move: (id, spaceID) => calls.push(["move", id, spaceID]),
    create: async (id, opts) => (calls.push(["create", id, opts]), created),
  })
  return { slash, calls }
}

describe("findSpace", () => {
  test("by id, exact name, then the one name that starts with or contains it", () => {
    assert.equal(findSpace(SPACES, "spc_3").id, "spc_3")
    assert.equal(findSpace(SPACES, "CTRL").id, "spc_1")
    assert.equal(findSpace(SPACES, "drains r").id, "spc_2")
    assert.equal(findSpace(SPACES, "backlog").id, "spc_3")
    assert.equal(findSpace(SPACES, "“ctrl”").id, "spc_1")
  })

  test("says what's wrong, with the names to pick from", () => {
    assert.throws(() => findSpace(SPACES, "drains"), /matches Drains reliability, Drains backlog/)
    assert.throws(() => findSpace(SPACES, "nope"), /No space named “nope” \(ctrl, Drains reliability, Drains backlog\)/)
    assert.throws(() => findSpace(SPACES, " "), /Name a space: \/move <space>/)
    assert.throws(() => findSpace([], "x"), /no spaces yet/)
  })
})

describe("createSlash", () => {
  test("archive and quit archive the session and leave it", async () => {
    const { slash, calls } = fakeSlash()
    assert.deepEqual(await slash.run("ses_a", "archive", "", { focus: true }), { left: true })
    assert.deepEqual(await slash.run("ses_a", "quit", "", { focus: true }), { left: true })
    assert.deepEqual(calls, [
      ["archive", "ses_a"],
      ["archive", "ses_a"],
    ])
  })

  test("rename and move need their argument", async () => {
    const { slash, calls } = fakeSlash()
    await slash.run("ses_a", "rename", "  New title ", { focus: true })
    await slash.run("ses_a", "move", "backlog", { focus: true })
    await assert.rejects(slash.run("ses_a", "rename", "", { focus: true }), /\/rename <title>/)
    await assert.rejects(slash.run("ses_a", "move", "", { focus: true }), /\/move <space>/)
    assert.deepEqual(calls, [
      ["rename", "ses_a", "New title"],
      ["move", "ses_a", "spc_3"],
    ])
  })

  test("child starts a child, new a sibling, and the new session opens", async () => {
    const { slash, calls } = fakeSlash()
    assert.deepEqual(await slash.run("ses_a", "child", " fix the tests ", { focus: true }), { open: "ses_new" })
    assert.deepEqual(await slash.run("ses_a", "new", "", { focus: false }), { open: "ses_new" })
    assert.deepEqual(calls, [
      ["create", "ses_a", { as: "child", prompt: "fix the tests", focus: true }],
      ["create", "ses_a", { as: "sibling", prompt: "", focus: false }],
    ])
    // No id yet (fx before its first prompt): it's on screen already, nothing to open.
    assert.deepEqual(await fakeSlash({ created: null }).slash.run("ses_a", "new", "", { focus: true }), {})
  })

  test("a session that's gone, or a command it doesn't have", async () => {
    const { slash, calls } = fakeSlash()
    await assert.rejects(slash.run("ses_gone", "archive", "", { focus: true }), /doesn't exist anymore/)
    await assert.rejects(slash.run("ses_a", "nope", "", { focus: true }), /Unknown command: \/nope/)
    assert.equal(slash.has("child"), true)
    assert.equal(slash.has("compact"), false)
    assert.deepEqual(calls, [])
  })
})
