import { HARNESSES, harnessInfo, type Harness, type HarnessInfo, type ModelRef } from "../types"

/**
 * Settings the CLI can read and write, as flat dotted keys (docs/CLI.md → settings). Keys with a
 * `<placeholder>` expand to one key per item (sound event, shortcut command, resource adapter, harness).
 */
export type SettingType =
  | { kind: "enum"; values: readonly string[] }
  | { kind: "bool" }
  | { kind: "int"; min: number; max: number }
  | { kind: "string"; nullable: true }
  | { kind: "folder" }
  | { kind: "space" }
  | { kind: "model" }
  | { kind: "sound" }
  | { kind: "accelerators" }
  | { kind: "favorites" }

export type SettingKey = { key: string; type: SettingType; description: string }

export const SETTING_KEYS: SettingKey[] = [
  { key: "appearance", type: { kind: "enum", values: ["system", "light", "dark"] }, description: "App light/dark mode" },
  { key: "fontSize", type: { kind: "int", min: 9, max: 24 }, description: "Session text size in px (terminal and chat)" },
  {
    key: "defaultHarness",
    type: { kind: "enum", values: HARNESSES.map((h) => h.id) },
    description: "Harness new sessions start with; spaces can override",
  },
  {
    key: "defaultDirectory",
    type: { kind: "folder" },
    description: "Folder new sessions start in when their space doesn't set one; null = ~",
  },
  {
    key: "defaultSpace",
    type: { kind: "space" },
    description: "Space new chats land in (⌘N, New chat, `session new` with no --space and no parent); null = no space",
  },
  {
    key: "defaultModelEnabled",
    type: { kind: "bool" },
    description: "Off: ctrl passes no model and the harness picks its own",
  },
  {
    key: "defaultModels.<harness>",
    type: { kind: "model" },
    description: "Model for new sessions of that harness (opencode, fx), used when defaultModelEnabled; spaces can override",
  },
  {
    key: "favoriteModels",
    type: { kind: "favorites" },
    description: "Starred model + variant pairs, first in the model menu (number keys 1–9 there), whichever key or provider serves them",
  },
  {
    key: "ctrlInstructions",
    type: { kind: "bool" },
    description: "Invisible instruction on opencode sessions: tells the agent it runs in ctrl, how to look around with the ctrl CLI and how to take a git worktree; spaces can override",
  },
  { key: "sounds", type: { kind: "bool" }, description: "Sounds when a session needs you, fails or finishes" },
  { key: "soundsWhenFocused", type: { kind: "bool" }, description: "Also play sounds while ctrl is focused" },
  {
    key: "remoteControl",
    type: { kind: "bool" },
    description: "Remote control: serve a web page on your Tailscale network to use ctrl from your phone",
  },
  {
    key: "keepAwake",
    type: { kind: "bool" },
    description: "Keep the Mac from sleeping while ctrl is open, so sessions and remote control keep running when the screen locks or turns off (closing a laptop's lid still sleeps it)",
  },
  {
    key: "worktreeRoot",
    type: { kind: "string", nullable: true },
    description: "Folder git worktrees are created in (`ctrl worktree up`); null = ~/.ctrl/worktrees. Worktrees that exist stay where they are",
  },
  {
    key: "worktreePoolAuto",
    type: { kind: "bool" },
    description: "Size each repo's warm worktree pool from the last 7 days of use, at most 4; off = one warm worktree per repo (repos with a fixed size keep it)",
  },
  {
    key: "worktreeCleanup",
    type: { kind: "bool" },
    description: "Every hour and after a session is archived: release the worktrees of archived and deleted sessions, remove worktree folders nothing tracks",
  },
  {
    key: "worktreeUpdateRepos",
    type: { kind: "bool" },
    description: "Every hour: fetch the repos worktrees come from and fast-forward your own checkout when it's on its base branch with nothing uncommitted",
  },
  {
    key: "soundChoices.<event>",
    type: { kind: "sound" },
    description: "Sound per event (needs-input, failed, finished): macOS sound name, absolute file path, or null",
  },
  {
    key: "shortcuts.<command>",
    type: { kind: "accelerators" },
    description: "Bindings for an app command, e.g. [\"Cmd+Shift+N\"]; [] disables it, null restores the default",
  },
  {
    key: "companion",
    type: { kind: "bool" },
    description: "ctrl Companion: always-on-top window listing the sessions that mentioned what's on screen (browser tab, Slack thread, Notion page), with a global shortcut for a new session about it",
  },
  {
    key: "adapterModes.<adapter>",
    type: { kind: "enum", values: ["off", "links", "live"] },
    description: "Resource adapter mode: off hides its links, links only, or live details",
  },
]

export function describeType(t: SettingType): string {
  switch (t.kind) {
    case "enum":
      return t.values.map((v) => JSON.stringify(v)).join(" | ")
    case "bool":
      return "boolean"
    case "int":
      return `integer ${t.min}-${t.max}`
    case "string":
      return "string | null"
    case "folder":
      return "folder path | null"
    case "space":
      return "space id | name:<name> | null"
    case "model":
      return `${HARNESSES.map((h) => `"${MODEL_FORMATS[h.modelRef]}" (${h.name})`).join(" | ")} | {providerID,id,variant?} | null`
    case "sound":
      return "system sound name | absolute path | null"
    case "accelerators":
      return "string[] | null"
    case "favorites":
      return '"<model>[#<variant>],…" | {id,variant?}[] | null (model ids without a provider, e.g. anthropic/claude-opus-5.5#high)'
  }
}

/** How each HarnessInfo.modelRef format is written. */
export const MODEL_FORMATS: Record<HarnessInfo["modelRef"], string> = {
  provider: "<provider>/<model>[#<variant>]",
  bare: "<model>[#<effort>]",
}

/**
 * "openrouter/anthropic/claude-x#high" → {providerID:"openrouter", id:"anthropic/claude-x", variant:"high"}; a "bare"
 * harness (fx) has no provider part, and gets its own id as providerID.
 */
export function parseModel(value: string, harness: Harness): ModelRef | undefined {
  const [ref, variant] = value.split("#", 2)
  if (harnessInfo(harness).modelRef === "bare") return ref ? { providerID: harness, id: ref, ...(variant ? { variant } : {}) } : undefined
  const slash = ref.indexOf("/")
  if (slash <= 0 || slash === ref.length - 1) return undefined
  return { providerID: ref.slice(0, slash), id: ref.slice(slash + 1), ...(variant ? { variant } : {}) }
}

/** Settings keys renamed since: still accepted by `settings get / set / reset`. */
export const SETTING_ALIASES: Record<string, string> = {
  defaultModel: "defaultModels.opencode",
  defaultFxModel: "defaultModels.fx",
}

export function formatModel(model: ModelRef | null | undefined): string | null {
  if (!model) return null
  const bare = HARNESSES.some((h) => h.modelRef === "bare" && h.id === model.providerID)
  const base = bare ? model.id : `${model.providerID}/${model.id}`
  return model.variant ? `${base}#${model.variant}` : base
}
