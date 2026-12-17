// Space instructions and the ctrl instruction for fx sessions: `fx acp` takes them as a new session's system
// prompt (src/main/fx-chat.ts), kept with the session. A session keeps what it got when it was created: an edit
// reaches the space's new sessions.
import { CTRL_INSTRUCTIONS } from "../shared/ctrl-instructions"

/** What a new fx session in this space should be told. */
export type FxInstructions = { spaceID: string | null; instructions?: string; ctrl: boolean }

/** The text appended to a new fx session's system prompt, or undefined when there's nothing to tell it. */
export function fxInstructionsText({ spaceID, instructions, ctrl }: FxInstructions): string | undefined {
  const space = spaceID && instructions?.trim() ? instructions.trim() : ""
  return [space, ctrl ? CTRL_INSTRUCTIONS : ""].filter(Boolean).join("\n\n") || undefined
}
