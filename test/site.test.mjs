import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { Window } from "happy-dom"

test("demo: skipping from a paused frame plays the next chapter; a playback error restores native controls", (t) => {
  const window = new Window()
  t.after(() => window.happyDOM.close())
  const { document } = window
  document.body.innerHTML = readFileSync("site/index.html", "utf8").split("<body>")[1].split("</body>")[0]
  const video = document.querySelector("video")
  video.canPlayType = () => "probably"
  window.eval(readFileSync("site/main.js", "utf8"))

  document.querySelector(".cover").click()
  video.currentTime = 9
  document.querySelector("#play").click()
  assert.equal(video.paused, true)
  assert.equal(document.querySelector("#chapter").textContent, "Search sessions")
  document.querySelector("#next").click()
  assert.equal(video.paused, false)
  assert.ok(video.currentTime > 9)
  assert.equal(document.querySelector("#chapter").textContent, "Project links")

  video.dispatchEvent(new window.Event("error"))
  assert.equal(video.controls, true)
  assert.equal(document.querySelector(".cover").hidden, true)
  assert.equal(document.querySelector(".transport").hidden, true)
})
