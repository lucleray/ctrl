// Settings → Sessions → Keep awake: one power assertion while on, released when off. Run with `npm test`.
import assert from "node:assert/strict"
import { before, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

let KeepAwake

before(async () => {
  ;[{ KeepAwake }] = await load(tmpDir("ctrl-keep-awake-test-"), "./src/main/keep-awake.ts")
})

const fakeBlocker = () => {
  const calls = []
  let next = 1
  return {
    calls,
    start: (type) => (calls.push(["start", type]), next++),
    stop: (id) => calls.push(["stop", id]),
  }
}

test("holds one assertion while on and releases it when turned off", () => {
  const blocker = fakeBlocker()
  const awake = new KeepAwake(blocker)
  awake.setEnabled(true)
  awake.setEnabled(true)
  assert.equal(awake.active, true)
  awake.setEnabled(false)
  awake.setEnabled(false)
  assert.equal(awake.active, false)
  assert.deepEqual(blocker.calls, [["start", "prevent-app-suspension"], ["stop", 1]])
})

test("off at launch takes no assertion", () => {
  const blocker = fakeBlocker()
  new KeepAwake(blocker).setEnabled(false)
  assert.deepEqual(blocker.calls, [])
})
