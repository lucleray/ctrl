// The state file (src/main/store.ts): defaults, migrations from older state, spaces, assignments and the
// session tree. Run with `npm test`.
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-store-test-")
let Store

before(async () => {
  ;[{ Store }] = await load(tmp, "src/main/store.ts")
})

const file = () => join(mkdtempSync(join(tmp, "state-")), "state.json")
const fresh = () => new Store(file())

describe("loading", () => {
  test("a missing or broken file starts from defaults", () => {
    const missing = fresh()
    assert.deepEqual(missing.data.spaces, [])
    assert.equal(missing.data.settings.defaultHarness, "opencode")
    assert.equal(missing.data.ui.sidebarWidth, 280)
    const path = file()
    writeFileSync(path, "{ not json")
    assert.equal(new Store(path).data.settings.appearance, "system")
  })

  test("saves and reads back", () => {
    const path = file()
    const a = new Store(path)
    const id = a.createSpace("Work")
    a.assign("ses_1", id)
    a.setSettings({ fontSize: 15 })
    const b = new Store(path)
    assert.equal(b.space(id).name, "Work")
    assert.equal(b.data.assignments.ses_1, id)
    assert.equal(b.data.settings.fontSize, 15)
  })

  test("older state migrates: disabled adapters, the default model toggle, CLI checks, the chat UI choice", () => {
    const path = file()
    writeFileSync(
      path,
      JSON.stringify({
        viewedSince: 1,
        ui: { sidebarWidth: 400 },
        settings: { disabledAdapters: ["slack"], defaultModel: { providerID: "a", id: "b" }, cliTools: [{}], soundChoices: { failed: "Ping" }, sessionView: "terminal" },
      }),
    )
    const s = new Store(path).data.settings
    assert.deepEqual(s.adapterModes, { slack: "links" })
    assert.equal(s.defaultModelEnabled, true)
    assert.equal(s.disabledAdapters, undefined)
    assert.equal(s.cliTools, undefined)
    assert.equal(s.sessionView, undefined, "sessions are always a chat now")
    assert.equal(s.soundChoices.failed, "Ping")
    assert.equal(s.soundChoices.finished, "Hero", "missing sound choices keep their default")
    assert.equal(new Store(path).data.ui.recentsCollapsed, false, "missing ui fields keep their default")
  })

  test("older state migrates: a model key per harness becomes one map, in settings and spaces", () => {
    const path = file()
    const a = { providerID: "a", id: "b" }
    const f = { providerID: "fx", id: "c", variant: "high" }
    writeFileSync(
      path,
      JSON.stringify({
        viewedSince: 1,
        settings: { defaultModel: a, defaultFxModel: null, defaultModelEnabled: true },
        spaces: [
          { id: "spc_a", name: "A", model: a, fxModel: f, modelEnabled: true },
          { id: "spc_b", name: "B", fxModel: f },
          { id: "spc_c", name: "C" },
        ],
      }),
    )
    const { settings, spaces } = new Store(path).data
    assert.deepEqual(settings.defaultModels, { opencode: a })
    assert.equal("defaultModel" in settings, false)
    assert.equal("defaultFxModel" in settings, false)
    assert.deepEqual(spaces, [
      { id: "spc_a", name: "A", models: { opencode: a, fx: f }, modelEnabled: true },
      { id: "spc_b", name: "B", models: { fx: f } },
      { id: "spc_c", name: "C" },
    ])
  })
})

describe("spaces", () => {
  test("new spaces go first; move clamps the index", () => {
    const store = fresh()
    const a = store.createSpace("A")
    const b = store.createSpace("B")
    const names = () => store.data.spaces.map((s) => s.name)
    assert.deepEqual(names(), ["B", "A"])
    store.moveSpace(b, 99)
    assert.deepEqual(names(), ["A", "B"])
    store.moveSpace(b, -5)
    assert.deepEqual(names(), ["B", "A"])
    store.moveSpace("spc_nope", 0)
    assert.equal(store.space(a).name, "A")
  })

  test("patchSpace trims names and drops blank or null fields, but never the name", () => {
    const store = fresh()
    const id = store.createSpace("A")
    store.patchSpace(id, { name: "  B  ", directory: "/x", instructions: "be nice" })
    assert.deepEqual(store.space(id), { id, name: "B", directory: "/x", instructions: "be nice" })
    store.patchSpace(id, { name: "", directory: null, instructions: "   " })
    assert.deepEqual(store.space(id), { id, name: "B" })
  })

  test("patchSpace merges models per harness; a null one clears only that harness", () => {
    const store = fresh()
    const id = store.createSpace("A")
    const m = { providerID: "p", id: "m" }
    store.patchSpace(id, { models: { opencode: m } })
    store.patchSpace(id, { models: { fx: { providerID: "fx", id: "f" } } })
    store.patchSpace(id, { models: { fx: null } })
    assert.deepEqual(store.space(id).models, { opencode: m })
    store.patchSpace(id, { models: { opencode: null } })
    assert.equal("models" in store.space(id), false)
  })

  test("deleting a space unfiles its sessions; restoring puts both back", () => {
    const store = fresh()
    const a = store.createSpace("A")
    const b = store.createSpace("B")
    store.assign("ses_1", a)
    store.assign("ses_2", b)
    const space = store.space(a)
    const index = store.data.spaces.indexOf(space)
    store.deleteSpace(a)
    assert.equal(store.space(a), undefined)
    assert.deepEqual(store.data.assignments, { ses_2: b })
    store.restoreSpace(space, index, ["ses_1"])
    assert.equal(store.data.spaces.indexOf(store.space(a)), index)
    assert.equal(store.data.assignments.ses_1, a)
    store.restoreSpace(space, 0, [])
    assert.equal(store.data.spaces.length, 2, "restoring twice is a no-op")
  })

  test("assigning to a missing space or null unfiles the session", () => {
    const store = fresh()
    const a = store.createSpace("A")
    store.assign("ses_1", a)
    store.assign("ses_1", "spc_gone")
    assert.equal(store.data.assignments.ses_1, undefined)
  })
})

describe("sessions", () => {
  test("archiving keeps the first archive time; resources restart theirs", async () => {
    const store = fresh()
    store.setArchived(["ses_1"], true)
    const at = store.data.archived.ses_1
    store.data.archived.ses_1 = at - 1000
    store.setArchived(["ses_1"], true)
    assert.equal(store.data.archived.ses_1, at - 1000)
    store.setArchived(["ses_1"], false)
    assert.equal(store.data.archived.ses_1, undefined)

    store.setResourcesArchived(["r"], true)
    store.data.archivedResources.r = 1
    store.setResourcesArchived(["r"], true)
    assert.ok(store.data.archivedResources.r > 1)
  })

  test("setParent refuses cycles, and withDescendants walks every level", () => {
    const store = fresh()
    assert.equal(store.setParent("ses_b", "ses_a"), true)
    assert.equal(store.setParent("ses_c", "ses_b"), true)
    assert.equal(store.setParent("ses_a", "ses_c"), false)
    assert.equal(store.setParent("ses_a", "ses_a"), false)
    assert.equal(store.isAncestor("ses_a", "ses_c"), true)
    assert.equal(store.isAncestor("ses_c", "ses_a"), false)
    assert.deepEqual(store.withDescendants(["ses_a"]).sort(), ["ses_a", "ses_b", "ses_c"])
    assert.equal(store.setParent("ses_b", null), true)
    assert.deepEqual(store.withDescendants(["ses_a"]), ["ses_a"])
  })

  test("isAncestor survives a cycle already in the file", () => {
    const store = fresh()
    store.data.parents = { ses_a: "ses_b", ses_b: "ses_a" }
    assert.equal(store.isAncestor("ses_x", "ses_a"), false)
  })

  test("forgetting a session drops what ctrl kept and moves its children up", () => {
    const store = fresh()
    const a = store.createSpace("A")
    store.assign("ses_mid", a)
    store.setArchived(["ses_mid"], true)
    store.setTitle("ses_mid", "pending title")
    store.setParent("ses_mid", "ses_top")
    store.setParent("ses_kid", "ses_mid")
    store.forgetSession("ses_mid")
    assert.equal(store.data.assignments.ses_mid, undefined)
    assert.equal(store.data.archived.ses_mid, undefined)
    assert.equal(store.data.titles.ses_mid, undefined)
    assert.deepEqual(store.data.parents, { ses_kid: "ses_top" })
  })

  test("the remote token is made once and persisted", () => {
    const path = file()
    const token = new Store(path).remoteToken()
    assert.match(token, /^[\w-]{32}$/)
    assert.equal(new Store(path).remoteToken(), token)
    assert.equal(JSON.parse(readFileSync(path, "utf8")).remoteToken, token)
  })
})

describe("fx chat sessions", () => {
  test("an fx session created as a chat is remembered until it's forgotten, and the file reads back", () => {
    const s = fresh()
    assert.equal(s.isFxChat("fx:a"), false)
    s.setFxChat("fx:a")
    s.setFxChat("fx:a")
    assert.equal(s.isFxChat("fx:a"), true)
    assert.equal(new Store(s.file).isFxChat("fx:a"), true)
    s.forgetSession("fx:a")
    assert.equal(s.isFxChat("fx:a"), false)
    // State saved before the flag existed loads with none.
    assert.deepEqual(fresh().data.fxChat, {})
  })
})

describe("drafts", () => {
  test("kept per session, cleared when blank, and saved", () => {
    const path = file()
    const s = new Store(path)
    assert.equal(s.setDraft("ses_1", "half a thought"), true)
    // Typing more doesn't change what the sidebar shows.
    assert.equal(s.setDraft("ses_1", "half a thought, more"), false)
    assert.equal(s.setDraft("ses_2", "   "), false)
    s.save()
    assert.deepEqual(new Store(path).data.drafts, { ses_1: "half a thought, more" })
    assert.equal(s.setDraft("ses_1", ""), true)
    assert.deepEqual(s.data.drafts, {})
  })

  test("archiving and deleting drop the draft", () => {
    const s = fresh()
    s.setDraft("ses_1", "a")
    s.setDraft("ses_2", "b")
    s.setArchived(["ses_1"], true)
    s.forgetSession("ses_2")
    assert.deepEqual(s.data.drafts, {})
  })
})

describe("unstarted sessions", () => {
  test("rekey moves everything ctrl keeps to the harness's id, children included", () => {
    const s = fresh()
    const space = s.createSpace("Work")
    const old = "fx:new-abc"
    s.addUnstarted(old, { harness: "fx", directory: "/w", created: 1 })
    s.assign(old, space)
    s.setParent(old, "ses_parent")
    s.setParent("ses_kid", old)
    s.setDraft(old, "draft")
    s.setTitle(old, "Named")
    s.setMuted([old], true)
    s.setOpen([old, "fx:other"], old)
    s.rekey(old, "fx:real")
    assert.equal(s.data.muted["fx:real"], true)
    assert.equal(s.data.assignments["fx:real"], space)
    assert.equal(s.data.parents["fx:real"], "ses_parent")
    assert.equal(s.data.parents.ses_kid, "fx:real")
    assert.equal(s.data.drafts["fx:real"], "draft")
    assert.equal(s.data.titles["fx:real"], "Named")
    assert.deepEqual(s.data.unstarted["fx:real"], { harness: "fx", directory: "/w", created: 1 })
    assert.deepEqual(s.data.open, { sessions: ["fx:real", "fx:other"], current: "fx:real" })
    assert.equal(JSON.stringify(s.data).includes(old), false)
  })

  test("withUnstarted lists new sessions until their harness has them for good", async () => {
    const [{ withUnstarted }] = await load(tmp, "src/main/unstarted.ts")
    const listed = [{ id: "ses_a", harness: "opencode", title: "A", directory: "/", updated: 5, status: "idle" }]
    const unstarted = {
      "fx:new1": { harness: "fx", directory: "/w", created: 10 },
      "fx:new2": { harness: "fx", directory: "/w", created: 3 },
      ses_a: { harness: "opencode", directory: "/", created: 1 },
    }
    const out = withUnstarted(listed, unstarted, { title: (id) => (id === "fx:new2" ? "Named" : undefined), started: (id) => id === "ses_a" })
    assert.deepEqual(
      out.sessions.map((s) => [s.id, s.title, s.updated]),
      [
        ["ses_a", "A", 5],
        ["fx:new1", "New session", 10],
        ["fx:new2", "Named", 3],
      ],
    )
    assert.deepEqual(out.started, ["ses_a"])
  })
})

describe("asked forms", () => {
  test("kept per session, once each, the newest 50, across restarts; dropped with the session", () => {
    const path = file()
    const s = new Store(path)
    const form = (id, asked) => ({ id, sessionID: "ses_a", title: "Q", fields: [], answer: null, asked })
    for (let i = 0; i < 52; i++) s.askedForms.add(form(`frm_${i}`, i))
    s.askedForms.add(form("frm_51", 51))
    const kept = new Store(path).askedForms.list("ses_a")
    assert.equal(kept.length, 50)
    assert.deepEqual([kept[0].id, kept.at(-1).id], ["frm_2", "frm_51"])
    s.forgetSession("ses_a")
    assert.deepEqual(new Store(path).askedForms.list("ses_a"), [])
  })
})
