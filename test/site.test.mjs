import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { Window } from "happy-dom"

function player(t) {
  const window = new Window()
  t.after(() => window.happyDOM.close())
  const { document } = window
  document.body.innerHTML = readFileSync("site/index.html", "utf8").split("<body>")[1].split("</body>")[0]
  const video = document.querySelector("video")
  video.canPlayType = () => "probably"
  const track = document.querySelector("track")
  // happy-dom returns a fresh TextTrack on each read, unlike a browser.
  Object.defineProperty(track, "track", { value: track.track })
  window.eval(readFileSync("site/main.js", "utf8"))
  return { document, video, window }
}

test("demo: skipping from a paused frame plays the next chapter; a playback error restores native controls", (t) => {
  const { document, video, window } = player(t)
  document.querySelector(".cover").click()
  video.currentTime = 9
  document.querySelector("#play").click()
  assert.equal(video.paused, true)
  assert.equal(document.querySelector("#chapter").textContent, "Project spaces")
  document.querySelector("#next").click()
  assert.equal(video.paused, false)
  assert.ok(video.currentTime > 9)
  assert.equal(document.querySelector("#chapter").textContent, "Parallel sessions")

  video.dispatchEvent(new window.Event("error"))
  assert.equal(video.controls, true)
  assert.equal(document.querySelector(".cover").hidden, true)
  assert.equal(document.querySelector(".transport").hidden, true)
})

test("demo: mute preserves the listening level and captions remain enabled", (t) => {
  const { document, video, window } = player(t)
  const captions = document.querySelector("#captions")
  captions.click()
  const volume = document.querySelector("#volume")
  volume.value = "0.4"
  volume.dispatchEvent(new window.Event("input"))
  const sound = document.querySelector("#sound")
  sound.click()
  assert.equal(video.muted, true)
  sound.click()
  assert.equal(video.muted, false)
  assert.equal(video.volume, 0.4)
  assert.equal(document.querySelector("track").track.mode, "showing")
  assert.equal(captions.getAttribute("aria-pressed"), "true")
})
