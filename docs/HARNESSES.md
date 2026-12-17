# Harnesses

ctrl runs two coding agents, called harnesses: [opencode](https://opencode.ai) and [fx](https://fx.sh).
Sessions of both kinds sit side by side in the sidebar, in Recents and inside the same space.

- **Pick the harness for new sessions** on the welcome screen at first launch, or later in
  **Settings → Sessions → Harness**. A space can override it in
  its space settings. The space ⋯ menu also has **New session with**, listing every installed harness. When the
  chosen one isn't installed, new sessions go to the first one that is.
- **fx 0.0.17 or newer** for everything below (`fx acp`). With older fx, sessions are listed and open
  read-only, and new ones can't be created.
- **Only one needs to be installed.** ctrl shows the sessions of whichever harnesses it finds.
  **Settings → Sessions** shows what's installed, with the install command for what isn't.
- **No harness tag.** fx and opencode sessions look the same in the sidebar.

## Principle: configure once, every harness follows

ctrl is not an opencode app or an fx app. It's one app that runs any harness, and the place you configure
them all. You set things up once in ctrl, and ctrl applies them to every harness, so you never have to
configure a harness by hand.

```text
             Settings (in ctrl's words)
   theme · text size · model · instructions · skills · tools · worktrees
                          │
                 ctrl applies each one
            ┌─────────────┼─────────────┐
            ▼             ▼             ▼
        opencode         fx         next harness
   (config, plugin)  (acp, env)        (...)
```

- **Settings are high level, in ctrl's words.** "Dark theme", "bigger text", "this model", "these skills",
  "these MCP servers", not "opencode's `cli.json`" or "fx's `settings.json`". A setting is named and described
  without a harness in it.
- **ctrl does the per-harness work.** Each harness gets the setting the way it understands it: config files,
  environment variables, system prompts, skill folders, CLI flags. That code lives behind the harness interface
  (`HarnessSource` in `src/main/harness.ts`, see [Adding a harness](#adding-a-harness)), not in the settings UI.
- **One setting, all harnesses.** A new setting applies to every harness ctrl runs. When one can't take it
  yet, the setting stays generic: its row in the [support table](#support-table) says what's missing and why,
  instead of a harness-specific setting or "opencode only" in the UI.
- **Switching harness just works.** Picking another harness for a space, or the app, must not mean setting
  anything up again.

When building a feature, ask: where would a user set this, in ctrl's words? How does it reach each harness?
What does the support table say for each?

## How each one runs

```text
opencode: 1 chat view ◄── @opencode/client ──► opencode service
          (switched in place)                  (owns sessions + running turns)
fx:       1 `fx acp` process per open session (Agent Client Protocol over its stdio), up to 12 live
          (ctrl sends prompts and answers permissions; fx streams the reply; src/main/fx-chat.ts)
          (no server, no plugin API: ctrl reads ~/.fx/sessions, asks `fx sessions --live`)
```

Every session shows as a chat: ctrl runs no terminal, for any harness. The difference comes from the harnesses
themselves. opencode has a background service, so ctrl reads sessions and live state from it and the chat
view talks to it directly. fx is a single process per session with files on disk, so ctrl keeps a process per
open session and reads its files.

fx sessions made in a terminal (before ctrl ran every fx session as a chat, or in fx itself) are read-only:
they stay in the sidebar (rename, move, archive, delete), and their prompts and replies read from their log,
but they can't be continued.

## Support table

✅ supported · ⚠️ partial · ⏳ waiting on the harness · ❌ not supported · n/a doesn't apply

| Feature | opencode | fx | Notes |
|---|---|---|---|
| Sessions in the sidebar, spaces, Recents | ✅ | ✅ | opencode: sessions idle for 30+ days show once the Archived section opens, the palette searches or a CLI command runs |
| Mix both kinds in one space | ✅ | ✅ | |
| New sessions listed before their first message, kept across restarts | ✅ | ✅ | opencode creates them right away · fx writes a session at its first prompt: ctrl lists it until then (src/main/unstarted.ts), and starts a fresh fx for it when its process is gone |
| Sessions made in a terminal | n/a | ⚠️ | fx: read-only, their prompts and replies from the end of their log (no tool calls); no composer |
| Drafts per session (chat view), pencil in the sidebar | ✅ | ✅ | ctrl-side |
| `@` mentions of sessions and resources (chat view) | ✅ | ✅ | ctrl-side · fx gets session mentions without the leading `@` (sessionMention), like a dropped session |
| Images and videos in replies (chat view, phone) | ✅ | ✅ | ctrl-side: `![alt](path-or-url)` in the reply text, files served by ctrl |
| Archive / unarchive | ✅ | ✅ | ctrl-side; archiving also marks the session read |
| Archived sessions open read-only | ✅ | ✅ | scrolling still works; Unarchive in the bar unlocks it |
| Move between spaces, drag and drop | ✅ | ✅ | |
| Child sessions (tree in the sidebar, `--parent`) | ✅ | ✅ | ctrl-side |
| ⌘1–9 jump, ⌘P title search | ✅ | ✅ | |
| ⌘P message search | ✅ | ✅ | opencode: through the service · fx: tails each session's log |
| Resources panel (links per session / space) | ✅ | ✅ | Same index as search |
| Worktrees (`ctrl worktree up`, shown as resources, released on archive) | ✅ | ✅ | ctrl-side · opencode: the ctrl instruction tells agents to take one, and a subagent's goes to its root session · fx: agents learn it from the ctrl skill only |
| Referenced sessions in Resources | ✅ | ✅ | |
| ctrl Companion (sessions that mentioned what's on screen) | ✅ | ✅ | Same index as search |
| New session from screen (⌃⌥⌘Space, or the companion's New button) | ✅ | ✅ | opencode: the new-session screen with the link in its composer; fx: a new session with the link in its composer |
| Links and search updated during a turn | ⚠️ | ✅ | opencode: links in your prompt right away, the agent's at the end of the turn · fx: each step as fx logs it (within ~5s) |
| Rename | ✅ | ⚠️ | fx 0.0.17 keeps titles in a log only fx writes, so ctrl keeps the rename (fx's own `/resume` picker still shows fx's title). Older sessions: written once no fx process has the session |
| Delete | ✅ | ✅ | fx: the session folder (and its subagents') goes to the Trash |
| New session in a space's folder | ✅ | ✅ | |
| Harness per space / app default | ✅ | ✅ | |
| Custom model per space / app default | ✅ | ✅ | Picked separately per harness, kept in one map keyed by harness id (`models`, `defaultModels`) · fx: `--model` and `--effort` |
| Variant / effort (in the model menu) | ✅ | ✅ | fx: each model's `efforts` from `fx models --json` |
| Space instructions | ✅ | ⚠️ | fx: the new session's system prompt (`fx acp`), from creation: an edit reaches new sessions only; a session moved to another space keeps its first space's |
| ctrl instructions (agent knows it's in ctrl) | ✅ | ⚠️ | fx: in the same system prompt, from creation: turning it off later doesn't reach sessions started with it |
| Switching sessions | ✅ instant | ⚠️ | fx: instant once open, about 1s the first time (`fx acp` loads the session) |
| Many sessions open at once | ✅ | ⚠️ | fx: up to 12 live processes, the least recently used idle ones are closed past that |
| Turns keep running when ctrl quits | ✅ | ❌ | fx has no background service: quitting stops the turn |
| Sessions open at quit come back | ✅ | ✅ | fx: their `fx acp` processes start again at launch, one at a time |
| Status: running | ✅ | ✅ | fx: its `fx acp` process, else `recovery.json` (the turn in progress) or the end of its log |
| Status: needs you (permission, question) | ✅ | ⚠️ | fx: only for sessions ctrl runs (a permission waiting in their `fx acp` process); questions: ctrl's own, so both |
| Status: failed | ✅ | ⚠️ | fx: only for sessions ctrl runs (the turn's error from `fx acp`) |
| `ctrl session read` of a turn in progress | ✅ | ✅ | fx: logs each step as it happens |
| Status: finished, unread | ✅ | ✅ | fx: read state kept by ctrl |
| Background shells and subagents (sidebar icon once the turn is over) | ✅ | ⚠️ | opencode: shell events + subagent sessions; shells already running at launch are found in the folders of sessions updated in the last 6 hours · fx: subagents from `fx sessions --live`; its background shells aren't exposed |
| A message sent mid-turn moves the shell or subagent holding the turn to the background (chat view, phone) | ✅ | ❌ | opencode: `session.background`, the TUI's own ⌃B, after 3 seconds · fx: not over ACP |
| List the shells and subagents still running, and stop one (chat view: click the count under the composer) | ✅ | ❌ | opencode: `shell.remove`, `session.interrupt` on the subagent · fx: no way to stop a subagent from outside |
| Background shells and subagents under the composer (`1 subagent · 1 shell`) | ✅ | ❌ | Like opencode's own TUI footer, after context and cost · fx: its background shells aren't exposed |
| Status of sessions that aren't open | ✅ live | ⚠️ | fx: from its logs and `fx sessions --live` (running, finished), polled every 2s |
| Sounds | ✅ | ⚠️ | Same as status: fx's "needs you" and "failed" only for sessions ctrl runs. fx's own sounds are turned off (`FX_SOUND=off`) |
| Sessions open in another terminal | ✅ | ⚠️ | fx allows one process per session: shown, but ctrl can't open or delete them until that fx quits |
| Skills audit (Settings → Skills) | ✅ | ✅ | `skillFolders()`: opencode reads `~/.config/opencode/skills`, `~/.claude/skills`, `~/.agents/skills`; fx also `~/.fx/skills`, which opencode doesn't |
| Reference a session (drag onto the chat) | ✅ | ✅ | Works across harnesses: the agent runs `ctrl session read` |
| Drop files from Finder | ✅ | ✅ | |
| Drag a resource onto the chat | ✅ | ✅ | Pastes its link, or its session mention |
| Light / dark (Settings → Appearance) | ✅ | ✅ | ctrl-side |
| Text size (Settings → Appearance) | ✅ | ✅ | ctrl-side: the chat view's scale |
| ctrl's skill and command (Settings → Agents: `ctrl`) | ✅ | ✅ | Installed in `~/.config/opencode/skills`, which fx reads too |
| MCP servers: scan, status, set up, sign in | ✅ | ✅ | opencode: its service pushes status, sign-in through `/mcps`. fx: `fx mcp list` / `show` polled only while an fx session is open, `fx mcp add` / `login` run by ctrl |
| Fix a broken tool (toast or Settings → Tools) | ✅ | ⚠️ | ctrl runs the CLI checks for both · a fix always opens the new-session screen with its prompt in the composer (an opencode session once sent), even for an fx MCP server or when fx is the default harness · opencode sign-in: the agent tells you to run `opencode mcp auth <name>` |
| Chat: ctrl's `/` commands (`/archive`, `/quit`, `/rename`, `/move`, `/child`, `/new`) | ✅ | ✅ | ctrl-side (src/main/slash.ts) |
| `ctrl` CLI: list, file, archive, focus, rename, reference, read | ✅ | ✅ | [CLI.md](CLI.md) |
| `ctrl` CLI: `self` | ✅ | ✅ | opencode: `OPENCODE_SESSION_ID` · fx: `FX_SESSION_ID`, which fx sets in its agent's commands |
| `ctrl session new` | ✅ | ✅ | fx: the id comes right away (`session/new`); fx writes the session at its first prompt |
| `ctrl session send` | ✅ background | ✅ background | fx: through its `fx acp` process, started in the background if needed; CONFLICT when open in another terminal, or made in a terminal (read-only) |
| `ctrl` typing without sending (`--no-submit`, `reference`) | ⚠️ | ⚠️ | Into the chat composer, so the session must be on screen (`--focus`) |
| `ctrl session stop` | ✅ | ⚠️ | fx: only for sessions ctrl runs |
| Remote control: chat on the phone | ✅ | ✅ | fx sessions made in a terminal open read-only |
| Chat on the desktop | ✅ | ✅ | Every session, always (no terminal). fx sessions made in a terminal open read-only |
| Chat: queued messages (inbox) | ✅ | ⚠️ | fx: a message sent mid-turn steers; it waits in the inbox until fx takes it (fx has no queue yet: vercel-labs/fx#1786) |
| Chat: question forms | ✅ | ✅ | ctrl's own `ask_user` tool over MCP (`src/main/ask.ts`): opencode through its global config (its `question` tool turned off while ctrl runs), fx per session over ACP (`mcpServers`). The call waits for your answer; ctrl quitting fails it |
| Chat: answered questions stay in the conversation | ✅ | ✅ | ctrl keeps them and draws each in place of its tool call (`src/main/questions.ts`) · opencode: also its `question` tool's in older sessions, and forms posted on their own |
| Chat: `/` commands (desktop and phone) | ✅ | ❌ | opencode: `/compact` (`session.compact`, queued after a running turn) · fx: lists no commands over ACP (`availableCommands: []`) and reads `/compact` as a plain message |
| Chat: compactions shown in the conversation | ✅ | ❌ | opencode: its compaction messages (running, done, failed) · fx: sends no compaction event over ACP |
| Chat: cost and context under the composer | ✅ | ✅ | ctrl prices each model call's tokens at AI Gateway's price (`src/main/gateway/prices.ts`) · opencode: tokens per assistant message; models AI Gateway doesn't list keep opencode's cost · fx: tokens from its log (`set usage` + `model_call`), context from its `usage_update` (else the log's newest call); models outside AI Gateway (codex, grok subscriptions) cost 0 |
| Chat: PDFs attached to a message | ✅ | ⚠️ | fx: sent as an embedded resource, untested with fx 0.0.17 |
| AI Gateway: every session uses the active key (Settings → AI Gateway) | ✅ | ⚠️ | opencode: ctrl adds the key to opencode's credentials (`ctrl: <name>`, active for its `vercel` provider) and puts back the one that was active when you turn it off; switching keys reaches running sessions · fx: runs with `FX_AUTH_MODE=host-managed` and `FX_PROVIDER=gateway` against ctrl's local relay, which adds the key (`src/main/gateway/relay.ts`). Switching keys reaches its next request; turning AI Gateway on or off reaches sessions opened after (open ones once restarted) |
| AI Gateway: a key per session (model menu → AI Gateway key) | ✅ | ❌ | opencode: a provider per key (`ctrl-<key id>` in its global `opencode.json`, `canonical: "vercel"`) with that key's models and credential · fx: still the active key for every session; its relay would need to know which session a request comes from |
| AI Gateway model list (fetched by ctrl, refreshed daily, `ctrl models refresh`) | ✅ | ❌ | opencode: the model menu lists what AI Gateway returns for each key, and ctrl writes it into the key's provider · fx: lists its own provider's models (`fx models`) |
| Favorite models + variants (1–9 in the model menu, ⇧⌘/ next, ⌘/ menu) | ✅ | ✅ | ctrl-side, matched by model id · chat view only |
| Welcome screen | ✅ | ✅ | First launch: shows what's installed, lets you pick when both are, install commands when neither is |

## Adding a harness

A harness is one entry in a list plus one class. Everything ctrl reads from a running harness goes through
`HarnessSource` in `src/main/harness.ts`; everything it knows without running it is its `HarnessInfo` in
`HARNESSES` (`src/shared/types.ts`). Only the required part is needed to see its sessions; each optional
capability turns on one piece of UI, and is simply hidden for harnesses that don't implement it.

1. **Entry in `HARNESSES`** (`src/shared/types.ts`), and its id in `Harness`:
   - `name`, `blurb`, `site`, `install` (and `upgrade` for a version too old): the welcome screen, Settings →
     Sessions (installed and version rows, install command) and `HARNESS_MISSING` errors.
   - `prefix`: what its session ids start with in ctrl ("fx:"), so they don't collide with another harness's
     (`harnessOf()`). Only opencode has none.
   - `modelRef`: `provider` (`<provider>/<model>[#<variant>]`) or `bare` (`<model>[#<effort>]`), for model refs in
     the CLI and settings (`parseModel()` / `formatModel()` in `src/shared/cli/settings.ts`) and their hints.
   - `noAtMentions`: it reads a leading `@` as a file, so session mentions go without it (`sessionMention()`).
   - `live`: its sessions run only in processes ctrl starts (no background service): the CLI shows `live` and
     stops only those.
   - `featured`: listed first on the welcome screen.

   Everything else follows the list: the harness menus (Settings, space settings, "New session with"), a default
   model row in Settings → Sessions, its installed row there, `defaultModels.<harness>`, `--harness` everywhere in
   the CLI, `space set --model <harness>=…`, `session ref --for`, a column for MCP servers in Settings → Tools.
2. **Sessions (required):** a class implementing `HarnessSource` (`sessions`, `problem`, `started`), listed in
   `harnesses()` in `src/main/main.ts` with its install check in `checks()`, its `start()` called once ctrl
   finds it installed. `src/main/fx.ts` is the smallest example.
3. **New sessions:** `create(cwd, { model, instructions, ctrl })` returns the new session's id, applying the
   space's (or the app's) model, the space instructions and the ctrl instruction the harness's way; it throws a
   `HARNESS_MISSING` CliError with the install command until `started`. Every way to start a session goes through
   it (sidebar, menus, phone, `/new`, `ctrl session new`), and the harness joins the "New session with" menu
   and the fallback when the chosen harness isn't installed (`creatable()`, `pickHarness()`). A harness that
   writes a session only at its first prompt adds it to the unstarted list (`src/main/unstarted.ts`) and says when
   it has a turn (`used()`), like fx.
4. **Chat:** how a session shows on the right (`chat` below). Every session shows as a chat: ctrl runs no
   terminals.
5. **Optional capabilities**, any time later, one by one:
   - `rename()`, `remove()`: renaming and deleting a session (sidebar, `/rename`, the CLI).
   - `models()`: the models it offers, for the model menus, Settings and `ctrl models list --harness <id>`.
   - `sessionState()`: whether it still has a session ctrl doesn't list, so worktrees go back once it's gone.
   - `rootSession()`: the root session of a subagent's, for worktrees and `ctrl session read`.
   - `syncCtrlInstructions()`: the ctrl instruction turned on or off for an open session (opencode: per message).
   - `server` and `restart()`: its background service, shown in Settings → Sessions with Restart when broken.
   - `activity()`: background shells and subagents per session (sidebar icon).
   - `work`: lists what `activity()` counts and stops one of them (the chat view's list under the composer).
   - `background()`: moves the shell or subagent that holds a session's turn to the background, so a message
     sent mid-turn from a chat is read without waiting for it.
   - `chat`: its sessions as a chat, on the desktop and the phone. A `HarnessChat`
     reads pages of messages as ctrl's chat items, sends, stops and answers permissions; inbox, question forms,
     images, model, stats and `/` commands (`commands`) are optional.
     `src/main/opencode-chat.ts` reads opencode's client; `src/main/fx-chat.ts` runs `fx acp` and builds the
     items from its updates (`src/main/acp/`, reusable for any agent that speaks ACP). `src/main/chat.ts`
     routes the chat views to them.
   - Questions: give its sessions ctrl's question server (`src/main/ask.ts`, an MCP server over HTTP) with a URL
     or metadata that says which session asks, turn its own question tool off, and set `ask` on the tool part
     of a call to it (`ChatPart`), so the chat draws the question there.
   - `skillFolders()`: the global folders it loads skills from, for its column in Settings → Skills.
6. **MCP servers:** its entry in `ToolsService`'s per-harness map (`src/main/tools/service.ts`): where a server
   stands in it, adding one, the fix prompt, and a sign-in ctrl runs itself if it has one.
7. **Support table** above: add a column and fill in what works.

Still split by hand in `src/main/main.ts`, to fold in as the harnesses move to one runtime: what's on screen
(opencode's new-session screen vs a chat), sessions reopened at launch (fx's processes), fx's read state, the
session menu's fx items, and `ctrl session send` / `stop`. The CLI finds `self` from `OPENCODE_SESSION_ID` and
`FX_SESSION_ID` (`src/cli/cli.ts`).

Next: every harness through the AI SDK's HarnessAgent, see [plans/harness-agent.md](plans/harness-agent.md).
