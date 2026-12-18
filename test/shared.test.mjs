// Small pure helpers: keyboard shortcuts (src/shared/shortcuts.ts) and model refs (src/shared/cli/settings.ts).
// Run with `npm test`.
import assert from "node:assert/strict"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-shared-test-")
let shortcuts, settings, asks, types, history

before(async () => {
  ;[shortcuts, settings, asks, types, history] = await load(
    tmp,
    "src/shared/shortcuts.ts",
    "src/shared/cli/settings.ts",
    "src/shared/asks.ts",
    "src/shared/types.ts",
    "src/renderer/history.ts",
  )
})

describe("back / forward history", () => {
  const s = (id) => ({ kind: "session", id })
  const walk = (...pages) => pages.reduce((h, p) => history.visit(h, p), history.EMPTY_HISTORY)

  test("back and forward step like a browser; a new visit drops what was ahead", () => {
    let h = walk(s("a"), { kind: "settings", id: "appearance" }, s("b"))
    h = history.step(h, -1)
    assert.deepEqual(h.pages[h.index], { kind: "settings", id: "appearance" })
    h = history.step(h, -1)
    assert.deepEqual(h.pages[h.index], s("a"))
    assert.equal(history.step(h, -1), null)
    assert.deepEqual(history.step(h, 1).pages[1], { kind: "settings", id: "appearance" })
    h = history.visit(h, s("c"))
    assert.deepEqual(h.pages, [s("a"), s("c")])
    assert.equal(history.step(h, 1), null)
  })

  test("each settings section is a page of its own", () => {
    const h = walk({ kind: "settings", id: "appearance" }, { kind: "settings", id: "shortcuts" })
    assert.equal(h.pages.length, 2)
    assert.deepEqual(history.step(h, -1).pages[0], { kind: "settings", id: "appearance" })
  })

  test("the same page twice is one visit, and only the last 20 are kept", () => {
    assert.equal(walk(s("a"), s("a")).pages.length, 1)
    const h = walk(...Array.from({ length: 25 }, (_, i) => s(String(i))))
    assert.equal(h.pages.length, history.HISTORY_LIMIT)
    assert.deepEqual(h.pages[0], s("5"))
  })

  test("pages that can't be opened anymore are skipped", () => {
    const h = walk(s("a"), { kind: "space", id: "gone" }, s("a"), s("b"))
    const back = history.step(h, -1, (p) => p.kind !== "space")
    assert.deepEqual(back.pages[back.index], s("a"))
    const further = history.step(back, -1, (p) => p.kind !== "space")
    assert.equal(further, null, "the space is gone and the page before it is the one on screen")
  })
})

describe("harness list", () => {
  test("session ids find their harness by prefix; exactly one harness has none", () => {
    const { HARNESSES, harnessOf } = types
    assert.equal(HARNESSES.filter((h) => !h.prefix).length, 1)
    assert.equal(new Set(HARNESSES.map((h) => h.prefix)).size, HARNESSES.length)
    assert.equal(harnessOf("ses_abc"), "opencode")
    assert.equal(harnessOf("fx:abc"), "fx")
    for (const h of HARNESSES) assert.ok(h.name && h.install && h.site.url, h.id)
  })

  test("session mentions follow the harness that reads them", () => {
    const { sessionMention } = types
    assert.equal(sessionMention({ id: "fx:a", title: "Fix [x]" }, "opencode"), "@session[Fix x](fx:a)")
    assert.equal(sessionMention({ id: "ses_a", title: "Fix" }, "fx"), "session[Fix](ses_a)")
  })

  test("opencode V1 upgrades with the V2 installer", () => {
    const opencode = types.HARNESSES.find((h) => h.id === "opencode")
    assert.equal(opencode.upgrade("1.4.0"), opencode.install)
    assert.equal(opencode.upgrade("2.0.1"), "opencode upgrade")
  })
})

describe("shortcuts", () => {
  const key = (k) => ({ meta: false, control: false, alt: false, shift: false, ...k })

  test("accelFromInput: physical letters and digits, produced symbols, lone modifiers ignored", () => {
    const { accelFromInput } = shortcuts
    assert.equal(accelFromInput(key({ key: "p", code: "KeyP", meta: true, shift: true })), "Shift+Cmd+P")
    assert.equal(accelFromInput(key({ key: "π", code: "KeyP", alt: true, meta: true })), "Alt+Cmd+P")
    assert.equal(accelFromInput(key({ key: "/", code: "Slash", meta: true, shift: true })), "Shift+Cmd+/", "⇧⌘/ isn't ⌘/")
    assert.equal(accelFromInput(key({ key: "?", code: "Slash", meta: true, shift: true })), "Shift+Cmd+/")
    assert.equal(accelFromInput(key({ key: "/", code: "Slash", meta: true })), "Cmd+/")
    assert.equal(accelFromInput(key({ key: "+", code: "Equal", meta: true, shift: true })), "Cmd++")
    assert.equal(accelFromInput(key({ key: " ", code: "Space", control: true })), "Ctrl+Space")
    assert.equal(accelFromInput(key({ key: "1", code: "Digit1", meta: true })), "Cmd+1")
    assert.equal(accelFromInput(key({ key: "Meta", meta: true })), null)
  })

  test("formatAccel uses macOS symbols and order", () => {
    const { formatAccel } = shortcuts
    assert.equal(formatAccel("Shift+Cmd+R"), "⇧⌘R")
    assert.equal(formatAccel("Cmd++"), "⌘+")
    assert.equal(formatAccel("Cmd+-"), "⌘−")
    assert.equal(formatAccel("Shift+Cmd+/"), "⇧⌘/")
    assert.equal(formatAccel("Ctrl+Alt+Cmd+Space"), "⌃⌥⌘Space")
  })

  test("isUsable needs a modifier or an F-key; reserved keys say why", () => {
    const { isUsable, reservedReason } = shortcuts
    assert.equal(isUsable("A"), false)
    assert.equal(isUsable("Shift+A"), false)
    assert.equal(isUsable("F5"), true)
    assert.equal(isUsable("Alt+A"), true)
    assert.match(reservedReason("Cmd+3"), /jump to sessions/)
    assert.match(reservedReason("Cmd+Q"), /quits/)
    assert.equal(reservedReason("Cmd+P"), undefined)
  })

  test("overrides replace defaults, and an empty list unbinds", () => {
    const { commandFor, shortcutLabel, COMMANDS } = shortcuts
    assert.equal(commandFor("Cmd+K"), "palette")
    assert.equal(commandFor("Cmd+K", { palette: ["Cmd+J"] }), undefined)
    assert.equal(commandFor("Cmd+J", { palette: ["Cmd+J"] }), "palette")
    assert.equal(shortcutLabel("settings", { settings: [] }), "")
    const defaults = COMMANDS.flatMap((c) => c.defaults)
    assert.equal(new Set(defaults).size, defaults.length, "no default bound twice")
    for (const accel of defaults) assert.equal(shortcuts.reservedReason(accel), undefined, accel)
  })
})

describe("model refs", () => {
  test("parse and format round-trip, with variants", () => {
    const { parseModel, formatModel } = settings
    for (const [value, harness] of [
      ["openrouter/anthropic/claude-x#high", "opencode"],
      ["openai/gpt-5", "opencode"],
      ["gpt-5#low", "fx"],
    ])
      assert.equal(formatModel(parseModel(value, harness)), value)
    assert.deepEqual(parseModel("openrouter/anthropic/claude-x#high", "opencode"), { providerID: "openrouter", id: "anthropic/claude-x", variant: "high" })
  })

  test("bad refs are undefined", () => {
    const { parseModel, formatModel } = settings
    for (const value of ["nope", "/x", "x/", ""]) assert.equal(parseModel(value, "opencode"), undefined, value)
    assert.equal(parseModel("", "fx"), undefined)
    assert.equal(formatModel(null), null)
  })
})

describe("favorite models", () => {
  let nextFavorite, describeModel
  before(async () => {
    ;[{ nextFavorite, describe: describeModel }] = await load(tmp, "src/renderer/ModelPicker.tsx")
  })
  const model = (providerID, id, variants = []) => ({ providerID, id, name: id, providerName: providerID, released: 0, variants })
  const choices = {
    byKey: true,
    providers: [{ id: "ctrl-a", name: "a" }, { id: "ctrl-b", name: "b" }],
    models: [
      model("ctrl-a", "anthropic/opus", ["high", "xhigh"]),
      model("ctrl-a", "anthropic/fable", ["high"]),
      model("ctrl-b", "anthropic/opus", ["high", "xhigh"]),
    ],
  }
  const favorites = [{ id: "anthropic/opus", variant: "xhigh" }, { id: "anthropic/fable" }, { id: "anthropic/opus" }]

  test("goes to the next favorite through the same key, wrapping around", () => {
    const at = (id, variant) => ({ providerID: "ctrl-a", id, ...(variant ? { variant } : {}) })
    assert.deepEqual(nextFavorite(at("anthropic/opus", "xhigh"), favorites, choices), at("anthropic/fable"))
    assert.deepEqual(nextFavorite(at("anthropic/fable"), favorites, choices), at("anthropic/opus"))
    assert.deepEqual(nextFavorite(at("anthropic/opus"), favorites, choices), at("anthropic/opus", "xhigh"))
  })

  test("starts at the first favorite, and skips the ones the key doesn't have", () => {
    assert.deepEqual(nextFavorite({ providerID: "ctrl-a", id: "anthropic/opus", variant: "high" }, favorites, choices), {
      providerID: "ctrl-a",
      id: "anthropic/opus",
      variant: "xhigh",
    })
    const onB = { providerID: "ctrl-b", id: "anthropic/opus", variant: "xhigh" }
    assert.deepEqual(nextFavorite(onB, favorites, choices), { providerID: "ctrl-b", id: "anthropic/opus" })
    assert.equal(nextFavorite(onB, [], choices), null)
  })

  test("a session still on AI Gateway's own provider is the same model through the default key", () => {
    const withDefault = { ...choices, defaultProvider: "ctrl-b" }
    const { model, variant } = describeModel({ providerID: "vercel", id: "anthropic/opus", variant: "xhigh" }, withDefault)
    assert.equal(model.providerID, "ctrl-b")
    assert.equal(variant, "xhigh")
    assert.equal(describeModel({ providerID: "vercel", id: "anthropic/fable" }, withDefault).model, undefined, "ctrl-b doesn't have it")
    assert.deepEqual(nextFavorite({ providerID: "vercel", id: "anthropic/opus", variant: "xhigh" }, favorites, withDefault), {
      providerID: "ctrl-b",
      id: "anthropic/opus",
    })
  })
})

describe("favorites from sessions", () => {
  let topFavorites
  before(async () => {
    ;[{ topFavorites }] = await load(tmp, "src/main/favorites-seed.ts")
  })
  const m = (id, variant, providerID = "vercel") => ({ providerID, id, ...(variant ? { variant } : {}) })

  test("the 3 model + variant pairs the most sessions use, any provider, each in 2 sessions or more", () => {
    const sessions = [
      m("a/opus", "xhigh"), m("a/opus", "xhigh", "ctrl-key_1"), m("a/opus", "xhigh"),
      m("a/opus"), m("a/opus", "default"),
      m("a/fable", "high"), m("a/fable", "high"), m("a/fable", "high"), m("a/fable", "high"),
      m("o/gpt"), m("o/gpt"),
      m("x/grok"),
      undefined,
    ]
    assert.deepEqual(topFavorites(sessions), [{ id: "a/fable", variant: "high" }, { id: "a/opus", variant: "xhigh" }, { id: "a/opus" }])
  })

  test("nothing used twice, or no sessions: no favorites", () => {
    assert.deepEqual(topFavorites([m("a/opus"), m("a/fable")]), [])
    assert.deepEqual(topFavorites([]), [])
  })
})

describe("lockedPlaceholder", () => {
  test("nothing waiting: unlocked; a question wins over a permission", () => {
    const { lockedPlaceholder } = asks
    assert.equal(lockedPlaceholder([]), null)
    assert.equal(lockedPlaceholder([{ kind: "permission" }]), "Allow or deny the request above")
    assert.equal(lockedPlaceholder([{ kind: "permission" }, { kind: "question" }]), "Answer the question above")
  })
})

describe("question forms", () => {
  let form
  before(async () => {
    ;[form] = await load(tmp, "src/shared/form.ts")
  })
  const fields = [
    { key: "how", type: "string", title: "How?", required: true, custom: true, options: [{ value: "exp", label: "Exponential" }] },
    { key: "events", type: "multiselect", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }], default: ["a", 3] },
    { key: "off", type: "boolean", required: true, default: false },
    { key: "days", type: "integer", when: [{ key: "off", op: "eq", value: true }] },
    { key: "link", type: "external", required: true, url: "https://example.com" },
  ]

  test("defaults, conditions and what blocks Next", () => {
    const answers = form.initialAnswers(fields)
    assert.deepEqual(answers, { events: ["a"], off: false })
    assert.deepEqual(fields.filter((f) => form.fieldShown(f, answers)).map((f) => f.key), ["how", "events", "off", "link"])
    assert.ok(form.fieldShown(fields[3], { off: true }))
    assert.ok(form.missing(fields[0], answers), "required and unanswered")
    assert.ok(!form.missing(fields[4], answers), "an external link has nothing to answer")
    assert.ok(!form.hasValue([]) && !form.hasValue("") && form.hasValue(false) && form.hasValue(0))
  })

  test("labels and typed answers", () => {
    assert.equal(form.answerLabel(fields[0], "exp"), "Exponential")
    assert.equal(form.answerLabel(fields[0], "linear"), "linear", "a typed answer shows as typed")
    assert.equal(form.answerLabel(fields[1], ["a", "b"]), "A, B")
    assert.equal(form.answerLabel(fields[2], false), "No")
    assert.equal(form.answerLabel(fields[1], []), null)
    assert.deepEqual(form.formPicks(fields[2]).map((p) => p.label), ["Yes", "No"])
    assert.ok(form.canType(fields[0]) && !form.canType(fields[1]) && !form.canType(fields[2]) && form.canType(fields[3]))
  })
})
