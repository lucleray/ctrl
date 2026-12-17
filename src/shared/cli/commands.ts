/**
 * Every `ctrl` command, in one place. The CLI parses and validates argv against this, `ctrl help`
 * and `ctrl docs` (docs/CLI-REFERENCE.md) are generated from it, and the app looks handlers up by
 * `name`. Adding a command = one entry here + one handler in src/main/cli-handlers.ts.
 */

import { HARNESSES } from "../types"
import { MODEL_FORMATS } from "./settings"

export type ArgType = "string" | "int" | "bool" | "enum" | "json"

export type ArgSpec = {
  name: string
  type: ArgType
  description: string
  /** enum values */
  values?: readonly string[]
  required?: boolean
  default?: string | number | boolean
  /** Repeatable flag / variadic positional: the value is a list */
  list?: boolean
  /** Positional, in declaration order (a list positional must come last) */
  positional?: boolean
  /** Placeholder in usage lines, e.g. "<session>" */
  placeholder?: string
}

export type CommandSpec = {
  name: string
  summary: string
  details?: string[]
  args: ArgSpec[]
  /** Shape of `data` on success (TypeScript-like, objects are described in `OBJECTS`) */
  returns: string
  examples?: string[]
  /** How opencode and fx differ for this command */
  harness?: string[]
  /** Runs in the CLI, without the app (help, docs, app launch) */
  local?: boolean
  /** Replies with NDJSON lines until the connection closes */
  stream?: boolean
  /** Changes state (visible to the user; an `undo` command in the reply where the UI would offer undo) */
  mutates?: boolean
  /** Safe to send again: when ctrl restarts mid-request, the CLI waits for it and asks again */
  resumes?: boolean
}

export type AliasSpec = { name: string; target: string }

const session = (description = "Session: id, `self`, `current` or `name:<title>`"): ArgSpec => ({
  name: "session",
  type: "string",
  positional: true,
  required: true,
  placeholder: "<session>",
  description,
})

/** What every space argument accepts (resolveSpace in cli-handlers.ts). */
const SPACES = "id, `name:<name>`, `self` (the space of the session you run in) or `current` (the space of the session on screen)"

const space = (description = `Space: ${SPACES}`): ArgSpec => ({
  name: "space",
  type: "string",
  positional: true,
  required: true,
  placeholder: "<space>",
  description,
})

const limit: ArgSpec = { name: "limit", type: "int", default: 50, description: "Page size (max 500)" }
const cursor: ArgSpec = { name: "cursor", type: "string", description: "`next` from the previous page" }
const harnessArg: ArgSpec = { name: "harness", type: "enum", values: HARNESSES.map((h) => h.id), description: "Harness" }
/** `"opencode" | "fx"`, for the shapes in OBJECTS */
const HARNESS_IDS = HARNESSES.map((h) => `"${h.id}"`).join(" | ")

const spaceSettingFlags: ArgSpec[] = [
  { name: "directory", type: "string", description: "Folder new sessions start in; \"\" clears it (back to the defaultDirectory setting, else ~)" },
  {
    name: "harness",
    type: "enum",
    values: [...HARNESSES.map((h) => h.id), "default"],
    description: "Harness for new sessions; `default` follows the app setting",
  },
  {
    name: "model",
    type: "string",
    list: true,
    description:
      "Model for new sessions, per harness: `<harness>=<ref>` (`opencode=<provider>/<model>[#<variant>]`, `fx=<model>[#<effort>]`), or a bare `<ref>` for the harness the space uses; an empty ref clears it",
  },
  {
    name: "model-enabled",
    type: "bool",
    description: "Whether the space's model applies (off: the app default applies)",
  },
  {
    name: "instructions",
    type: "string",
    description: "Instructions attached to new opencode sessions; \"\" clears them. `-` reads stdin",
  },
  {
    name: "ctrl-instructions",
    type: "enum",
    values: ["on", "off", "default"],
    description: "ctrl instruction on this space's opencode sessions; `default` follows the app setting (ctrlInstructions)",
  },
]

export const COMMANDS: CommandSpec[] = [
  // ---------- meta ----------
  {
    name: "help",
    summary: "Usage for every command, or one noun / command",
    args: [
      {
        name: "command",
        type: "string",
        positional: true,
        list: true,
        placeholder: "[<noun> [<verb>]]",
        description: "Limit to this noun or command",
      },
      { name: "json", type: "bool", description: "Machine-readable command tree (the contract agents should use)" },
    ],
    returns: "text, or with --json {version, commands:[CommandSpec], aliases, objects, errors, settings}",
    examples: ["ctrl help --json", "ctrl help session new"],
    local: true,
  },
  {
    name: "docs",
    summary: "The full CLI reference (Markdown) for the installed version",
    args: [],
    returns: "Markdown on stdout",
    local: true,
  },

  // ---------- app ----------
  {
    name: "app status",
    summary: "ctrl's version, harnesses, skill, updates and window",
    args: [],
    returns: `{version, socket, ${HARNESSES.map((h) => h.id).join(", ")}, skill, cliSkill, cli, update, window:{visible,focused}, problem?}`,
  },
  {
    name: "app launch",
    summary: "Starts ctrl if it isn't running",
    details: ["Works without the app. `--wait` returns once the app answers on its socket (up to 30s)."],
    args: [{ name: "wait", type: "bool", default: true, description: "Wait until the app answers" }],
    returns: "{launched:boolean, running:boolean}",
    local: true,
  },
  {
    name: "app update check",
    summary: "Checks GitHub Releases for a newer ctrl now",
    args: [],
    returns: "{state, version?}",
  },
  {
    name: "app update install",
    summary: "Downloads the update; ctrl quits, swaps itself and relaunches",
    args: [],
    returns: "{version}",
    mutates: true,
  },

  // ---------- session ----------
  {
    name: "session list",
    summary: "Sessions, newest first",
    details: ["Archived sessions are left out unless --archived or --all."],
    args: [
      {
        name: "space",
        type: "string",
        description: `Only sessions in this space (${SPACES}), or \`none\` for sessions in no space`,
      },
      { name: "archived", type: "bool", description: "Only archived sessions" },
      { name: "all", type: "bool", description: "Archived sessions too" },
      {
        name: "status",
        type: "enum",
        list: true,
        values: ["needs-input", "running", "failed", "unread", "idle"],
        description: "Only these statuses (repeatable)",
      },
      harnessArg,
      { name: "query", type: "string", description: "Title contains this text (case-insensitive)" },
      { name: "directory", type: "string", description: "Only sessions started in this folder" },
      { name: "parent", type: "string", description: "Only child sessions of this session (direct children; selectors as for <session>)" },
      limit,
      cursor,
    ],
    returns: "{items:[Session], next:string|null, total:number}",
    examples: [
      "ctrl session list --status needs-input --fields id,title,statusDetail",
      "ctrl session list --space name:reviews",
      "ctrl session list --parent self --fields id,title,status",
    ],
  },
  {
    name: "session get",
    summary: "One session",
    args: [session()],
    returns: "Session",
    examples: ["ctrl session get self", "ctrl session get current"],
  },
  {
    name: "session new",
    summary: "Starts a session, like the sidebar's + (space folder, harness, model and instructions apply)",
    details: [
      "Created in the background: the screen doesn't change unless --focus.",
      "Flags override the space's settings for this session only.",
      "Replies within 12s: if the harness is stuck, a TIMEOUT error says whether the session was created and what to run next.",
      "Run from a session, it starts as a child of that session by default (`--parent self`), like the sidebar's New child session: in the parent's space, folder and harness unless flags say otherwise. `--parent none` starts a top-level session.",
    ],
    args: [
      {
        name: "space",
        type: "string",
        description: `Space to start it in (${SPACES}); omitted = the parent's space, else the defaultSpace setting, else no space`,
      },
      {
        name: "parent",
        type: "string",
        description: "Parent session (selectors as for <session>), or `none`. Default: `self` when run from a session, else none",
      },
      { ...harnessArg, description: "Harness (default: the parent's when --space is omitted, else the space's)" },
      {
        name: "directory",
        type: "string",
        description: "Folder to start in (default: the parent's folder when --space is omitted, else the space's folder, else the defaultDirectory setting, else ~)",
      },
      {
        name: "model",
        type: "string",
        description: "Model, `<provider>/<model>[#<variant>]` (opencode) or `<model>[#<effort>]` (fx)",
      },
      { name: "title", type: "string", description: "Title (opencode: right away; fx: once fx lets go of it)" },
      { name: "prompt", type: "string", description: "First message, sent right away. `-` reads stdin (use it for long or multi-line prompts)" },
      { name: "mute", type: "bool", description: "Start it muted: it never plays a sound (see `session mute`)" },
      { name: "focus", type: "bool", description: "Put it on screen" },
      { name: "raise", type: "bool", description: "With --focus: also bring ctrl's window to the front" },
    ],
    returns: "Session",
    harness: [
      "fx: needs fx 0.0.17 or newer. --prompt is sent through its `fx acp` process; the reply has `status: running` once the turn started. To know it's over, `ctrl session wait <id> --for done`.",
    ],
    examples: [
      'ctrl session new --space name:reviews --title "Review #42" --prompt "Review PR #42"',
      "ctrl session new --space self --title \"Follow-up\" --prompt - < prompt.md",
      "ctrl session new --focus --raise",
      "ctrl session new --parent none --space name:reviews --title \"Unrelated\"",
      'ctrl session new --mute --title "Fix lint" --prompt - < prompt.md',
    ],
    mutates: true,
  },
  {
    name: "session focus",
    summary: "Puts a session on screen",
    args: [session(), { name: "raise", type: "bool", description: "Also bring ctrl's window to the front" }],
    returns: "Session",
    harness: ["fx: starts its `fx acp` process if it has none yet (about 1s). Sessions made in a terminal open read-only."],
    mutates: true,
  },
  {
    name: "session rename",
    summary: "Renames a session",
    args: [session(), { name: "title", type: "string", positional: true, required: true, placeholder: "<title>", description: "New title" }],
    returns: "Session & {changed, pending?}",
    harness: [
      "fx: ctrl keeps the title (fx ≥ 0.0.17 keeps titles in a log only fx writes, so fx's own /resume picker still shows its title). Sessions from fx 0.0.16 and older: `pending:true` while an fx process has the session; the title is written once it quits.",
    ],
    mutates: true,
  },
  {
    name: "session move",
    summary: "Files a session in a space or under a parent session, or takes it out (`--space none`, `--parent none`)",
    details: [
      "Unarchives it, like the UI.",
      "Pass --space, --parent or both. --parent without --space also moves it into the parent's space; a parent in another space works too (the sidebar shows a link to it instead of nesting).",
      "A session can't go under itself or one of its own children (CONFLICT).",
      "Its children (any depth) that were in the same space move with it, listed in `followed`; a child filed in another space stays there.",
    ],
    args: [
      session(),
      {
        name: "space",
        type: "string",
        description: `Target space (${SPACES}), or \`none\``,
      },
      {
        name: "parent",
        type: "string",
        description: "Parent session (selectors as for <session>), or `none` to make it top-level",
      },
    ],
    returns: "Session & {changed, followed?}",
    examples: ["ctrl session move ses_x --parent self", "ctrl session move ses_x --parent none", "ctrl session move ses_x --space name:reviews"],
    mutates: true,
  },
  {
    name: "session archive",
    summary: "Archives sessions and their sub-sessions (reply has the `undo` command)",
    details: ["Child sessions (and theirs) are archived too, and listed in `archived`."],
    args: [{ ...session("Sessions (selectors as for <session>)"), list: true, placeholder: "<session>..." }],
    returns: "{archived:[id], changed, undo?}",
    mutates: true,
  },
  {
    name: "session unarchive",
    summary: "Unarchives sessions",
    args: [{ ...session("Sessions (selectors as for <session>)"), list: true, placeholder: "<session>..." }],
    returns: "{unarchived:[id], changed}",
    mutates: true,
  },
  {
    name: "session mute",
    summary: "Mutes sessions: they never play a sound (needs you, finished, failed), whatever the sounds settings",
    details: [
      "Only sounds: status icons in the sidebar still show. Like the sidebar's Mute sounds.",
      "Applies to these sessions only, not their children. To start a session muted: `session new --mute`.",
    ],
    args: [{ ...session("Sessions (selectors as for <session>)"), list: true, placeholder: "<session>..." }],
    returns: "{muted:[id], changed, undo?}",
    examples: ["ctrl session mute self", "ctrl session mute ses_a ses_b"],
    mutates: true,
  },
  {
    name: "session unmute",
    summary: "Unmutes sessions: they play sounds again, as the sounds settings say",
    args: [{ ...session("Sessions (selectors as for <session>)"), list: true, placeholder: "<session>..." }],
    returns: "{unmuted:[id], changed, undo?}",
    mutates: true,
  },
  {
    name: "session send",
    summary: "Sends a message to a session, as if you typed it",
    args: [
      session(),
      { name: "text", type: "string", required: true, description: "Message. `-` reads stdin (use it for long or multi-line text)" },
      {
        name: "submit",
        type: "bool",
        default: true,
        description: "--no-submit only types it into the session's prompt (see harness notes)",
      },
      { name: "focus", type: "bool", description: "Put the session on screen first" },
    ],
    returns: "{id, submitted:boolean}",
    harness: [
      "opencode: sent through the opencode service, works in the background. --no-submit puts it in the chat composer on screen, so the session must be there (pass --focus).",
      "fx: sent through the session's `fx acp` process (started in the background if needed); --no-submit puts it in the chat composer on screen, like opencode. Fails with CONFLICT when fx has it open in another terminal, or for a session made in a terminal (read-only).",
    ],
    mutates: true,
  },
  {
    name: "session wait",
    summary: "Blocks until a session reaches a status",
    details: [
      "`done`: idle, unread, failed or needs-input (the turn is over or needs you).",
      "Returns right away when the session is already there.",
      "Keeps waiting through a ctrl restart (an update, say), within the same --timeout. Fails with APP_NOT_RUNNING when ctrl doesn't come back within a minute.",
    ],
    args: [
      session(),
      {
        name: "for",
        type: "enum",
        values: ["done", "idle", "needs-input", "running", "failed"],
        default: "done",
        description: "Status to wait for",
      },
      { name: "timeout", type: "int", default: 600000, description: "Give up after this many ms (TIMEOUT)" },
    ],
    returns: "Session",
    harness: [
      "fx: `running` while a turn is in progress, `done` once it ends.",
      "fx: `needs-input` and `failed` only show for sessions ctrl runs (from their `fx acp` process). A session open in another terminal that waits on a permission prompt stays `running`, so pass a --timeout.",
    ],
    examples: ["ctrl session wait ses_x --for done --timeout 1800000"],
    resumes: true,
  },
  {
    name: "session ref",
    summary: "The reference string for a session, to paste into a prompt",
    args: [
      session(),
      {
        name: "for",
        type: "enum",
        values: HARNESSES.map((h) => h.id),
        default: HARNESSES[0].id,
        description: `Harness that will read it (${HARNESSES.filter((h) => h.noAtMentions).map((h) => h.name).join(", ")} gets no leading @)`,
      },
    ],
    returns: "{ref:string, id, title}",
    examples: ["ctrl ref ses_x"],
  },
  {
    name: "session reference",
    summary: "Puts a reference to <source> in another session's prompt, like dropping it on the chat",
    args: [
      { ...session("Session to reference"), name: "source", placeholder: "<source>" },
      { name: "into", type: "string", default: "current", description: "Session to reference it in" },
      { name: "text", type: "string", description: "Message after the reference. `-` reads stdin" },
      { name: "submit", type: "bool", description: "Send it instead of leaving it in the prompt" },
      { name: "focus", type: "bool", description: "Put the target on screen first" },
    ],
    returns: "{into, ref, submitted}",
    harness: [
      "Without --submit: put in the chat composer on screen, so the target must be there (pass --focus).",
      "With --submit: sent through the harness, works in the background.",
    ],
    examples: ['ctrl session reference ses_abc --into self --text "continue this" --submit'],
    mutates: true,
  },
  {
    name: "session read",
    summary: "A digest of a session (turns, final replies, tools, files), to load its context",
    details: ["Use it to read a session referenced in a prompt, like `@session[Title](ses_…)` (dropped onto the chat)."],
    args: [session(), { name: "turn", type: "int", description: "Everything said in this turn instead" }],
    returns: "{id, digest:string}",
    harness: ["fx: a turn still in progress shows with what it did so far. fx ≥ 0.0.17 logs each step as it happens; older fx kept the turn in progress in `recovery.json`."],
    examples: ["ctrl session read ses_abc | jq -r .data.digest"],
  },
  {
    name: "session stop",
    summary: "Stops the running turn",
    args: [session()],
    returns: "{id, stopped:boolean}",
    harness: ["fx: only for sessions ctrl runs (`live: true`)."],
    mutates: true,
  },

  // ---------- space ----------
  {
    name: "space list",
    summary: "Spaces in sidebar order",
    args: [],
    returns: "{items:[Space]}",
  },
  {
    name: "space get",
    summary: "One space",
    args: [space(), { name: "sessions", type: "bool", description: "Include its sessions (non-archived)" }],
    returns: "Space & {items?:[Session]}",
  },
  {
    name: "space create",
    summary: "Creates a space (at the top unless --index)",
    args: [
      { name: "name", type: "string", positional: true, required: true, placeholder: "<name>", description: "Name" },
      { name: "index", type: "int", description: "Position, 0 = top" },
      ...spaceSettingFlags,
    ],
    returns: "Space",
    mutates: true,
  },
  {
    name: "space rename",
    summary: "Renames a space",
    args: [space(), { name: "name", type: "string", positional: true, required: true, placeholder: "<name>", description: "New name" }],
    returns: "Space & {changed}",
    mutates: true,
  },
  {
    name: "space set",
    summary: "Space settings for new sessions started in it",
    args: [space(), ...spaceSettingFlags],
    returns: "Space & {changed}",
    harness: ["Instructions apply to opencode sessions only."],
    examples: ['ctrl space set name:front --directory ~/code/acme-app --harness fx --model "fx=anthropic/claude-x#high"'],
    mutates: true,
  },
  {
    name: "space move",
    summary: "Moves a space to a position in the sidebar",
    args: [space(), { name: "index", type: "int", required: true, description: "Position, 0 = top" }],
    returns: "Space & {changed}",
    mutates: true,
  },
  {
    name: "space fold",
    summary: "Folds a space in the sidebar",
    args: [space()],
    returns: "Space & {changed}",
    mutates: true,
  },
  {
    name: "space unfold",
    summary: "Unfolds a space in the sidebar",
    args: [space()],
    returns: "Space & {changed}",
    mutates: true,
  },
  {
    name: "space archive-all",
    summary: "Archives every session in a space (reply has the `undo` command)",
    args: [space()],
    returns: "{archived:[id], undo?}",
    mutates: true,
  },
  {
    name: "space delete",
    summary: "Deletes a space; its sessions stay, in no space (reply has the `undo` command)",
    details: ["Exact ids only."],
    args: [{ name: "id", type: "string", positional: true, required: true, placeholder: "<id>", description: "Exact space id" }],
    returns: "{id, undo}",
    mutates: true,
  },

  // ---------- settings ----------
  {
    name: "settings list",
    summary: "Every setting: key, type, allowed values, default and current value",
    args: [],
    returns: "{items:[{key, type, values?, default, value, description}]}",
  },
  {
    name: "settings get",
    summary: "One setting",
    args: [{ name: "key", type: "string", positional: true, required: true, placeholder: "<key>", description: "Setting key" }],
    returns: "{key, value}",
  },
  {
    name: "settings set",
    summary: "Changes a setting",
    details: ["The value is read as JSON when it parses (true, 13, null, [\"Cmd+N\"]), else as a string."],
    args: [
      { name: "key", type: "string", positional: true, required: true, placeholder: "<key>", description: "Setting key" },
      { name: "value", type: "string", positional: true, required: true, placeholder: "<value>", description: "New value" },
    ],
    returns: "{key, value, changed}",
    examples: ["ctrl settings set appearance dark", 'ctrl settings set defaultModels.opencode "openrouter/anthropic/claude-x#high"'],
    mutates: true,
  },
  {
    name: "settings reset",
    summary: "Puts a setting back to its default",
    args: [{ name: "key", type: "string", positional: true, required: true, placeholder: "<key>", description: "Setting key" }],
    returns: "{key, value, changed}",
    mutates: true,
  },

  // ---------- ui ----------
  {
    name: "ui get",
    summary: "What's on screen: current session, panels, window",
    args: [],
    returns:
      "{currentSessionID, sidebarWidth, resources:{open,collapsed,docked,scope,width}, recentsCollapsed, archivedCollapsed, window:{visible,focused}}",
  },
  {
    name: "ui home",
    summary: "Shows the new-session screen (an opencode chat composer), optionally with a prompt typed in (not sent)",
    args: [{ name: "prefill", type: "string", description: "Text to type in. `-` reads stdin" }],
    returns: "{}",
    harness: ["opencode only (fx has no home screen)."],
    mutates: true,
  },
  {
    name: "ui window",
    summary: "Shows, hides or brings ctrl's window to the front",
    args: [
      {
        name: "action",
        type: "enum",
        values: ["show", "hide", "raise"],
        positional: true,
        required: true,
        placeholder: "show|hide|raise",
        description: "raise = show + focus",
      },
    ],
    returns: "{visible, focused}",
    mutates: true,
  },
  {
    name: "ui resources",
    summary: "Shows, hides or toggles the resources sidebar",
    args: [
      { name: "action", type: "enum", values: ["open", "close", "toggle"], positional: true, required: true, placeholder: "open|close|toggle", description: "Show it, hide it, or switch" },
      { name: "scope", type: "enum", values: ["session", "space"], description: "Links of the current session or of its whole space (remembered per session)" },
    ],
    returns: "{open, collapsed, docked, scope}",
    mutates: true,
  },
  {
    name: "ui sidebar",
    summary: "Sets the sidebar width",
    args: [{ name: "width", type: "int", required: true, description: "200-520 px" }],
    returns: "{width}",
    mutates: true,
  },
  {
    name: "ui section",
    summary: "Folds or unfolds Recents or Archived",
    args: [
      { name: "section", type: "enum", values: ["recents", "archived"], positional: true, required: true, placeholder: "recents|archived", description: "Sidebar section" },
      { name: "action", type: "enum", values: ["fold", "unfold"], positional: true, required: true, placeholder: "fold|unfold", description: "Fold or unfold it" },
    ],
    returns: "{section, collapsed}",
    mutates: true,
  },
  {
    name: "ui settings",
    summary: "Opens or closes the settings page",
    args: [
      { name: "action", type: "enum", values: ["open", "close"], positional: true, default: "open", placeholder: "[open|close]", description: "Open or close the page" },
      { name: "section", type: "string", description: "Section to open on, by id (appearance, sessions, sounds, shortcuts, agents, gateway, tools, skills, worktrees, adapters, companion, remote, about)" },
    ],
    returns: "{open}",
    mutates: true,
  },
  {
    name: "ui palette",
    summary: "Opens the ⌘P search palette, optionally with a query",
    args: [{ name: "query", type: "string", description: "Text to search for" }],
    returns: "{}",
    mutates: true,
  },
  {
    name: "ui model-menu",
    summary: "Opens or closes the model menu under the chat composer",
    args: [{ name: "action", type: "enum", values: ["open", "close"], positional: true, default: "open", placeholder: "[open|close]", description: "Open or close the menu" }],
    returns: "{open}",
    mutates: true,
  },
  {
    name: "ui toast",
    summary: "Shows a toast (ctrl's one in-app notification), e.g. to say an agent is done",
    args: [
      { name: "message", type: "string", positional: true, required: true, placeholder: "<message>", description: "Text" },
      { name: "view", type: "string", description: "Session the toast's View button opens" },
    ],
    returns: "{id}",
    mutates: true,
  },

  // ---------- search, resources, models ----------
  {
    name: "search",
    summary: "Searches session titles and message text, like ⌘P",
    details: ["Matches in snippets are wrapped in « and ». Words match as prefixes."],
    args: [
      { name: "query", type: "string", positional: true, required: true, list: true, placeholder: "<query>...", description: "Words to search for" },
      { name: "limit", type: "int", default: 20, description: "Max hits" },
      { name: "archived", type: "bool", description: "Include archived sessions" },
    ],
    returns: "{titles:[Session], hits:[{sessionID,title,role,created,snippet}], index:{indexing,done,total}}",
  },
  {
    name: "resources list",
    summary: "Links shared in sessions (PRs, issues, Linear, Slack, Vercel, …) and referenced sessions, most recent first (open and draft PRs before merged, then closed ones)",
    details: [
      "Live details (`live`, with plain values in `live.fields`) are fetched like the resources panel does: only what's due by each adapter's cache policy (never fetched, mentioned again since, or past its max age; merged PRs never again), only for the returned items, through the service's own CLI (gh, vercel).",
      "Waits up to --wait ms for those fetches. Items still fetching come back with `pending: true` and their cached details; the next call has them.",
      "`errors` lists adapters that couldn't fetch (rate limited, CLI not installed or logged in), with `retryAt` or the `hint` that fixes it.",
      "--cached answers from the cache right away, without fetching. `resources refresh` refetches regardless of the cache.",
    ],
    args: [
      { name: "session", type: "string", list: true, description: "Sessions (repeatable; default `current`)" },
      { name: "space", type: "string", description: `Every session in this space instead (${SPACES})` },
      { name: "type", type: "string", list: true, description: "Only these link types, e.g. github-pr (repeatable)" },
      { name: "limit", type: "int", default: 100, description: "Max items (max 500)" },
      { name: "cached", type: "bool", description: "Don't fetch: cached live details only, instant" },
      { name: "wait", type: "int", default: 5000, description: "Most ms to wait for live details (max 60000; raise --timeout past it)" },
      { name: "archived", type: "bool", description: "Include archived resources (they have `archived`)" },
    ],
    returns: "{items:[Resource], errors:[{adapter, state, message, retryAt?, hint?}]}",
    examples: [
      "ctrl resources list --space self --type github-pr --fields id,title,live,pending",
      "ctrl resources list --session self --cached",
    ],
  },
  {
    name: "resources refresh",
    summary: "Refetches live details now, ignoring the cache",
    details: [
      "For when cached details look stale (a PR you know just merged). `resources list` already fetches what's due, so this is rarely needed.",
      "Pass resource ids (as `resources list` returns them) or URLs, or a scope like `resources list`. Rate-limit pauses still apply: those adapters show up in `errors` with `retryAt`.",
      "The panel shows the new details too: it shares the cache.",
    ],
    args: [
      { name: "resource", type: "string", positional: true, list: true, placeholder: "[<id|url>...]", description: "Resources to refetch (default: the scope below)" },
      { name: "session", type: "string", list: true, description: "Without ids: these sessions' resources (repeatable; default `current`)" },
      { name: "space", type: "string", description: `Without ids: every session in this space instead (${SPACES})` },
      { name: "type", type: "string", list: true, description: "Only these link types (repeatable)" },
      { name: "limit", type: "int", default: 100, description: "Max items (max 500)" },
      { name: "wait", type: "int", default: 10000, description: "Most ms to wait (max 60000; raise --timeout past it)" },
    ],
    returns: "{items:[Resource], errors:[{adapter, state, message, retryAt?, hint?}]}",
    examples: [
      "ctrl resources refresh github-pr:vercel/next.js#99932",
      "ctrl resources refresh https://github.com/vercel/next.js/pull/99932",
      "ctrl resources refresh --space self --type github-pr",
    ],
  },
  {
    name: "resources archive",
    summary: "Archives resources until they're mentioned again (reply has the `undo` command)",
    details: [
      "Archived resources leave the panel's list for its Archived section, and leave `resources list` (unless --archived). Everywhere, not per space.",
      "A mention after archiving brings the resource back on its own.",
    ],
    args: [{ name: "resource", type: "string", positional: true, required: true, list: true, placeholder: "<id|url>...", description: "Resource ids (as `resources list` returns them) or URLs" }],
    returns: "{archived:[id], changed, undo?}",
    examples: ["ctrl resources archive github-pr:acme/app#51", "ctrl resources archive https://github.com/acme/app/pull/51"],
    mutates: true,
  },
  {
    name: "resources unarchive",
    summary: "Unarchives resources",
    args: [{ name: "resource", type: "string", positional: true, required: true, list: true, placeholder: "<id|url>...", description: "Resource ids or URLs" }],
    returns: "{unarchived:[id], changed}",
    mutates: true,
  },
  {
    name: "models list",
    summary: "Models and variants a harness offers",
    args: [
      { ...harnessArg, default: HARNESSES[0].id },
      { name: "directory", type: "string", description: "opencode: folder whose config applies" },
      { name: "query", type: "string", description: "Name or id contains this text" },
    ],
    returns: "{items:[{ref, providerID, id, name, providerName, variants}]}",
    details: ["`ref` is the value to pass to --model or settings."],
  },
  {
    name: "models refresh",
    summary: "Fetches AI Gateway's model list again for every saved key (ctrl does it once a day on its own)",
    details: [
      "Run it when a model AI Gateway just released is missing from `models list`. Replies once opencode has the new lists.",
    ],
    args: [],
    returns: "{refreshedAt, error, keys:[{id, label, models}]}",
    harness: [
      "opencode: the model menu lists what AI Gateway returns for each key; ctrl writes the lists into opencode's config and makes it reload",
      "fx: lists the models of its own provider (`fx models`), not touched",
    ],
    examples: ["ctrl models refresh"],
    mutates: true,
  },

  // ---------- AI Gateway ----------
  {
    name: "gateway status",
    summary: "Vercel AI Gateway: the saved keys, the active one, and whether each harness uses it",
    details: [
      "Keys are never returned, only their last 4 characters. `credits` is the balance from the last check (Settings → AI Gateway checks again on open).",
      "While `enabled`, every session sends its model requests through AI Gateway with the active key.",
    ],
    args: [],
    returns: "{enabled, active, keys:[{id, label, last4, addedAt, credits?}], harnesses:{opencode:{state, detail?}, fx:{state, detail?}}}",
    harness: [
      "opencode: the key is one of opencode's credentials (`ctrl: <name>`, active for its vercel provider)",
      "fx: runs against ctrl's local relay, which adds the key. Turning AI Gateway on or off reaches fx sessions opened after",
    ],
  },
  {
    name: "gateway add",
    summary: "Saves an AI Gateway API key after checking it with AI Gateway; the first one turns AI Gateway on",
    details: [
      "Pass the key on stdin (`--key -`) so it doesn't show up in `ps` or shell history, e.g. from the Keychain: `security find-generic-password -s my-key -w | ctrl gateway add --name Work --key -`.",
      "Never print or paste the key itself. Saved encrypted with the macOS Keychain.",
    ],
    args: [
      { name: "name", type: "string", description: "Shown in Settings, e.g. \"Work\"" },
      { name: "key", type: "string", required: true, description: "The key. `-` reads stdin (use it)" },
      { name: "use", type: "bool", description: "Make it the active key" },
    ],
    returns: "{id, label, last4, active, changed}",
    examples: ["security find-generic-password -s my-gateway-key -w | ctrl gateway add --name Work --key - --use"],
    mutates: true,
  },
  {
    name: "gateway use",
    summary: "Makes a saved key the one every session uses, and waits until each harness has it",
    args: [{ name: "key", type: "string", positional: true, required: true, placeholder: "<id|name>", description: "Key id or name (case-insensitive)" }],
    returns: "{id, label, changed, harnesses}",
    examples: ["ctrl gateway use Personal"],
    mutates: true,
  },
  {
    name: "gateway on",
    summary: "Every session uses AI Gateway with the active key",
    args: [],
    returns: "{enabled, changed, harnesses}",
    mutates: true,
  },
  {
    name: "gateway off",
    summary: "Each harness goes back to its own login (opencode gets its previous AI Gateway credential back)",
    args: [],
    returns: "{enabled, changed, harnesses}",
    mutates: true,
  },

  // ---------- mcp, tools, skill ----------
  {
    name: "mcp list",
    summary: "opencode's MCP servers and their status",
    args: [],
    returns: "{items:[{name, status, error?}]}",
  },
  {
    name: "mcp reconnect",
    summary: "Reconnects an MCP server",
    args: [{ name: "name", type: "string", positional: true, required: true, placeholder: "<name>", description: "Server name" }],
    returns: "{name}",
    mutates: true,
  },
  {
    name: "tools list",
    summary: "Watched tools: the MCP servers and CLIs in your tools list, with their state in each harness you use",
    details: [
      "Tell a logged-out CLI (state `broken`, e.g. an expired AWS SSO session) from a real failure: when a command fails, look here before retrying.",
      "Broken tools also show as a sticky toast with a fix button in the app.",
    ],
    args: [],
    returns: "{items:[Tool]}",
  },
  {
    name: "tools check",
    summary: "Runs CLI checks now and waits for them (MCP ids: checks the server in every harness you use)",
    args: [
      { name: "id", type: "string", list: true, positional: true, placeholder: "[<id>...]", description: "Tool ids (`cli:aws`, or just `aws`); none = every CLI" },
    ],
    returns: "{items:[Tool]}",
    examples: ["ctrl tools check", "ctrl tools check aws-work"],
  },
  {
    name: "tools scan",
    summary: "Detects MCP servers (opencode and fx configs) and CLIs worth watching (AWS SSO sessions, gh, vercel, pup, gcloud)",
    details: [
      "Without --apply nothing changes: `watched` says what's in the list already.",
      "--apply watches everything found except --skip keys. It only adds: what you already watch stays as it is (stop watching one with `ctrl tools remove`).",
      "The list lives in ~/.config/ctrl/tools.json; the first apply creates it.",
    ],
    args: [
      { name: "apply", type: "bool", description: "Watch what was found" },
      { name: "skip", type: "string", list: true, description: "With --apply: keys not to watch (repeatable)" },
    ],
    returns: "{items:[{key, kind, name, description, watched}], applied}",
    examples: ["ctrl tools scan", "ctrl tools scan --apply --skip gcloud"],
    mutates: true,
  },
  {
    name: "tools add",
    summary: "Watches a CLI: ctrl runs its check in the background and offers the fix when it fails",
    details: [
      "The check runs in /bin/sh with no terminal and must exit 0 while the CLI works.",
      "Pass exactly one fix: --fix-command (ctrl runs it, e.g. a login that opens the browser), --fix-url (opens a page), or --fix-session (types a fix-it prompt into a new session; --fix-prompt to write your own).",
      "Saved in ~/.config/ctrl/tools.json; the first check runs right away. Needs a tools list (`tools scan --apply`).",
    ],
    args: [
      { name: "name", type: "string", required: true, description: "Shown in Settings and toasts, e.g. \"AWS (work)\"" },
      { name: "check", type: "string", required: true, description: "Shell command that exits 0 while the CLI works and is logged in" },
      { name: "fix-command", type: "string", description: "Fix: run this shell command, then check again" },
      { name: "fix-url", type: "string", description: "Fix: open this http(s) page" },
      { name: "fix-session", type: "bool", description: "Fix: start a session with a fix-it prompt" },
      { name: "fix-prompt", type: "string", description: "Fix: start a session with this prompt (implies --fix-session)" },
      { name: "label", type: "string", description: "Fix button label, e.g. \"Log in\" (default: Run, Open or Fix)" },
      { name: "every", type: "int", description: "Minutes between checks (default 10)" },
      { name: "id", type: "string", description: "Id to use (default: from the name)" },
    ],
    returns: "{id, item: Tool}",
    examples: [
      'ctrl tools add --name "AWS (work)" --check "aws sts get-caller-identity --profile work" --fix-command "aws sso login --profile work" --label "Log in"',
      'ctrl tools add --name "GitHub CLI" --check "gh auth status" --fix-session',
    ],
    mutates: true,
  },
  {
    name: "tools remove",
    summary: "Stops watching an MCP server or CLI (a scan can find it again)",
    args: [{ name: "id", type: "string", positional: true, required: true, placeholder: "<id>", description: "Tool id (`cli:aws`, `mcp:linear`, or just the name)" }],
    returns: "{id, changed}",
    mutates: true,
  },
  {
    name: "skill status",
    summary: "ctrl's agent skill (ctrl): installed, outdated, external or missing",
    args: [],
    returns: "{items:[{name, state, path?}]}",
  },
  {
    name: "skill install",
    summary: "Installs ctrl's agent skill (ctrl) into opencode's global skills folder (fx reads it too)",
    args: [
      { name: "name", type: "enum", values: ["ctrl"], positional: true, default: "ctrl", placeholder: "[ctrl]", description: "Skill: ctrl ships one, ctrl" },
    ],
    returns: "{name, state, path?}",
    mutates: true,
  },
  {
    name: "skill list",
    summary: "Every skill on this Mac by name: the folders it's in, and which harness loads it (from the last scan)",
    details: [
      "Read only. Each harness reports the global folders it loads skills from: opencode ~/.config/opencode/skills, ~/.claude/skills, ~/.agents/skills; fx ~/.fx/skills and the same three.",
      "A skill's `harnesses` are the ones that load it. Copies in other agents' folders (Codex, Cursor, installed Claude Code plugins) have no `harnesses`: sessions don't see them.",
      "ctrl scans a few seconds after launch, when Settings opens and every 6 hours; `ctrl skill scan` scans now.",
    ],
    args: [{ name: "partial", type: "bool", description: "Only skills some harness doesn't load" }],
    returns: "{scannedAt, home, harnesses:[{harness, folders}], items:[{name, description?, harnesses, copies:[{path, harnesses, link?}]}]}",
    examples: ["ctrl skill list --partial"],
  },
  {
    name: "skill scan",
    summary: "Scans skill folders now, then answers like `skill list`",
    args: [{ name: "partial", type: "bool", description: "Only skills some harness doesn't load" }],
    returns: "{scannedAt, home, harnesses, items}",
  },
  {
    name: "skill uninstall",
    summary: "Removes ctrl's copy of its agent skill (ctrl)",
    args: [
      { name: "name", type: "enum", values: ["ctrl"], positional: true, default: "ctrl", placeholder: "[ctrl]", description: "Skill: ctrl ships one, ctrl" },
    ],
    returns: "{name, state, path?}",
    mutates: true,
  },

  // ---------- worktrees ----------
  {
    name: "worktree up",
    summary: "A ready-to-work git worktree of a repo for this session: checked out at the latest base branch, dependencies installed",
    details: [
      "Instant when the repo's pool has a warm worktree. Otherwise it's built now (checkout + the repo's setup command), which can take minutes: `cold` is true.",
      "<repo> is the path of a git checkout on this Mac (anywhere inside it works), the name of a repo ctrl already manages, or a GitHub repo (owner/repo or its URL): the checkout ctrl manages with that origin, else ctrl clones it once (gh, else git). A repo seen for the first time is registered on its own: base branch from origin, setup command from its lockfile.",
      "The worktree is attached to the session (default: the one you run in) and shows in its resources. Each call takes another worktree, so a session can hold several, of one repo or of many: `ctrl worktree list` shows the ones it holds.",
      "It's on a detached HEAD: create a branch before committing (`git switch -c <branch>`). Work in it with its `path` as working directory; the session itself doesn't move.",
      "Released when its session is archived or deleted, or with `ctrl worktree down`.",
      "When the pool is empty it takes over the pool's build closest to done, and while a session waits on a build, no other build of that repo starts.",
      "A build outlives this call: after a TIMEOUT (90s by default, below most agents' own command limits) or a killed command, run the same command again to keep waiting for the same worktree. One your session never asks for again goes back to the pool 10 minutes after it's ready, unless you changed something in it.",
    ],
    args: [
      { name: "repo", type: "string", positional: true, required: true, placeholder: "<repo>", description: "Path of a git checkout, the name of a repo ctrl manages (`ctrl worktree config`), or owner/repo on GitHub" },
      { name: "session", type: "string", description: "Session that holds it (selectors as for <session>); default `self`" },
      { name: "skip-setup", type: "bool", description: "When it has to be built: don't run the repo's setup command, for a checkout in seconds (reading, reviewing, editing); `ctrl worktree setup` installs later" },
      { name: "timeout", type: "int", default: 90000, description: "Give up waiting for a build after this many ms (TIMEOUT); the build goes on, run the same command again to keep waiting" },
    ],
    returns: "Worktree & {cold:boolean, hint?:string}",
    examples: [
      "ctrl worktree up ~/code/acme-app",
      'cd "$(ctrl worktree up ~/code/acme-app | jq -r .data.path)" && git switch -c my-feature',
      "ctrl worktree up vercel/next.js",
      "ctrl worktree up ~/code/acme-app --skip-setup",
      "ctrl worktree up acme-app --fields id,path,branch",
    ],
    mutates: true,
  },
  {
    name: "worktree setup",
    summary: "Runs the repo's setup command (installs dependencies) in a worktree you hold",
    details: [
      "For a worktree taken with --skip-setup (`setupSkipped`), or whose setup failed (`setupFailed`). Clears those once it succeeds.",
      "Waits for the command. A run outlives this call: after a TIMEOUT (90s by default) or a killed command, run the same command again to keep waiting for it.",
      "While it runs, no warm build of that repo starts, so nothing competes with it.",
    ],
    args: [
      { name: "worktree", type: "string", positional: true, placeholder: "[<id|path>]", description: "Worktree id or path (default: the worktree the current folder is in)" },
      { name: "timeout", type: "int", default: 90000, description: "Give up waiting after this many ms (TIMEOUT); the command goes on, run this again to keep waiting" },
    ],
    returns: "Worktree & {ran:boolean, hint:string}",
    examples: ["ctrl worktree setup k3x9qd", "ctrl worktree setup"],
    mutates: true,
  },
  {
    name: "worktree down",
    summary: "Gives a worktree back to its repo's pool",
    details: [
      "Recycling resets it to the base branch, so this refuses (CONFLICT) while it has uncommitted files, commits no remote has, or commits on a detached HEAD: commit and push first, or pass --force to discard (branches stay in the repo, detached commits get a rescue ref under refs/ctrl/rescue/).",
      "Its folder goes away: don't use the path afterwards.",
      "Rarely needed: archiving a session releases its worktrees.",
    ],
    args: [
      { name: "worktree", type: "string", positional: true, placeholder: "[<id|path>]", description: "Worktree id or path (default: the worktree the current folder is in)" },
      { name: "force", type: "bool", description: "Release it even with unsaved work" },
    ],
    returns: "{id, repo, path, released:true, branch:string|null, forced:boolean, rescueRef:string|null}",
    examples: ["ctrl worktree down", "ctrl worktree down k3x9qd", "ctrl worktree down ~/.ctrl/worktrees/acme-app-3f9c/k3x9qd --force"],
    mutates: true,
  },
  {
    name: "worktree list",
    summary: "Worktrees: the ones your session holds, or all of them",
    details: [
      "Run inside a session: the worktrees it holds (`scope: \"session\"`). Outside one, or with --all: every worktree, warm ones in the pools included.",
      "`branch` and `commit` are read from git as you ask.",
    ],
    args: [
      { name: "all", type: "bool", description: "Every worktree, not only your session's" },
      { name: "session", type: "string", description: "Worktrees this session holds (selectors as for <session>)" },
      { name: "repo", type: "string", description: "Only this repo's (path or name)" },
      {
        name: "status",
        type: "enum",
        list: true,
        values: ["ready", "attached", "building", "released", "resetting", "removing"],
        description: "Only these statuses (repeatable)",
      },
      limit,
      cursor,
    ],
    returns: '{items:[Worktree], next:string|null, total:number, scope:"session"|"all"}',
    examples: ["ctrl worktree list --fields id,repo,path,branch", "ctrl worktree list --all --status attached"],
  },
  {
    name: "worktree config",
    summary: "Worktree settings: every repo ctrl manages, or one repo (add it, change how its worktrees are made, or forget it)",
    details: [
      "Without <repo>: the worktree folder, the settings (also under `ctrl settings`), the background jobs with what they last did, and every repo with its pool and usage.",
      "With <repo>: that repo. A new one is added (base branch and setup command detected) and gets a warm worktree right away. Flags change it; --forget removes it.",
      "Everything in Settings → Worktrees has a command: the folder and the background jobs are settings (`ctrl settings set worktreeRoot <path>`, `worktreePoolAuto`, `worktreeCleanup`, `worktreeUpdateRepos` true|false), and `worktree cleanup --apply` and `worktree update` run the jobs now.",
      "The pool size (`target`) is sized from the last 7 days of use unless --warm pins it: the smallest pool that would have served 98% of requests instantly, at most 4 (each is a full checkout with its dependencies) and at most the repo's cap (--max-total). One for a repo unused for a week, none after 30 days.",
    ],
    args: [
      { name: "repo", type: "string", positional: true, placeholder: "[<repo>]", description: "Path of a git checkout, or a managed repo's name" },
      { name: "name", type: "string", description: "Short name to use instead of the path; \"\" clears it" },
      { name: "base", type: "string", description: "Branch worktrees start from (default: origin's default branch)" },
      { name: "setup", type: "string", description: "Shell command run in every new worktree, e.g. \"pnpm install --frozen-lockfile\"; \"\" for none" },
      { name: "warm", type: "string", description: "Warm pool size: a number, or `auto` to size it from usage" },
      { name: "max-total", type: "int", description: "Most worktrees of this repo on disk; warm ones stop being built past it (default 30)" },
      { name: "forget", type: "bool", description: "Stop managing the repo and remove its idle worktrees (refused while a session holds one)" },
    ],
    returns: "{root, settings, jobs, repos:[WorktreeRepo]}, or with <repo>: WorktreeRepo & {changed}",
    examples: [
      "ctrl worktree config",
      "ctrl worktree config ~/code/acme-app",
      'ctrl worktree config ~/code/acme-app --name app --setup "pnpm install --frozen-lockfile"',
      "ctrl worktree config app --warm 3",
      "ctrl worktree config app --warm auto",
    ],
    mutates: true,
  },
  {
    name: "worktree prewarm",
    summary: "Starts building warm worktrees for a repo now, without waiting for them",
    details: ["Up to the repo's pool size and at least one, or --count. The reply shows the pool as it is right after: `counts.building` are on their way, and `waiting` says why more aren't yet (e.g. queued behind other repos' builds)."],
    args: [
      { name: "repo", type: "string", positional: true, required: true, placeholder: "<repo>", description: "Path of a git checkout, or a managed repo's name" },
      { name: "count", type: "int", description: "Warm worktrees to have" },
    ],
    returns: "WorktreeRepo",
    mutates: true,
  },
  {
    name: "worktree cleanup",
    summary: "What the cleanup job would do, or does with --apply",
    details: [
      "released: worktrees whose session is archived or deleted. dropped: worktrees whose folder is gone. removed: folders in the worktree folder that ctrl doesn't track, older than an hour.",
      "ctrl runs this itself every hour and after a session is archived (the worktreeCleanup setting), so it's rarely needed.",
    ],
    args: [{ name: "apply", type: "bool", description: "Do it (default: only list)" }],
    returns: "{released:[{id, path, sessionID, reason}], dropped:[{id, path}], removed:[path], applied:boolean}",
    mutates: true,
  },
  {
    name: "worktree update",
    summary: "Fetches the repos worktrees come from and fast-forwards your own checkouts, now",
    details: [
      "What the hourly job does when the worktreeUpdateRepos setting is on: every repo a worktree was taken from in the last 30 days is fetched, and your checkout of it is fast-forwarded only when it's on its base branch with nothing uncommitted.",
      "`repos[].result` says what happened to each checkout: Updated to <commit>, Up to date, On <branch>, Has uncommitted changes…",
    ],
    args: [],
    returns: "{summary:string, repos:[{repo, source, result, at}]}",
    mutates: true,
  },

  // ---------- events ----------
  {
    name: "events",
    summary: "Streams changes as NDJSON, one event per line, until killed",
    details: [
      "Types: session.created, session.updated (title, space, status, archived), session.deleted, focus.changed, spaces.changed, settings.changed, tool.changed (id, state, detail; state null = no longer watched).",
      "For a single \"tell me when it's done\", prefer `session wait`.",
    ],
    args: [
      { name: "type", type: "string", list: true, description: "Only these event types (repeatable)" },
      { name: "session", type: "string", list: true, description: "Only events about these sessions (repeatable)" },
    ],
    returns: 'one JSON object per line: {type, at, sessionID?, session?, changes?, id?, state?, detail?}',
    stream: true,
  },
]

export const ALIASES: AliasSpec[] = [
  { name: "status", target: "app status" },
  { name: "focus", target: "session focus" },
  { name: "ref", target: "session ref" },
  { name: "ls", target: "session list" },
]

/** Shapes referenced by `returns`. */
export const OBJECTS: Record<string, string> = {
  Session: `{
  id: string                 // "ses_…" (opencode) | "fx:…" (fx)
  harness: ${HARNESS_IDS}
  title: string
  directory: string
  spaceID: string | null     // null = in no space
  archived: number | null    // archived at (ms); null = not archived
  createdByAgent: {agent: string, by: string | null, at: number} | null   // made by an agent with \`session new\`; by = its own session
  muted: boolean             // plays no sounds (session mute)
  parentID: string | null    // parent session (child sessions); can be in another space, or deleted
  children: string[]         // ids of its direct child sessions, archived ones too
  worktrees: [{id, repo, path}]   // git worktrees it holds (ctrl worktree up)
  status: "needs-input" | "running" | "failed" | "unread" | "idle"
  statusDetail?: string      // e.g. "Waiting for permission: bash"
  updated: number            // ms
  current: boolean           // on screen right now
  live?: boolean             // fx: has a running fx process in ctrl
  elsewhere?: boolean        // fx: open in an fx outside ctrl
}`,
  Tool: `{
  id: string                 // "mcp:<server>" | "cli:<id>"
  kind: "mcp" | "cli"
  name: string
  state: "ok" | "checking" | "pending" | "disabled" | "broken" | "needs-auth" | "missing"   // broken, needs-auth, missing need the user
  detail?: string            // why it's broken: the error, or the check's last line of output
  check?: string             // cli: the check command
  checked?: number           // cli: when the check last finished (ms)
  fix: "command" | "url" | "session"   // what its fix button does (MCP servers: session)
  label: string              // fix button label
  fixing?: boolean           // a fix command is running
  harnesses?: [{harness: ${HARNESS_IDS}, state: Tool["state"] | "not-set-up" | "unused", detail?, label?}]
                             // MCP: per harness; unused = no session of it open, so not checked
  custom?: boolean           // cli: added by hand (scans never touch it)
}`,
  Worktree: `{
  id: string
  repo: string               // repo name
  source: string             // the checkout it's a worktree of
  path: string               // work here: pass it as working directory
  status: "ready" | "attached" | "building" | "released" | "resetting" | "removing"
                             // ready: warm in the pool · attached: a session holds it · released: given back, waiting to be recycled
  sessionID: string | null   // session that holds it
  branch: string | null      // checked out right now; null = detached HEAD
  commit: string | null
  baseBranch: string         // branch it started from
  baseCommit: string | null  // commit of the base branch it was warmed at
  warmedAt: number | null    // when it was last brought up to the base branch (ms)
  attachedAt: number | null
  setupFailed?: true         // the repo's setup command failed in it: run it yourself
  setupSkipped?: true        // taken with --skip-setup: dependencies not installed (ctrl worktree setup)
  settingUp?: true           // ctrl worktree setup is running in it
}`,
  WorktreeRepo: `{
  source: string             // your own checkout: worktrees are created from it
  label: string              // name, else the folder name: \`ctrl worktree up <label>\`
  name?: string
  baseBranch: string
  setup: string | null       // shell command run in every new worktree
  warm: number | null        // pinned pool size; null = sized from usage
  target: number             // pool size in effect
  auto: boolean
  maxTotal: number
  counts: {ready, attached, building, released, total}
  usage: {taken, instant, buildMs, lastTaken}   // last 7 days: worktrees taken, share that came warm (0-1), median build time
  waiting?: string           // why it's short of warm worktrees with none being built (queued, backoff, cap)
  error?: string             // why the last build failed
  updated?: {at, result}     // what the update job last did to the checkout
}`,
  Space: `{
  id: string
  name: string
  index: number              // position in the sidebar, 0 = top
  collapsed: boolean
  directory: string | null   // folder new sessions start in; null = defaultDirectory setting, else ~
  harness: ${HARNESS_IDS} | null   // null = app default
  models: {${HARNESSES.map((h) => `${h.id}: string | null`).join(", ")}}   // model ref per harness: ${HARNESSES.map((h) => `${h.id} "${MODEL_FORMATS[h.modelRef]}"`).join(", ")}
  modelEnabled: boolean
  instructions: string | null
  ctrlInstructions: boolean | null   // ctrl instruction on its opencode sessions; null = app setting
  sessions: number           // non-archived sessions in it
  status: Session["status"]  // most urgent of its sessions
}`,
  Resource: `{
  id: string                 // canonical key, e.g. "github-pr:vercel/next.js#99932"
  type: string               // e.g. "github-pr", "session" for a referenced session, "worktree" for a git worktree it holds
  url: string                // sessions: ctrl://session/<id>
  title: string
  subtitle?: string
  mentions: number
  sessions: number           // how many of the queried sessions mention it
  first: number, last: number
  sharedByYou: boolean       // pasted in a prompt (vs only mentioned by the agent)
  archived?: number          // archived at (ms), until mentioned again; only listed with --archived
  session?: Session | null   // type "session": the referenced session (archived ones too), null once deleted
  live?: {title?, subtitle?, tone?, chips?, details?, fields?, missing?, fetched}   // live details, when its adapter has them
  // live.fields: the same details as plain values (null = unknown):
  //   github-pr      {state: open|closed|merged, draft, ci: success|failure|pending, review: approved|changes_requested|review_required,
  //                   mergeable: mergeable|conflicting|unknown, autoMerge, author, additions, deletions,
  //                   reviewers: pending review requests, comma-separated logins / team slugs}
  //   github-issue   {state: open|closed, stateReason, author}
  //   github-commit  {ci, author}
  //   github-repo    {archived, description}
  //   vercel-deployment {state: ready|error|canceled|building|initializing|queued, target, url, branch, commit, creator}
  //   vercel-project {framework, productionState, productionUrl, productionCommit}
  //   worktree       {repo, source, path, branch, status, baseCommit}   (a git worktree the session holds, url ctrl://worktree/<id>)
  pending?: true             // still being fetched when --wait ran out; live is the cached version, if any
}`,
}

export const GLOBAL_FLAGS: ArgSpec[] = [
  { name: "pretty", type: "bool", description: "Indent the JSON (same content)" },
  { name: "fields", type: "string", description: "Comma-separated fields to keep in each object (`items` too), e.g. id,title" },
  { name: "timeout", type: "int", default: 15000, description: "ms to wait for the app (`session wait` has its own)" },
]

export const commandByName = (name: string) => COMMANDS.find((c) => c.name === name)
