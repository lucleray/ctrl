import type { BrowserWindow } from "electron"
import { SOUND_EVENTS, type SessionItem, type SessionStatus, type Settings, type SoundEvent } from "../shared/types"
import { playSound } from "./sound"

type Deps = {
  window(): BrowserWindow | undefined
  settings(): Settings
  isArchived(sessionID: string): boolean
  /** Muted sessions never play a sound (`ctrl session mute`, the sidebar's Mute sounds). */
  isMuted(sessionID: string): boolean
  /** Log instead of playing sounds (headless test runs). */
  quiet: boolean
}

/**
 * Turns session status changes into sounds. They only fire on transitions, and only while ctrl
 * isn't focused unless soundsWhenFocused is on.
 */
export class Attention {
  private previous?: Map<string, SessionStatus>

  constructor(private deps: Deps) {}

  update(sessions: SessionItem[]) {
    const visible = sessions.filter((s) => !this.deps.isArchived(s.id) && !this.deps.isMuted(s.id))

    const previous = this.previous
    this.previous = new Map(sessions.map((s) => [s.id, s.status]))
    if (!previous) return // first load: don't play for pre-existing state

    const events: SoundEvent[] = []
    for (const s of visible) {
      const before = previous.get(s.id)
      if (!before || before === s.status) continue
      if (s.status === "needs-input") events.push("needs-input")
      else if (before === "running" && s.status === "failed") events.push("failed")
      else if (before === "running" && s.status === "unread") events.push("finished")
    }
    if (events.length) this.sound(events)
  }

  /** One sound per update, for the most urgent event. */
  private sound(events: SoundEvent[]) {
    const settings = this.deps.settings()
    if (!settings.sounds) return
    if (this.deps.window()?.isFocused() && !settings.soundsWhenFocused) return
    const event = SOUND_EVENTS.find((e) => events.includes(e.id))!.id
    const choice = settings.soundChoices[event]
    if (!choice) return
    if (this.deps.quiet) console.log(`[ctrl] sound (suppressed): ${event} · ${choice}`)
    else playSound(choice)
  }
}
