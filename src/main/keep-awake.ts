// Settings → Sessions → Keep awake: holds a "prevent-app-suspension" power assertion while it's on, so the Mac
// doesn't idle-sleep when the screen locks or turns off. The display still sleeps; closing a laptop's lid
// without an external display still sleeps it (macOS doesn't let apps block that).

/** Electron's powerSaveBlocker, or a fake in tests. */
export type PowerBlocker = {
  start: (type: "prevent-app-suspension") => number
  stop: (id: number) => void
}

export class KeepAwake {
  private id: number | null = null

  constructor(private blocker: PowerBlocker) {}

  setEnabled(on: boolean) {
    if (on && this.id === null) this.id = this.blocker.start("prevent-app-suspension")
    else if (!on && this.id !== null) {
      this.blocker.stop(this.id)
      this.id = null
    }
  }

  get active() {
    return this.id !== null
  }
}
