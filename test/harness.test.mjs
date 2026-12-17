// Which harness new sessions go to (src/main/harness.ts), and what a new fx session is told
// (src/main/fx-instructions.ts). Run with `npm test`.
import assert from "node:assert/strict"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-harness-test-")
let creatable, pickHarness, fxInstructionsText, CTRL_INSTRUCTIONS

before(async () => {
  ;[{ creatable, pickHarness }, { fxInstructionsText }, { CTRL_INSTRUCTIONS }] = await load(
    tmp,
    "src/main/harness.ts",
    "src/main/fx-instructions.ts",
    "src/shared/ctrl-instructions.ts",
  )
})

const source = (harness, { started = true, create = true } = {}) => ({
  harness,
  sessions: [],
  problem: null,
  started,
  ...(create ? { create: async () => `${harness}-new` } : {}),
})

describe("creatable", () => {
  test("started harnesses that can create sessions, in list order", () => {
    const list = [source("opencode", { started: false }), source("fx"), source("other", { create: false })]
    assert.deepEqual(creatable(list), ["fx"])
    assert.deepEqual(creatable([source("opencode"), source("fx")]), ["opencode", "fx"])
  })
})

describe("pickHarness", () => {
  test("the wanted harness when it can take new sessions", () => {
    assert.equal(pickHarness("fx", [source("opencode"), source("fx")]), "fx")
  })

  test("else the first one that can", () => {
    assert.equal(pickHarness("fx", [source("opencode"), source("fx", { started: false })]), "opencode")
    assert.equal(pickHarness("opencode", [source("opencode", { create: false }), source("fx")]), "fx")
  })

  test("the wanted one when none can, so creating it says what's missing", () => {
    assert.equal(pickHarness("fx", [source("opencode", { started: false }), source("fx", { started: false })]), "fx")
  })
})

describe("fxInstructionsText", () => {
  test("space instructions, then the ctrl instruction", () => {
    assert.equal(fxInstructionsText({ instructions: " Be brief. ", ctrl: true }), `Be brief.\n\n${CTRL_INSTRUCTIONS}`)
    assert.equal(fxInstructionsText({ instructions: "Be brief.", ctrl: false }), "Be brief.")
  })

  test("nothing to tell: undefined", () => {
    assert.equal(fxInstructionsText({ instructions: "  ", ctrl: false }), undefined)
    assert.equal(fxInstructionsText({ ctrl: false }), undefined)
  })
})
