const $ = selector => document.querySelector(selector)
const video = $('video')
const deck = $('.deck')
const seek = $('#seek')
const play = $('#play')
const cover = $('.cover')
const expand = $('#expand')
const speed = $('#speed')
const sound = $('#sound')
const volume = $('#volume')
const captions = $('#captions')
const english = $('track').track
const chapter = $('#chapter')
const chapters = [
  [0, 'Too many tabs'],
  [5.8, 'Project spaces'],
  [16.5, 'Parallel sessions'],
  [33.5, 'Share context'],
  [41.4, 'Project links'],
]
const time = seconds => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`
const currentChapter = () => chapters.findLastIndex(([start]) => start <= video.currentTime)

function updateTime() {
  const now = video.currentTime
  const duration = video.duration || Number(seek.max)
  const poster = video.ended || (!now && video.paused)
  seek.max = duration
  seek.value = now
  seek.style.setProperty('--position', `${100 * now / duration}%`)
  seek.setAttribute('aria-valuetext', `${time(now)} of ${time(duration)}`)
  $('#elapsed').textContent = time(now)
  $('#duration').textContent = time(duration)
  cover.classList.toggle('poster', poster)
  chapter.textContent = poster ? 'Product demo' : chapters[currentChapter()][1]
}

function label(button, text) {
  button.title = text
  button.setAttribute('aria-label', text)
}

function updatePlayback() {
  deck.classList.toggle('playing', !video.paused)
  const action = video.paused ? 'Play' : 'Pause'
  label(play, action)
  cover.setAttribute('aria-label', `${action} demo`)
  updateTime()
}

function fallback() {
  video.controls = true
  cover.hidden = $('.transport').hidden = true
  chapter.textContent = 'Product demo'
}

async function start() {
  try {
    await video.play()
  } catch (error) {
    if (error.name !== 'AbortError') fallback()
  }
}

function toggle() {
  if (video.paused) start()
  else video.pause()
}

function jump(direction) {
  const next = (currentChapter() + direction + chapters.length) % chapters.length
  video.currentTime = chapters[next][0]
  start()
}

cover.onclick = play.onclick = toggle
$('#previous').onclick = () => jump(-1)
$('#next').onclick = () => jump(1)
seek.oninput = () => {
  video.currentTime = Number(seek.value)
  updateTime()
}
speed.onclick = () => {
  const rates = [1, 1.5, 2, 0.5]
  video.playbackRate = rates[(rates.indexOf(video.playbackRate) + 1) % rates.length]
  speed.textContent = `${video.playbackRate}×`
  label(speed, `Playback speed: ${speed.textContent}`)
}

function updateAudio() {
  const muted = video.muted || !video.volume
  volume.value = muted ? 0 : video.volume
  volume.style.setProperty('--position', `${100 * volume.value}%`)
  volume.setAttribute('aria-valuetext', `${Math.round(100 * volume.value)}%`)
  sound.classList.toggle('silent', muted)
  label(sound, muted ? 'Unmute' : 'Mute')
}

sound.onclick = () => {
  if (!video.volume) {
    video.volume = 1
    video.muted = false
  } else {
    video.muted = !video.muted
  }
}
volume.oninput = () => {
  video.volume = Number(volume.value)
  video.muted = false
}
video.onvolumechange = updateAudio
updateAudio()

function updateCaptions() {
  captions.setAttribute('aria-pressed', String(english.mode === 'showing'))
}
captions.onclick = () => {
  english.mode = english.mode === 'showing' ? 'disabled' : 'showing'
  updateCaptions()
}
video.textTracks.onchange = updateCaptions
updateCaptions()

expand.hidden = !document.fullscreenEnabled && !video.webkitEnterFullscreen
expand.onclick = async () => {
  if (document.fullscreenElement) await document.exitFullscreen()
  else if (document.fullscreenEnabled) await deck.requestFullscreen()
  else video.webkitEnterFullscreen()
}
document.addEventListener('fullscreenchange', () => {
  label(expand, document.fullscreenElement ? 'Exit fullscreen' : 'Enter fullscreen')
})

video.ontimeupdate = video.ondurationchange = updateTime
video.onplay = video.onpause = video.onended = updatePlayback
video.onerror = fallback
if (!video.error && video.canPlayType('video/mp4')) {
  video.controls = cover.hidden = $('.transport').hidden = false
  updatePlayback()
}

const copy = $('#copy')
const feedback = $('#feedback')
let resetCopy
copy.hidden = false
copy.onclick = async () => {
  const code = $('code')
  let copied = false
  try {
    await navigator.clipboard.writeText(code.textContent)
    copied = true
  } catch {
    // HTTP phone previews have no Clipboard API. Leave the command selected for manual copy.
    window.getSelection().selectAllChildren(code)
    copied = document.execCommand?.('copy') ?? false
  }
  copy.classList.toggle('done', copied)
  copy.querySelector('span').textContent = copied ? 'Copied' : 'Selected'
  feedback.classList.toggle('sr-only', copied)
  feedback.textContent = copied ? 'Copied install command' : 'Command selected. Copy the selection.'
  clearTimeout(resetCopy)
  resetCopy = setTimeout(() => {
    copy.classList.remove('done')
    copy.querySelector('span').textContent = 'Copy'
    feedback.textContent = ''
  }, 1800)
}

// Animate only while the logo is in view and someone is playing the demo or touching the meter.
const logo = $('.equalizer')
const mark = $('.wordmark')
const glint = $('#glint')
const reduced = matchMedia('(prefers-reduced-motion: reduce)')
const bars = [...logo.querySelectorAll('i')].map(el => ({
  el, level: Number(el.style.getPropertyValue('--level')),
}))
let pointer = null
let visible = true
let animation = 0
let last = 0

function tick(now) {
  animation = 0
  const active = visible && !reduced.matches && (pointer !== null || !video.paused)
  if (active) animation = requestAnimationFrame(tick)
  if (active && now - last < 60) return
  last = now
  const t = now / 180
  for (const [i, { el, level }] of bars.entries()) {
    let height = level
    if (active) {
      const distance = pointer === null ? Infinity : Math.abs(i / bars.length - pointer)
      const wave = Math.sin(t + i * .8) + Math.sin(t * 1.6 - i * .45)
      height += wave * level * .23 + Math.max(0, 1 - distance * 4) * 8
    }
    el.style.setProperty('--level', Math.min(20, Math.round(height)))
  }
}

function wake() {
  if (!animation) animation = requestAnimationFrame(tick)
}

logo.onpointermove = logo.onpointerdown = event => {
  if (reduced.matches) return
  const rect = mark.getBoundingClientRect()
  const x = (event.clientX - rect.left) / rect.width
  // Both meters run from the outside edge towards the lettering.
  const edge = rect.left - logo.getBoundingClientRect().left
  pointer = .5 * Math.min(1, 1 + Math.min(x, 1 - x) * rect.width / edge)
  glint.setAttribute('gradientTransform', `translate(${33 * x})`)
  wake()
}
logo.onpointercancel = logo.onpointerleave = () => {
  pointer = null
  glint.setAttribute('gradientTransform', 'translate(-5)')
}
video.addEventListener('play', wake)
reduced.addEventListener('change', wake)
new IntersectionObserver(([entry]) => {
  visible = entry.isIntersecting
  wake()
}).observe(logo)
