import type { ChatPending, FormAnswer } from "../main/remote"
import type { ChatItem, ChatPage, ChatQueued } from "../main/remote-chat"
import type { CommandID, ShortcutOverrides } from "./shortcuts"
import type { WorktreeJobID, WorktreeRepoConfig, WorktreesView } from "./worktrees"

/** variant: opencode model variant, or fx reasoning effort (`--effort`); unset = the model's default */
export type ModelRef = { providerID: string; id: string; variant?: string }

/**
 * An image or PDF sent with a chat message, as a data: URL. `label` is its placeholder in the message text
 * (`[Image 1]`, `[PDF 1]`, like opencode's TUI), so the agent sees where it goes.
 */
export type ChatAttachment = { uri: string; label?: string }

/**
 * A `/` command the chat composer offers (HarnessChat.commands, or ctrl's own: src/main/slash.ts): `/name`, run
 * instead of sent as a message. `args`: what it takes after its name; `required` ones go in the box to type them
 * instead of running right away.
 */
export type ChatCommand = { name: string; description: string; args?: { hint: string; required?: boolean } }

/** The coding agent behind a session. Sessions of both kinds live side by side, even in one space. */
export type Harness = "opencode" | "fx"

/**
 * What ctrl knows about a harness without running it: shared by the main process, the renderer, the phone and
 * the CLI. What ctrl reads from a running harness is its HarnessSource (src/main/harness.ts).
 */
export type HarnessInfo = {
  id: Harness
  name: string
  /** One line on the welcome screen */
  blurb: string
  /** Shown first on the welcome screen */
  featured?: boolean
  /** Its website, linked from the welcome screen */
  site: { label: string; url: string }
  /** Shell command that installs it */
  install: string
  /** The command that updates a version too old for ctrl (HarnessCheck "outdated"); unset: `install` */
  upgrade?(version: string): string
  /**
   * What its session ids start with in ctrl ("fx:"), so they can't collide with another harness's. Unset for
   * one harness only, opencode, whose ids ("ses_…") ctrl has kept as they are since before there were others.
   */
  prefix?: string
  /**
   * Model refs in the CLI and settings: "provider" is `<provider>/<model>[#<variant>]`, "bare" is
   * `<model>[#<effort>]` for a harness whose models have no provider part (stored with the harness id as providerID).
   */
  modelRef: "provider" | "bare"
  /** Reads a leading "@" as a file attachment: session mentions go without it (sessionMention) */
  noAtMentions?: boolean
  /**
   * Its sessions run only in processes ctrl starts (no background service): the CLI says whether ctrl runs
   * one (`live`), and stops only those.
   */
  live?: boolean
}

/** Installs opencode V2 (https://opencode.ai/v2/docs/) */
export const OPENCODE_INSTALL = "curl -fsSL https://opencode.ai/v2/install | bash"
export const FX_INSTALL = "curl -fsSL https://fx.sh/setup.sh | bash"

/** Every harness ctrl runs, in the order menus and settings list them. Adding a harness: docs/HARNESSES.md. */
export const HARNESSES: HarnessInfo[] = [
  {
    id: "opencode",
    name: "opencode",
    blurb: "Open source agent with a background service, so turns keep going when ctrl quits.",
    site: { label: "opencode.ai", url: "https://opencode.ai/v2/docs/" },
    install: OPENCODE_INSTALL,
    // `opencode upgrade` on V1 only reaches the latest V1: V2 is a separate install.
    upgrade: (version) => (Number.parseInt(version, 10) < 2 ? OPENCODE_INSTALL : "opencode upgrade"),
    modelRef: "provider",
  },
  {
    id: "fx",
    name: "fx",
    blurb: "Fast, native coding agent from Vercel Labs.",
    featured: true,
    site: { label: "fx.sh", url: "https://fx.sh" },
    install: FX_INSTALL,
    prefix: "fx:",
    modelRef: "bare",
    noAtMentions: true,
    live: true,
  },
]

export const harnessInfo = (id: Harness): HarnessInfo => HARNESSES.find((h) => h.id === id)!

/** fx session ids are prefixed in ctrl ("fx:KvHksYqL8l0C"); opencode ids ("ses_…") aren't, so older state still matches. */
export const FX_PREFIX = harnessInfo("fx").prefix!

/** The harness a session id belongs to: the one whose prefix it has, else the one without a prefix. */
export const harnessOf = (sessionID: string): Harness =>
  (HARNESSES.find((h) => h.prefix && sessionID.startsWith(h.prefix)) ?? HARNESSES.find((h) => !h.prefix)!).id

/**
 * `@session[Title](id)`, which the agent reads with `ctrl session read <id>` (the ctrl skill and instruction), for
 * any kind of session. A harness that reads a leading "@" as a file attachment (fx) gets `session[Title](id)`.
 */
export function sessionMention(s: { id: string; title: string }, target: Harness) {
  const title = s.title.replace(/[[\]()\n\r]/g, " ").replace(/\s+/g, " ").trim()
  return `${harnessInfo(target).noAtMentions ? "" : "@"}session[${title}](${s.id})`
}

/** A model per harness (space and app default): each harness has its own model ids, so each gets its own pick. */
export type HarnessModels = Partial<Record<Harness, ModelRef>>

/** The map with that harness's model set, or removed for null. */
export const withModel = (models: HarnessModels | undefined, harness: Harness, model: ModelRef | null): HarnessModels => {
  const next = { ...models }
  if (model) next[harness] = model
  else delete next[harness]
  return next
}

export type ResourcesScope = "session" | "space"

/** The resources panel scope picked in this session: each session keeps its own, "session" until changed. */
export const resourcesScopeOf = (ui: UiState, sessionID: string | null): ResourcesScope =>
  sessionID && ui.spaceScopedSessions?.includes(sessionID) ? "space" : "session"

/** The UiState patch that sets one session's resources scope. */
export const resourcesScopePatch = (ui: UiState, sessionID: string, scope: ResourcesScope): Partial<UiState> => {
  const rest = (ui.spaceScopedSessions ?? []).filter((id) => id !== sessionID)
  return { spaceScopedSessions: scope === "space" ? [...rest, sessionID] : rest }
}

export type Space = {
  id: string
  name: string
  directory?: string
  collapsed?: boolean
  /** Harness new sessions in this space start with; unset = the app default */
  harness?: Harness
  /** Model new sessions in this space start with, per harness (when modelEnabled isn't false) */
  models?: HarnessModels
  /** Off: the space doesn't set a model and the app default applies. Unset = on, for older state. */
  modelEnabled?: boolean
  /** Extra instructions attached to every new session in this space (fx: its system prompt at creation, src/main/fx-instructions.ts) */
  instructions?: string
  /** ctrl instruction (CTRL_INSTRUCTIONS) on this space's opencode sessions; unset = the app setting */
  ctrlInstructions?: boolean
}

export type ModelOption = ModelRef & {
  name: string
  /** Provider display name, e.g. "Vercel AI Gateway" */
  providerName: string
  /** Model maker for gateway-style ids ("anthropic" in "anthropic/claude-…") */
  vendor?: string
  released: number
  /** Selectable variant ids, in opencode's order (fx: reasoning efforts besides auto) */
  variants: string[]
}

export type ModelChoices = {
  /** In display order: grouped by provider, then vendor, newest first */
  models: ModelOption[]
  providers: { id: string; name: string }[]
  /** Each provider is one of the AI Gateway keys saved in ctrl: the picker shows a tab per key, none for one */
  byKey?: boolean
  /** The default key's provider: a session still on AI Gateway's own provider goes through that key */
  defaultProvider?: string
}

/**
 * A model and variant to switch to in one step (Settings → favoriteModels), whichever key or provider serves
 * it: matched by model id ("anthropic/claude-opus-5.5"), so it follows a session to another key.
 */
export type FavoriteModel = { id: string; variant?: string }

export const sameFavorite = (a: FavoriteModel, b: FavoriteModel) => a.id === b.id && (a.variant ?? "") === (b.variant ?? "")

/** Space settings editable from the renderer; null clears a field. */
export type SpacePatch = {
  name?: string
  directory?: string | null
  harness?: Harness | null
  /** Merged into the space's models: a null entry clears that harness's model */
  models?: Partial<Record<Harness, ModelRef | null>>
  modelEnabled?: boolean
  instructions?: string | null
  ctrlInstructions?: boolean | null
}

/** Ordered by urgency: the first one that applies wins. */
export type SessionStatus = "needs-input" | "running" | "failed" | "unread" | "idle"

export const STATUS_RANK: Record<SessionStatus, number> = {
  "needs-input": 4,
  running: 3,
  failed: 2,
  unread: 1,
  idle: 0,
}

/** A session an agent created through the `ctrl` CLI */
export type AgentOrigin = {
  /** e.g. "opencode", "fx", "claude-code" */
  agent: string
  /** Session the agent ran in, when the CLI could tell */
  by: string | null
  at: number
}

export type SessionItem = {
  /** opencode: "ses_…" · fx: "fx:<id>" */
  id: string
  harness: Harness
  title: string
  directory: string
  updated: number
  status: SessionStatus
  /** Human-readable explanation for the tooltip, e.g. "Waiting for permission: bash" */
  statusDetail?: string
  /** fx: open in an fx outside ctrl (another terminal), so it can't be opened here */
  elsewhere?: boolean
  /** fx: made in a terminal (before every fx session was a chat), so its transcript reads but it can't continue */
  readOnly?: true
  /** Work still going on in the background. Unset when nothing runs, or the harness can't tell (src/main/harness.ts) */
  activity?: SessionActivity
}

/** Shells and subagents a session (or any of its subagents) still has running. Counts are > 0 when set. */
export type SessionActivity = { shells: number; subagents: number }

/** One of the shells and subagents SessionActivity counts. title: the shell's command, the subagent's title */
export type RunningWork = { id: string; kind: "shell" | "subagent"; title: string; started: number }

export type UiState = {
  recentsCollapsed: boolean
  archivedCollapsed: boolean
  sidebarWidth: number
  /** Right-hand resources sidebar: shown or not */
  resourcesOpen: boolean
  resourcesWidth: number
  /** The "install the skill" toast was shown at launch once already */
  skillPrompted?: boolean
  /** The "set up agents" toast (ctrl skill + ctrl command) was shown once already */
  agentsPrompted?: boolean
  /** Sessions whose children are folded in the sidebar */
  collapsedSessions?: string[]
  /** Sessions whose resources panel shows every session in their space (the rest show their own links) */
  spaceScopedSessions?: string[]
  /** The welcome screen (pick a harness) was completed; Settings → About can show it again */
  onboarded?: boolean
  /** The "watch your tools" toast was shown once already (users onboarded before tools existed) */
  toolsPrompted?: boolean
  /** Favorite models were filled in once from the models sessions use (favorites-seed.ts) */
  favoritesSeeded?: boolean
}

export type Appearance = "system" | "light" | "dark"

export type Settings = {
  appearance: Appearance
  /** Play a sound when a session needs you, finishes or fails */
  sounds: boolean
  /** Also play sounds while ctrl is focused (otherwise only in the background) */
  soundsWhenFocused: boolean
  /** Per event: a macOS system sound name (SYSTEM_SOUNDS), an absolute file path, or null for silence */
  soundChoices: Record<SoundEvent, string | null>
  /** Session text size in px: the chat view's scale (13 = 100%) */
  fontSize: number
  /** Harness for new sessions; spaces can override */
  defaultHarness: Harness
  /** Folder new sessions start in when their space doesn't set one; null = ~ */
  defaultDirectory: string | null
  /** Space new chats (⌘N, New chat) land in; null = no space. A deleted space falls back to none. */
  defaultSpace: string | null
  /** Model for new sessions per harness (spaces can override), used when defaultModelEnabled */
  defaultModels: HarnessModels
  /** Off: ctrl passes no model and the harness's own default applies */
  defaultModelEnabled: boolean
  /** Starred model + variant pairs, first in the model menu (number keys 1–9 there) */
  favoriteModels: FavoriteModel[]
  /** Attach the ctrl instruction (CTRL_INSTRUCTIONS) to opencode sessions; spaces can override */
  ctrlInstructions: boolean
  /** Rebound shortcuts; commands not listed use their defaults */
  shortcuts: ShortcutOverrides
  /** Per resource adapter id; adapters not listed use defaultAdapterMode */
  adapterModes: Record<string, AdapterMode>
  /** ctrl Companion: always-on-top window with the sessions that mentioned what's on screen (src/companion), macOS only */
  companion: boolean
  /** Remote control: a web page on your Tailscale network to use ctrl from your phone (src/main/remote.ts) */
  remoteControl: boolean
  /** Keep the Mac from sleeping while ctrl is open, so sessions and remote control keep running when the screen locks or turns off (src/main/keep-awake.ts) */
  keepAwake: boolean
  /** Folder git worktrees are created in (src/main/worktrees); null = ~/.ctrl/worktrees */
  worktreeRoot: string | null
  /** Size each repo's warm pool from how often its worktrees are taken; off = one warm worktree per repo */
  worktreePoolAuto: boolean
  /** Release the worktrees of archived and deleted sessions, and remove worktree folders nothing tracks */
  worktreeCleanup: boolean
  /** Fetch your own checkouts every hour and fast-forward their base branch when it's safe */
  worktreeUpdateRepos: boolean
}



/**
 * The remote control server. on: listening on a Tailscale address, `urls` open it on the phone (they carry
 * the access token) · local: no Tailscale address, so only this Mac can reach it · error: couldn't listen
 */
export type RemoteStatus =
  | { state: "off" }
  | { state: "on" | "local"; urls: string[]; port: number }
  | { state: "error"; detail: string }

export const FONT_SIZE = { min: 9, max: 24, default: 13 }

/** Session transitions that can play a sound, most urgent first. */
export type SoundEvent = "needs-input" | "failed" | "finished"

export const SOUND_EVENTS: { id: SoundEvent; label: string }[] = [
  { id: "needs-input", label: "Needs your input" },
  { id: "failed", label: "Failed" },
  { id: "finished", label: "Finished" },
]

/** In /System/Library/Sounds/<name>.aiff */
export const SYSTEM_SOUNDS = [
  "Basso", "Blow", "Bottle", "Frog", "Funk", "Glass", "Hero",
  "Morse", "Ping", "Pop", "Purr", "Sosumi", "Submarine", "Tink",
]

export const DEFAULT_SOUND_CHOICES: Record<SoundEvent, string | null> = {
  "needs-input": "Glass",
  failed: "Basso",
  finished: "Hero",
}

/** Whether a usable harness CLI is installed (opencode: ctrl only connects to its service once it's "ok"). */
export type HarnessCheck =
  | { state: "checking" }
  | {
      state: "ok"
      version: string
      bin: string
    }
  | { state: "missing"; detail?: string }
  | { state: "outdated"; version: string; min: string; bin: string }

export type OpencodeCheck = HarnessCheck

/**
 * The ctrl skill, which teaches agents the ctrl CLI (and to read a session dropped onto the terminal).
 * installed: ctrl's copy, current · outdated: ctrl's copy from another ctrl version (refreshed at launch) ·
 * external: a copy ctrl doesn't manage (e.g. a dev symlink), left alone · missing: not installed
 */
export type SkillStatus = { state: "installed" | "outdated" | "external" | "missing"; path?: string }

/** One folder holding a skill (a folder with a SKILL.md). */
export type SkillCopy = {
  path: string
  /** The harnesses that load this copy; none for a copy in another agent's folder (Codex, Cursor, a Claude Code plugin) */
  harnesses: Harness[]
  /** It's a symlink to here */
  link?: string
}

/** A skill, by folder name, with every copy of it on this Mac (Settings → Skills, `ctrl skill list`). */
export type AuditedSkill = {
  /** Its folder name, the name agents load it by */
  name: string
  /** From its SKILL.md */
  description?: string
  /** The harnesses that load it, from any copy */
  harnesses: Harness[]
  copies: SkillCopy[]
}

/** What a skills scan found: every global skill, and where each harness looks. */
export type SkillAudit = {
  scannedAt: number
  /** The home folder paths are under, to show them as ~/… */
  home: string
  /** The harnesses that report skill folders (HarnessSource.skillFolders), with those folders */
  harnesses: { harness: Harness; folders: string[] }[]
  items: AuditedSkill[]
}

/**
 * The `ctrl` CLI on PATH: a symlink at `link` (~/.local/bin/ctrl) to the launcher in the app.
 * stale: links to another copy of ctrl (installing relinks it) · other: something else is at `link`, left alone ·
 * shadowedBy: another `ctrl` comes first in PATH · notOnPath: `link`'s folder isn't in PATH
 */
export type CliStatus = {
  state: "installed" | "missing" | "stale" | "other"
  link: string
  target: string
  shadowedBy?: string
  notOnPath?: boolean
}

/** Whether fx is installed. Only needed for fx sessions; ctrl works without it. */
export type FxCheck = { state: "checking" } | { state: "ok"; version: string; bin: string } | { state: "missing" }

/** ctrl updates from GitHub Releases (src/main/updater.ts). */
export type UpdateStatus =
  | { state: "idle" | "checking" | "up-to-date" }
  | { state: "available" | "downloading"; version: string }
  | { state: "error"; detail: string }

/**
 * Whether a harness's background service still works (opencode's). A service that outlived its macOS login
 * session keeps serving ctrl, but every command it runs loses DNS, user lookups, TLS and the keychain.
 */
export type HarnessService =
  | { state: "checking" | "restarting" }
  | { state: "ok"; version: string; pid: number }
  | { state: "broken"; version: string; pid: number }

/** An AI Gateway key's balance, in dollars as AI Gateway writes them, or why it couldn't be read. */
export type GatewayCredits = { balance: string; used: string } | { error: string }

/** One saved AI Gateway key. The key itself never leaves the main process. */
export type GatewayKeyView = { id: string; label: string; last4: string; addedAt: number; credits?: GatewayCredits }

/** Whether a harness's sessions use the active AI Gateway key. on · pending: being set up · error: couldn't be */
export type GatewayHarnessStatus = { state: "off" | "on" | "pending" | "error"; detail?: string }

/** Vercel AI Gateway (Settings → AI Gateway, src/main/gateway): saved keys, the active one, and each harness. */
export type GatewayView = {
  /** Every session uses the active key */
  enabled: boolean
  active: string | null
  keys: GatewayKeyView[]
  /** Keys whose own opencode provider is set up (a key per session): model lists change when this does */
  keysInOpencode: string[]
  /**
   * The model lists ctrl keeps from AI Gateway (one per key, what the model menu shows): when the oldest was
   * fetched (null until every key has one), whether a refresh runs, why the last one failed, models per key id
   */
  models: { refreshedAt: number | null; refreshing: boolean; error: string | null; counts: Record<string, number> }
  /** Why the macOS Keychain refused the last time ctrl saved or read a key; null when it worked or wasn't asked yet */
  storage: string | null
  harnesses: Record<Harness, GatewayHarnessStatus>
}

export type AppState = {
  /** ctrl's own version */
  version: string
  /** Shown next to the name to tell dev runs apart (CTRL_LABEL, set by `npm run preview`) */
  label?: string
  /** Whether each harness is installed */
  checks: Record<Harness, HarnessCheck>
  /** Harnesses with a background service (opencode): whether it still works (HarnessSource.service) */
  services: Partial<Record<Harness, HarnessService>>
  /** The `ctrl` CLI: its PATH symlink and the ctrl skill that teaches agents about it */
  cli: CliStatus
  cliSkill: SkillStatus
  update: UpdateStatus
  ui: UiState
  settings: Settings
  dark: boolean
  spaces: Space[]
  assignments: Record<string, string>
  archived: Record<string, number>
  /** resource id → archived-at timestamp; see isResourceArchived */
  archivedResources: Record<string, number>
  /** sessionID → the agent that created it */
  createdByAgent: Record<string, AgentOrigin>
  /** sessionID → parent sessionID (child sessions) */
  parents: Record<string, string>
  /** sessionIDs whose sounds are off */
  muted: Record<string, true>
  /** sessionID → its chat composer's unsent message (the sidebar's pencil). The renderer's own copy is fresher while typing */
  drafts: Record<string, string>
  sessions: SessionItem[]
  /** The session on screen; null with `home` off: nothing open (empty state) */
  currentSessionID: string | null
  /** The new-session screen is on screen: a composer that creates an opencode session */
  home: boolean
  /** Watched tools: the MCP servers and CLIs in tools.json (before it exists: opencode's MCP servers) */
  tools: ToolItem[]
  /** The last skills scan (Settings → Skills); null until the first one, a few seconds after launch */
  skills: SkillAudit | null
  /** tools.json exists: you went through the tools scan (onboarding or Settings) */
  toolsSetUp: boolean
  /** Git worktrees agents take with `ctrl worktree up`: repos, pool sizes, usage and background jobs (Settings → Worktrees) */
  worktrees: WorktreesView
  /** Resource adapters (live details for links), in Settings order */
  adapters: AdapterInfo[]
  gateway: GatewayView
  /** Ongoing connection trouble (opencode service, fx); clears itself */
  problem?: string
  /** Last failed action; dismissable */
  error?: string
  remote: RemoteStatus
}

/** A session whose messages match a search, with its best-matching message. */
export type SearchHit = {
  sessionID: string
  /** From the index; prefer the live title when the session is loaded */
  title: string
  role: "user" | "assistant"
  created: number
  /** Excerpt around the match; matches are wrapped in \uE000…\uE001 */
  snippet: string
}

export type IndexStatus = { indexing: boolean; done: number; total: number }

/** A resource (see src/shared/adapters) and how it was mentioned in the queried sessions. */
export type ResourceItem = {
  /** Canonical key, e.g. "github-pr:vercel/next.js#99932" */
  id: string
  type: string
  url: string
  data: Record<string, string>
  mentions: number
  /** How many of the queried sessions mention it */
  sessions: number
  first: number
  last: number
  /** You pasted it in a prompt (vs only the assistant mentioning it) */
  sharedByYou: boolean
  /** Live details from its adapter, when that adapter has a live part (src/shared/adapters) */
  meta?: ResourceMeta
}

/** Archived until mentioned again: a mention newer than the archive brings the resource back. */
export const isResourceArchived = (archivedResources: Record<string, number>, item: Pick<ResourceItem, "id" | "last">) =>
  (archivedResources[item.id] ?? 0) >= item.last

/** Colors for a resource's icon and chips. */
export type Tone = "open" | "good" | "done" | "bad" | "warn" | "muted"

/**
 * Live details of a resource, from its adapter's live part
 * (src/shared/adapters). Display-ready, so the panel needs no per-service code.
 */
export type ResourceMeta = {
  /** Replaces the title parsed from the URL */
  title?: string
  /** Replaces the subtitle parsed from the URL */
  subtitle?: string
  /** Icon color: open/good green, done purple, bad red, warn amber, muted grey */
  tone?: Tone
  chips?: { text: string; tone: Tone; title?: string }[]
  /** Extra tooltip lines */
  details?: string[]
  /**
   * The same details as plain values, for agents (`ctrl resources list`): e.g. a PR's
   * {state:"open", draft:false, ci:"pending", review:"approved", author:"alice"}. Keys per type in docs/CLI.md.
   */
  fields?: Record<string, string | number | boolean | null>
  /** Not found, or not visible to the CLI's account */
  missing?: boolean
  fetched: number
}

/** Settings: hide its links, show links only, or also fetch live details. */
export type AdapterMode = "off" | "links" | "live"

/** The CLI a live adapter fetches with. Commands are shown in Settings' setup prompt. */
export type CliInfo = {
  command: string
  /** Shell command that installs it */
  install: string
  /** Shell command that logs in (usually interactive) */
  login: string
  /** Shell command that prints who it's logged in as */
  verify: string
}

export type AdapterStatus = {
  /**
   * checking: first check running · ok: CLI ready · no-cli: not installed ·
   * logged-out: not logged in · paused: rate limited · error: last fetch or check failed
   */
  state: "checking" | "ok" | "no-cli" | "logged-out" | "error" | "paused"
  /** Who the CLI is logged in as */
  account?: string
  detail?: string
}

/** A resource adapter (src/shared/adapters) as Settings lists it. */
export type AdapterInfo = {
  id: string
  name: string
  /** What it adds, e.g. "PR, issue and CI status" */
  description: string
  /** Link types it recognizes */
  types: string[]
  /** The CLI it fetches live details with; none = links only */
  cli?: CliInfo
  /** Never "live" without a CLI */
  mode: AdapterMode
  /** Live adapters only */
  status?: AdapterStatus
}

export type SearchResult = { hits: SearchHit[]; status: IndexStatus }

/** Messages from the indexer utility process to main. */
export type IndexerMessage =
  | { type: "ready" }
  | { type: "status"; status: IndexStatus }
  /** Resources changed in these sessions; null = possibly all of them (re-extraction) */
  | { type: "resources"; sessionIDs: string[] | null }

export type Shortcut = CommandID

/**
 * The one in-app notification: a toast at the top of the main area (see docs/ARCHITECTURE.md → Notifications).
 * Raise it from main with `toast()`; buttons call back into main by toast id.
 */
export type Toast = {
  id: string
  icon: "archive" | "trash" | "alert" | "download" | "link" | "check" | "terminal"
  message: string
  /** Show an Undo button */
  undo: boolean
  /** Show a View button that opens this session */
  viewSessionID?: string
  /** Label of a primary button that runs the action registered with the toast */
  action?: string
  /** Show the action as a plain button, not a primary one */
  actionQuiet?: boolean
  /** How long it stays up, in ms; null = until dismissed (or main dismisses it) */
  duration: number | null
}

export type McpStatus = "connected" | "pending" | "disabled" | "failed" | "needs_auth"

export type McpServerItem = {
  name: string
  status: McpStatus
  /** Set for failed / needs_auth */
  error?: string
}

/** What fixes a broken CLI: run a shell command, open a page, or start a session with a fix-it prompt typed in. */
export type ToolFix =
  | { kind: "command"; command: string }
  | { kind: "url"; url: string }
  /** prompt: unset = one ctrl writes from the check and its error */
  | { kind: "session"; prompt?: string }

/** A CLI whose access ctrl watches (Settings → Tools), e.g. an AWS SSO profile that expires. */
export type CliToolConfig = {
  id: string
  /** Detection key, e.g. "aws:sso:work"; unset = added by hand, never touched by a scan */
  key?: string
  name: string
  /** Shell command that exits 0 while the CLI works and is logged in */
  check: string
  fix: ToolFix
  /** Fix button label, e.g. "Log in"; unset = per fix kind (Run, Open, Fix) */
  label?: string
  /** Minutes between checks; unset = CLI_TOOL_EVERY */
  every?: number
}

export const CLI_TOOL_EVERY = 10

/** An MCP server in ctrl's list, written into each harness its own way (opencode: mcp.add, fx: fx mcp add). */
export type McpServerConfig =
  | { name: string; type: "remote"; url: string; headers?: Record<string, string> }
  | { name: string; type: "local"; command: string[]; env?: Record<string, string> }

/** ~/.config/ctrl/tools.json: the MCP servers and CLIs you watch. Only what's in it is watched. */
export type ToolsConfig = { version: 1; mcp: McpServerConfig[]; cli: CliToolConfig[] }

/** One thing a scan found. `watched`: already in your list (a scan keeps your edits to it). */
export type DetectedTool = {
  key: string
  kind: "mcp" | "cli"
  name: string
  /** e.g. "opencode, fx" or "aws sts get-caller-identity --profile work" */
  description: string
  watched: boolean
}

/**
 * Where a watched tool stands. broken, needs-auth and missing need you (sticky toast + Fix);
 * pending (an MCP server reconnecting) and checking keep whatever toast is up until they settle.
 */
export type ToolState = "ok" | "checking" | "pending" | "disabled" | "broken" | "needs-auth" | "missing"

/**
 * An MCP server in one harness. not-set-up: in your list but not in that harness's config (fix: add it) ·
 * unused: you have no session of that harness open, so ctrl doesn't check it (lazy)
 */
export type ToolHarnessState = ToolState | "not-set-up" | "unused"

export type ToolHarness = {
  harness: Harness
  state: ToolHarnessState
  detail?: string
  /** Fix button for this harness, when it needs one ("Add", "Log in", "Fix"); fixTool(`${tool.id}@${harness}`) */
  label?: string
}

export const TOOL_BROKEN: readonly ToolState[] = ["broken", "needs-auth", "missing"]

/** One watched tool: an MCP server opencode reports, or a CLI check from Settings (src/main/tools). */
export type ToolItem = {
  /** "mcp:<server>" or "cli:<id>" */
  id: string
  kind: "mcp" | "cli"
  name: string
  state: ToolState
  /** Why it's broken (the error, or the check's last line of output) */
  detail?: string
  /** CLIs: the check command, and when it last finished */
  check?: string
  checked?: number
  fix: ToolFix["kind"]
  /** Fix button label */
  label: string
  /** A fix command is running */
  fixing?: boolean
  /** MCP servers: where it stands in each harness ctrl knows. The item's state is the worst of the used ones */
  harnesses?: ToolHarness[]
  /** CLIs added by hand (no detection key) */
  custom?: boolean
  /** CLIs: the whole entry from tools.json (what Edit starts from) */
  config?: CliToolConfig
}

export type CtrlApi = {
  getState(): Promise<AppState>
  dismissError(): Promise<void>
  onState(cb: (state: AppState) => void): () => void
  onRenameSpace(cb: (spaceID: string) => void): () => void
  onRenameSession(cb: (sessionID: string) => void): () => void
  onShortcut(cb: (name: Shortcut) => void): () => void
  onToast(cb: (toast: Toast) => void): () => void
  /** A toast was handled elsewhere (⌘Z); undefined = whichever is showing */
  onToastDismiss(cb: (toastID?: string) => void): () => void
  undo(toastID: string): Promise<void>
  /** Runs the action behind a toast's primary button */
  toastAction(toastID: string): Promise<void>
  /**
   * Runs a fix by id: `cli:x`, `mcp:x`, `mcp:x@fx` (that harness), `setup@fx` (add every missing server).
   * Resolves to true when it typed a fix-it prompt into the new-session screen (so it should come on screen).
   */
  fixTool(id: string): Promise<boolean>
  /** Stops a CLI's running fix command (`cli:x`) */
  cancelFix(id: string): Promise<void>
  /** Checks a CLI again, or an MCP server in every harness you use (opencode: reconnects it) */
  checkTool(id: string): Promise<void>
  /** Runs detection: MCP servers in your harnesses' configs, CLIs installed. Nothing changes until applyToolScan */
  scanTools(): Promise<DetectedTool[]>
  /** Watches the checked keys of the last scan and stops watching its unchecked ones (writes tools.json) */
  applyToolScan(checked: string[]): Promise<void>
  /** Adds (new id) or replaces a CLI check */
  saveCliTool(config: CliToolConfig): Promise<void>
  /** Stops watching an MCP server or CLI (a scan can find it again) */
  removeTool(id: string): Promise<void>
  /** Scans skill folders again (Settings → Skills → Scan); the result comes with the next state push */
  scanSkills(): Promise<void>
  /** Changes a repo's worktree settings (Settings → Worktrees); null clears name / setup, or sizes the pool from usage */
  configureWorktreeRepo(source: string, patch: Partial<Pick<WorktreeRepoConfig, "baseBranch" | "maxTotal">> & { name?: string | null; setup?: string | null; warm?: number | null }): Promise<void>
  /** Picks a git checkout and adds it as a repo (Settings → Worktrees); resolves to its path, or null if canceled or not a repo */
  addWorktreeRepo(): Promise<string | null>
  /** Stops managing a repo and removes its idle worktrees */
  forgetWorktreeRepo(source: string): Promise<void>
  /** Runs a worktree background job now */
  runWorktreeJob(id: WorktreeJobID): Promise<void>
  /** Settings → Worktrees → Folder */
  pickWorktreeRoot(): Promise<void>
  /** Shows a folder in Finder (a worktree in the resources panel) */
  revealPath(path: string): Promise<void>
  /** While on, key presses are reported to onRecordedKey instead of running shortcuts */
  recordShortcut(on: boolean): Promise<void>
  onRecordedKey(cb: (accel: string) => void): () => void
  newSessionHere(): Promise<void>
  /** Opens an http(s)/mailto link in the default browser */
  openExternal(url: string): Promise<void>
  /** Absolute path of a file dropped from Finder ("" if it has none). */
  pathForFile(file: File): string
  archiveCurrent(): Promise<void>
  createSpace(name: string): Promise<string>
  renameSpace(id: string, name: string): Promise<void>
  onSpaceSettings(cb: (spaceID: string) => void): () => void
  /** The CLI opens (true) or closes (false) the settings page */
  /** The CLI opens (true) or closes (false) the settings page; a section id opens it on that section */
  onUiSettings(cb: (open: boolean | string) => void): () => void
  /** The CLI opens the search palette with this query */
  onUiPalette(cb: (query: string) => void): () => void
  /** The CLI opens (true) or closes (false) the chat's model menu */
  onUiModelMenu(cb: (open: boolean) => void): () => void
  updateSpace(id: string, patch: SpacePatch): Promise<void>
  pickSpaceFolder(id: string): Promise<void>
  /** Settings → Sessions → Folder */
  pickDefaultFolder(): Promise<void>
  listModels(harness: Harness, directory?: string): Promise<ModelChoices>
  moveSpace(id: string, index: number): Promise<void>
  renameSession(sessionID: string, title: string): Promise<void>
  setArchived(sessionID: string, archived: boolean): Promise<void>
  setUi(patch: Partial<UiState>): Promise<void>
  setSettings(patch: Partial<Settings>): Promise<void>
  /** Plays a sound choice (system sound name or file path) as a preview */
  playSound(choice: string): Promise<void>
  /** Picks an audio file for this event and saves it; resolves to its path, or null if canceled */
  pickSoundFile(event: SoundEvent): Promise<string | null>
  toggleSpace(id: string): Promise<void>
  showSpaceMenu(id: string): Promise<void>
  showSessionMenu(sessionID: string): Promise<void>
  moveSession(sessionID: string, spaceID: string | null): Promise<void>
  newSession(spaceID: string | null): Promise<void>
  /** Makes it a child of parentID (and moves it into the parent's space); null detaches it */
  setParent(sessionID: string, parentID: string | null): Promise<void>
  /** New session under this one: same space, folder and harness */
  newChildSession(parentID: string): Promise<void>
  openSession(sessionID: string): Promise<void>
  /** Full-text search over session messages */
  search(query: string): Promise<SearchResult>
  /** Resources mentioned in these sessions, most recently mentioned first */
  listResources(sessionIDs: string[]): Promise<ResourceItem[]>
  /** Archives resources until they're mentioned again (state.archivedResources), or unarchives them */
  setResourcesArchived(ids: string[], archived: boolean): Promise<void>
  /** Resources changed in these sessions; null = possibly all */
  onResourcesChanged(cb: (sessionIDs: string[] | null) => void): () => void
  /** Keep live details of these sessions' resources fresh while shown; [] when the panel is hidden */
  watchResources(sessionIDs: string[]): void
  onResourceMeta(cb: (metas: Record<string, ResourceMeta>) => void): () => void
  /** Re-checks the adapter's CLI (installed, logged in) and resumes fetching */
  retryAdapter(id: string): Promise<void>
  /** Checks every live adapter's CLI, e.g. when Settings opens */
  checkAdapters(): Promise<void>
  /** Looks for every harness again (after installing or upgrading one) */
  recheckHarnesses(): Promise<void>
  /** Replaces a harness's running service with a fresh one (stops runs in progress) */
  restartService(harness: Harness): Promise<void>
  /** Checks an AI Gateway key and saves it encrypted; resolves to an error to show, or null once saved */
  addGatewayKey(label: string, key: string): Promise<string | null>
  removeGatewayKey(id: string): Promise<void>
  renameGatewayKey(id: string, label: string): Promise<void>
  /** The key every session uses */
  activateGatewayKey(id: string): Promise<void>
  setGatewayEnabled(enabled: boolean): Promise<void>
  /** Reads every key's balance again */
  refreshGateway(): Promise<void>
  /** Asks AI Gateway for every key's model list again */
  refreshGatewayModels(): Promise<void>
  /** Puts `ctrl` on PATH (~/.local/bin) and installs the ctrl skill */
  installCli(): Promise<void>
  uninstallCli(): Promise<void>
  /** A session was referenced: suggests installing the ctrl skill if it's missing (once per launch) */
  sessionReferenced(): Promise<void>
  checkForUpdates(): Promise<void>
  /** Downloads the latest release, replaces the app and relaunches */
  installUpdate(): Promise<void>
  /** Chat view: the newest page of a session, and watch it */
  chatOpen(sessionID: string): Promise<ChatOpened>
  /** Stop watching (the chat view went away) */
  chatClose(): Promise<void>
  chatMore(sessionID: string, cursor: string): Promise<ChatPage>
  /** Steers a running turn, moving a shell or subagent that holds it to the background. Resolves with the message's id (it shows in the inbox until delivered) */
  chatSend(sessionID: string, text: string, attachments: ChatAttachment[]): Promise<string | undefined>
  /** A new opencode session in the default space, opened, with this first message */
  chatNew(text: string, attachments: ChatAttachment[]): Promise<void>
  /** Saves what's typed in a session's chat composer, unsent (blank: no draft). Kept until sent, archived or deleted */
  setDraft(sessionID: string, text: string): void
  chatStop(sessionID: string): Promise<void>
  chatReply(sessionID: string, requestID: string, decision: "once" | "always" | "reject"): Promise<void>
  /** Answer a question form (null: dismiss it) */
  chatAnswer(sessionID: string, formID: string, answer: FormAnswer | null): Promise<void>
  /** The model the session's next turn uses (null: opencode has none to offer) */
  chatModel(sessionID: string): Promise<ModelRef | null>
  chatSetModel(sessionID: string, model: ModelRef): Promise<void>
  chatStats(sessionID: string): Promise<ChatStats>
  /** The shells and subagents the session still has running, oldest first (null: its harness can't list them) */
  chatWork(sessionID: string): Promise<RunningWork[] | null>
  /** Kills that shell, or stops that subagent (id: a RunningWork's) */
  chatStopWork(sessionID: string, id: string): Promise<void>
  /** The session's model changed (picked in the TUI, or here) */
  onChatModelChanged(cb: (sessionID: string) => void): () => void
  /** An image attached to a message you sent, as a data: URL */
  chatImage(sessionID: string, messageID: string, index: number): Promise<string | null>
  /** A reply's image, clicked: a URL in the browser, a local file (one a reply showed) in its app */
  openMedia(sessionID: string, ref: string): Promise<void>
  /** Newer messages of the watched session (replace by id) */
  onChatUpdate(cb: (sessionID: string, items: ChatItem[]) => void): () => void
  onChatPending(cb: (sessionID: string, pending: ChatPending[]) => void): () => void
  /** Messages sent but not handed to the agent yet (they steer at its next step) */
  onChatInbox(cb: (sessionID: string, inbox: ChatQueued[]) => void): () => void
  /**
   * A prompt typed in, not sent. `home`: for the new-session composer (a fix-it prompt, the companion's
   * text), which is on its way to the screen. Else the id of the chat session it goes in once that's on screen
   * (an fx chat just created, `ctrl session send --no-submit`).
   */
  onChatDraft(cb: (text: string, target: "home" | string) => void): () => void
}

export type ChatOpened = ChatPage & { pending: ChatPending[]; inbox: ChatQueued[]; commands: ChatCommand[] }

/** Under the chat composer: spend so far (USD) and context used (limit null: unknown) */
export type ChatStats = { cost: number; context: { used: number; limit: number | null } | null }
