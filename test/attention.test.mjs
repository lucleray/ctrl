// Sounds on status changes (src/main/attention.ts). Run with `npm test`.
import assert from "node:assert/strict"
import { before, describe, test } from "node:test"
import { load, tmpDir } from "./helpers.mjs"

const tmp = tmpDir("ctrl-attention-test-")
let Attention, DEFAULT_SOUND_CHOICES

before(async () => {
  ;[{ Attention }, { DEFAULT_SOUND_CHOICES }] = await load(tmp, "src/main/attention.ts", "src/shared/types.ts")
})

/** Returns the sounds it would have played. */
function attention({ muted = [] } = {}) {
  const played = []
  const a = new Attention({
    window: () => undefined,
    settings: () => ({ sounds: true, soundsWhenFocused: false, soundChoices: DEFAULT_SOUND_CHOICES }),
    isArchived: () => false,
    isMuted: (id) => muted.includes(id),
    quiet: true,
  })
  const log = console.log
  const update = (sessions) => {
    console.log = (line) => played.push(line)
    try {
      a.update(sessions.map(([id, status]) => ({ id, status })))
    } finally {
      console.log = log
    }
  }
  return { update, played }
}

describe("muted sessions", () => {
  test("a muted session plays nothing, the others still do", () => {
    const { update, played } = attention({ muted: ["ses_quiet"] })
    update([["ses_quiet", "running"], ["ses_loud", "running"]])
    update([["ses_quiet", "needs-input"], ["ses_loud", "running"]])
    assert.deepEqual(played, [])
    update([["ses_quiet", "needs-input"], ["ses_loud", "unread"]])
    assert.equal(played.length, 1)
    assert.match(played[0], /finished/)
  })
})
