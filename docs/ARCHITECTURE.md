# Architecture

How ctrl works inside. For what it does, see [FEATURES.md](FEATURES.md); for running and releasing it,
[DEVELOPMENT.md](DEVELOPMENT.md).

## Principles

- **Fast.** Everything you touch responds instantly. Heavy work (fetching, parsing, indexing) stays off the main
  process, which relays every keystroke and every chat update. Trade completeness for speed when needed, and
  write the compromise down next to the code.
- **Scalable.** ctrl must not get slower as sessions pile up. Work is proportional to what changed, not to how
  much history exists, and queries touch a bounded number of rows. When adding a feature, ask how it behaves with
  10× the sessions.
- **Configure once, every harness follows.** ctrl is one app for any harness (opencode, fx, ...). Settings are
  high level and harness-neutral, and ctrl applies each one to every harness for the user, who never configures
  a harness by hand. See [HARNESSES.md → Principle](HARNESSES.md#principle-configure-once-every-harness-follows).

## Overview

```text
┌─ Electron main ─────────────────────────────────────────┐
│ @opencode/client ──► background service (sessions, SSE) │
│ state.json       ──► spaces + session→space assignments │
│ ~/.fx/sessions   ──► fx sessions (scan + fs watcher)    │
│ child processes  ──► `fx acp` (one per open fx session) │
└─────────────────────────────────────────────────────────┘
        ▲ IPC
┌─ renderer ──────────────────────────┐
│ React sidebar + chat view           │
└─────────────────────────────────────┘
```

Two harnesses, opencode and fx, share everything ctrl owns (spaces, archive, search, resources,
notifications) and differ only in where sessions come from and how they run. What each
supports: [HARNESSES.md](HARNESSES.md).

- **Session ids:** opencode's as they are (`ses_…`), fx's prefixed (`fx:<id>`, `harnessOf()` in
  `src/shared/types.ts`). Older `state.json` files keep working unchanged.
- **One session list:** `src/main/opencode.ts` and `src/main/fx.ts` each keep theirs; main merges them by
  update time, and attention and the renderer only see the merged list.
- **Chat only:** the right side is one chat view (`src/renderer/ChatView.tsx`) of `AppState.currentSessionID`,
  whatever its harness, or the new-session screen (`AppState.home`), or the empty state. There are no
  terminals: switching sessions only changes the id the chat view reads, through `src/main/chat.ts`.
- The sidebar's session list (`src/main/opencode.ts`) does one full sync on launch and whenever the event stream
  reconnects, of the sessions updated in the last 30 days (300 per page). Older ones load once something can show
  or name them: the Archived section opening, a palette search, any CLI command. Pending permissions and questions
  are only asked for in the folders of running sessions: asking a folder makes opencode load it (config, plugins,
  MCP connections), and every worktree that ever had a session would add one. After that, events patch it in memory (renames, moves, deletes, views, permissions, questions), or
  re-read only the session they're about (created, run started/ended), so an update costs the same with 50 or
  5,000 sessions.
- Child sessions are ctrl's own too (`parents` in `state.json`, child → parent), not opencode's `parentID`,
  which opencode uses for subagents and hides from session lists. The sidebar builds each space's tree from it
  when the list changes, proportional to that space's sessions.
- Spaces live in `~/Library/Application Support/ctrl/state.json`. Sessions without a space still show under **Recents**, which lists every non-archived session (foldable, 10 at a time).

## fx

fx has no server and no plugin API, so ctrl works from its files, its CLI and one `fx acp` process per open
session.

```text
~/.fx/sessions/v2/index.jsonl ── session list (title, folder) ┐
~/.fx/sessions/v2/<id>/log.jsonl ── turn lines at its end     ├─► src/main/fx.ts ─► sidebar
`fx sessions --live --json` + lsof on <id>/lock ── who has it ┘
`fx acp` process ── turns, permissions ───────────────────────────► running / needs you / failed
```

- **Two layouts** (`src/main/fx-store.ts`): fx 0.0.17 keeps sessions in `v2/` (an index with one line per
  change, and one append-only log per session, written step by step). Older sessions sit in per-session
  folders (`session.json`, `events.jsonl`, `recovery.json`, `owner.live`) until fx opens them once and
  converts them to `v2/` under the same id. ctrl reads both; the v2 copy wins.
- **List:** one scan on launch, then a recursive fs watcher re-reads just the session that changed. Subagent
  sessions (`role: child`) are skipped.
- **Polling:** fx keeps its logs and v2's index open and appends to them, and macOS only reports those writes
  once the file is closed. So a 2s timer stats the index and the logs of sessions an fx process has open, and
  re-reads what grew (the indexer does the same every 5s).
- **Who has a session open:** v2 has no pid file, only a flock on `<id>/lock`. `fx sessions --live --json`
  lists the open sessions and their subagents, and one `lsof` on those lock files says which process holds
  each. Both run off the main thread, only while something may be live (an fx ctrl runs, a session that was
  open, or the index changed). That's how sessions open in another terminal are marked.
- **Status:** the `fx acp` processes ctrl runs give running, needs you (a permission waiting) and failed
  (`FxChat`). Otherwise a turn line with no end (`turn_started`, `item`) in a session some process has open is
  running. Read state is ctrl's own (`viewed` in `state.json`); turns that ended before ctrl first saw fx count
  as read.
- **Processes:** `src/main/fx-chat.ts` runs one `fx acp` per open session, up to 12, and closes the least
  recently used idle ones past that (never the one on screen, nor one in a turn or waiting on you). fx 0.0.17
  or newer.
- **Read-only sessions:** fx sessions ctrl didn't create as a chat (`store.fxChat`) were made in a terminal,
  before ctrl ran every fx session over `fx acp`, or in fx itself. They open read-only: their prompts and
  replies come from the end of their log (`parseLogLines`), with no process and no composer.
- **Instructions:** `fx acp` takes the space's instructions and the ctrl instruction as a new session's system
  prompt (`src/main/fx-instructions.ts`), kept with the session.
- **Quit and relaunch:** fx processes die with ctrl. The open ones are saved (`open` in `state.json`) and
  reloaded at launch, one at a time in the background.
- **Writes:** v1 renames go into `session.json` (kept `0600`, fx refuses files others can read) only once no
  fx process has the session. v2 keeps titles in its checksummed log, which only fx writes, so ctrl keeps the
  rename in `state.json`. Deletes move the session folder (and a v2 session's subagent folders) to the Trash;
  fx drops a v2 session whose folder is gone from its list on its own.

## Search

⌘P matches session titles instantly (in memory) and message text through a local full-text index.

```text
opencode ──events──► indexer (utility process) ──writes──► search.db (SQLite FTS5, WAL)
   ▲   └─ messages newer than each session's watermark            │
   └────────────── session.list on launch (catch-up)              ▼
fx ──fs watcher──► (same indexer)   main: read-only connection ◄── ⌘P query (~1ms)
   └─ each session's log from its byte offset
```

- **fx:** fx only appends to a session's log, so each session keeps a byte offset (`sessions.offset`, and
  which layout it counts in `sessions.watermark`) and a pass reads only the new lines. A log that shrank, or a
  session fx converted to v2, is reindexed from scratch.

- **Indexer** (`src/indexer/indexer.ts`) runs in an Electron utility process with its own opencode client and event
  stream. On launch it lists root sessions and indexes the ones whose `updated` moved since their last pass. Live,
  a delivered prompt or a finished turn re-indexes just that session.
- **Incremental:** each session keeps a time watermark. A pass reads messages newest first and stops at the
  watermark, so an up-to-date session costs one small request. Replies still streaming hold the watermark back and
  get picked up on the next pass. Reverts and edited content rebuild that session.
- **Bounded queries** (`src/main/search-db.ts`): rowids follow message time, and a query ranks only the newest 2000
  matching messages (FTS5 stops early in rowid order). On 300k synthetic messages that's ~5ms for a word in every
  message, versus ~200ms when ranking all matches.
- **Compromises:** indexes your prompts and the assistant's text only (no tool calls, reasoning, or subagent
  sessions). Messages are cut at 16 KB. A word matching more than 2000 messages only reaches the newest ones.
  Words match as prefixes (`xter` finds `xterm`), not in the middle of words.
- The index lives in `search.db` next to `state.json`. Delete it (or bump `INDEX_VERSION`) to rebuild from scratch.

## Resources

The right panel (⇧⌘R, or the panel button next to search) lists the links shared in the current session, or in
every session of its space: PRs, issues, commits, repos, Linear issues, Notion pages, Slack threads and channels,
Vercel deployments and projects.

```text
indexed message text ──extractResources()──► resources          (one row per canonical resource)
                                             resource_mentions  (resource × message, with session + time)
panel ◄── main: GROUP BY resource over the scope's mentions (~3ms)
```

- **Adapters** live in `src/shared/adapters/`, one file per service, listed in `adapters/index.ts`. Each declares
  its link types: parse a URL into a canonical identity, a canonical URL and a few fields (`/pull/1/changes`,
  `/pull/1` and `/pull/1#x` are one PR), plus an icon and an offline title. Order matters: the first type that
  matches wins (PR before repo). URLs no type recognizes are ignored.
- **Live details are optional:** an adapter with a `live` part fetches them through its service's CLI (`gh`,
  `vercel`), so ctrl never handles tokens. It returns display-ready details (title, tone, chips)
  plus the same details as plain `fields` for agents, and a cache policy; `src/main/adapters/service.ts` does
  the scheduling and caching for all of them. Linear, Notion and Slack have no `live` part, so their links are shown
  as parsed.
- **Two ways in, one cache:** the panel watches the sessions it shows and fetches what's due while the window
  is focused. `ctrl resources list` asks the service directly (`request()`), for the returned items only, with
  the same cache policy and regardless of focus; `resources refresh` does the same with `force`. Both share
  the cache, the pauses (rate limits, backoff, CLI not set up) and in-flight fetches, so nothing is fetched
  twice and whatever one fetches, the other shows.

```text
panel (watch, focused) ─┐                      ┌─► due? → adapter.fetch (batched) ─► resource-meta.db
ctrl resources list ────┼─► AdapterService ────┤
ctrl resources refresh ─┘   (force)            └─► in flight? → wait on that fetch
```
- **Modes and status:** each adapter is Off (links hidden), Links only or Live details in Settings. A live
  adapter's `check()` verifies its CLI is installed and logged in without fetching, so Settings can show
  whether it works and offer a setup prompt built from `live.cli` (install, login, verify commands).

```text
adapter = { id, name, types[], live? }
              │         │
              │         ├─ live.check({ run }) → { account }   ← Settings status
              │         └─ live.fetch(batch, { run }) → { meta, cache: { maxAge, refreshOnMention } }
              └─ parse(url) / describe(data)   ← indexer + renderer, no requests
```

- **Add an adapter:** a new file implementing `ResourceAdapter`, listed in `ADAPTERS`, and bump
  `RESOURCES_VERSION`. The indexer then re-extracts from the stored message text, locally and without
  refetching (~10ms for 1k messages).
- **Session references** aren't links: `extractResources()` also matches `@session[Title](id)` and files it
  under the `sessions` adapter as `ctrl://session/<id>`. The panel fills in title and state (archived,
  running, deleted…) from the sidebar's session list instead of a live fetch, so renames and archiving show
  up without reindexing, and a mention lives as long as the message that holds it.
- **Same pipeline as search:** mentions are written in the same transaction as their message and deleted with it.
  Like search, only your prompts and the assistant's text are read, not tool output.

## ctrl Companion

Settings → ctrl Companion opens a small always-on-top window listing the sessions that mentioned what's on screen.
It's a module of its own: `src/companion/` (main side, helper, preload) and `src/renderer/companion/` (its page).
Main only creates it, turns it on and off, and calls `changed()` when sessions or resources change.

```text
ctrl-context (Swift) ──JSON line on change──► Companion (main) ──view──► companion window
 ├ browser: AppleScript, active tab URL         │ URLs → keys (shared adapters)
 ├ Slack: AX tree + hover (ported from Orchid)  │ mentions_resource lookup (exact + prefix)
 └ Notion, Linear: AX web area URL              └ sessions list → rows
```

- **Off costs nothing:** no helper process, no window. On, the helper scans the frontmost app on activation
  and every second, on its own main thread, and prints only when what it sees changed. Main parses a short
  JSON line and runs two indexed queries (bounded to 200 mentions); refreshes from session/resource changes
  are coalesced to one per 300ms, and the view is sent only when it changed.
- **Slack** (the tricky one): the channel id comes from Slack's own client URL in the AX tree
  (`app.slack.com/client/<team>/<channel>`); an open thread panel is the first permalink after
  `Thread in channel …`; on the Threads page, the card under the pointer gives `threads_view_<channel>-<ts>`.
  A channel also matches the threads in it (`slack-thread:<channel>/` prefix). Switching channels, Slack
  updates the content before the window title, so a scan where the header (`Channel details for #…`) and the
  title disagree is dropped. A DM opened from Activity keeps Activity's client URL, so its channel comes from
  the message links on screen. Keys don't depend on the
  workspace, so a guessed workspace in a rebuilt permalink doesn't matter.
- **Permissions:** the helper inherits ctrl's (TCC follows the responsible app): Accessibility for Slack,
  Notion and Linear, Automation per browser (`NSAppleEventsUsageDescription`). Electron apps only expose
  their tree after `AXManualAccessibility`, which the helper sets on them, never on ctrl.
- **Own window:** an `NSPanel` (`type: "panel"`) at floating level on every Space. Clicking it doesn't
  activate ctrl, so the app you were in stays frontmost and its context stays on screen. When ctrl itself is
  frontmost, the helper keeps the last context.
- **New session from screen:** the New button and the global shortcut (`globalShortcut`, registered only while
  on, and paused while Settings records a shortcut) both call `host.newSession(url)`; main types the URL into
  a new chat without sending it.
- **⌃1–9:** main numbers the rows it sends and keeps exactly `Ctrl+1…Ctrl+n` registered (`globalShortcut`), so
  rows coming and going register or free keys. The ⌃ hold comes from the helper: a global `flagsChanged`
  monitor (needs Accessibility, and `NSApp.run()` rather than a bare run loop) prints `{"type":"hold"}` when
  ⌃ alone goes down or up; the page shows the hints after 300ms, like the main window's ⌘.
- The helper is built by `scripts/build.mjs` (universal, `swiftc`, only when its source changed) into
  `dist/companion/` and shipped in `Contents/Resources/companion`. `ctrl-context --once --debug` prints what
  it sees in the frontmost app after 3s (`--app <bundle id>` reads a background app, without hover).

## Remote control

Settings → Remote control serves `dist/remote` (built from `src/remote/`) to your phone over Tailscale.

```text
phone ──http──► 100.x.y.z:7337 (src/main/remote.ts) ──► list: snapshot of spaces + sessions
      ◄──ws /ws─┤                                     └─► chat: chat.ts → the harness's chat
                └ token → HttpOnly cookie, Origin check
```

- **Listens only on the Tailscale interface** (100.64.0.0/10), or localhost without one, rechecked every 15s.
  The MagicDNS name comes from `tailscale status --json` when the CLI is around.
- **Chat only:** every session opens as a chat, like on the desktop; fx sessions made in a terminal read-only.
- **Chat, per harness:** the phone and the desktop's chat view both call `src/main/chat.ts`, which sends each
  call to the session's harness (`HarnessSource.chat`, `src/main/harness.ts`) and keeps what's common: a
  message sent mid-turn that still waits after 3s moves what holds the turn to the background. Each harness
  translates its own messages into ctrl's chat items (`ChatItem`): opencode from its client
  (`src/main/opencode-chat.ts`), fx from `fx acp` (`src/main/fx-chat.ts`).
- **fx over ACP:** a chat fx session runs in its own `fx acp` process, the Agent Client Protocol
  (newline-delimited JSON-RPC) on its stdio: `src/main/acp/client.ts` is the generic client, and
  `src/main/acp/transcript.ts` turns the session's updates (message chunks, thoughts, tool calls) into chat
  items, both free of anything fx-specific. `FxChat` loads the session (`session/load` replays it), runs
  turns (`session/prompt`; a steer mid-turn with `_meta.fx.steer`), answers `session/request_permission`
  from the chat, and reports status to `FxSessions` (the sidebar). fx holds the session's lock while the
  process runs.
- **Chat view (opencode):** `src/main/remote-chat.ts` reads one page of `message.list` (newest 40, older ones
  by cursor) and flattens it (text, thinking markers, tool one-liners). Any event about a session someone is
  chatting in re-reads the newest page, at most every 300ms, and the phone patches messages by id. Sending is
  `session.prompt`, stop is `session.interrupt`, permissions go through `permission.reply`. Questions come
  from ctrl's `ask_user` tool, for every harness (below); forms posted to opencode on their own (`orch ask`) are
  opencode forms: `opencode.ts` keeps each pending form's fields, the phone draws them and answers with
  `session.form.reply` (Dismiss: `session.form.cancel`).
- **Questions** (`src/main/questions.ts`, `src/main/ask.ts`): ctrl serves one MCP tool, `ask_user`, on
  127.0.0.1 under a secret path. opencode reaches it through its global config (`mcp.servers.ctrl`, native tool
  list, opencode's `question` tool denied), and names the calling session in `_meta["ai.opencode/sessionID"]`
  (a subagent's goes to its root); fx gets it in `session/new` / `session/load`'s `mcpServers`, at a URL with a
  token per `fx acp` process. A call holds its HTTP request open until the form is answered or dismissed
  (`Questions`), as a server-sent stream with progress every 30s (fx gives up on a silent server after 5 minutes), so a chat closing changes nothing; ctrl quitting fails the call. `chat.ts` adds the waiting
  questions to the harness's pending list, routes their answers, and replaces each tool call with its card
  (`Questions.place`). Markdown renders
  on the phone with markdown-it, raw HTML off and unsafe link schemes refused.
- **Images and videos in replies** (`src/shared/media.ts`, `src/main/media.ts`): `![alt](path)` renders as a
  placeholder span, which both clients turn into `<img>` / `<video>` after drawing. Local files go through ctrl:
  `ctrl-media://file/?s=<session>&p=<path>` on the desktop (a privileged, streaming protocol), `/media?s=&p=`
  on the phone (behind the same cookie), both with Range for video seeking. Before a chat page goes out,
  `chat.ts` has `MediaFiles.annotate` resolve its replies' paths (absolute, `~`, the session's folder), read
  each image's size from its header (cached by mtime) and say which are gone: the client sizes the box before
  loading and shows "no longer exists" without a request. Only files a reply in that session showed, with an
  image or video extension, are served: not an arbitrary file read. Media responses carry a sandbox CSP, so an
  SVG opened in a phone tab runs nothing on ctrl's origin.
- **Cheap for main:** the list is sent only when it changed, and bounded (sessions in spaces + the newest 30
  others). Viewers that fall 8 MB behind are dropped and reconnect.

## CLI

`ctrl` drives the app from agents' shells over a unix socket in the state folder. Details, principles and how
to add a command: [CLI.md](CLI.md).

```text
ctrl (dist/cli/cli.cjs) ──JSON──► ctrl.sock ──► cli-server.ts ──► cli-handlers.ts ──► CliHost (main.ts)
```

- **Same code paths as the UI:** handlers go through `CliHost`, which main implements with the functions IPC
  uses (`newSession`, `archive`, `openSession`, `applySettings`, …).
- **One registry** (`src/shared/cli/commands.ts`) drives argv parsing, `ctrl help`, the generated
  [CLI-REFERENCE.md](CLI-REFERENCE.md), and handler lookup.
- **Cheap for main:** reads come from memory; waits subscribe to state pushes; `session read` runs
  `digest/digest.mjs` in a child process, with ctrl's own runtime (no node needed).

## Worktrees

A warm pool of git worktrees per repo, so `ctrl worktree up <repo>` hands an agent a ready checkout without
waiting for a checkout and an install. One module, `src/main/worktrees/` (`service.ts`, `git.ts`), plus the
pool sizing in `src/shared/worktrees.ts`.

```text
ctrl worktree up ──► WorktreeService.up(repo, session)
                       ├─ ready one in the pool ─────────► attached (instant)
                       ├─ a warm build under way ─► reserved for the session, waits on it ─► attached (cold)
                       └─ none ─► build: git worktree add --detach origin/<base> + setup ─► attached (cold)
down / session archived ─► released ─► room in the pool? ─► reset: reset --hard, clean, move, setup ─► ready
                                                       └─ no ─► removed (rename into .trash, one rm at a time)
every 10 min + after up/down ─► rebalance(repo): build / recycle toward target, drop day-old surplus
```

- **State** is `worktrees.json` in the state folder: repos (source path, base branch, setup command, pinned pool
  size, cap), worktrees (status, path, session), 30 days of usage events (taken warm or cold, build times) and
  what each job last did. Written atomically, debounced.
- **A worktree's life:** `building → ready → attached → released → resetting → ready`, or `removing`. Work in
  progress is never resumed: everything runs in this process, so at launch a `building` entry is cleared away
  and a `resetting` one goes back to `released`.
- **Main never blocks:** git, setup commands and deletes are child processes. Git commands that touch a repo's
  refs or worktree registry (`fetch`, `worktree add / move / prune`) run one at a time per repo, which is what
  avoids `cannot lock ref` between parallel builds. Fetches are per base branch and at most one a minute per repo.
- **Builds belong to the app.** `up` on an empty pool reserves the oldest warm build under way for the session
  (unless `--skip-setup`), else starts one, and waits on it. If the caller goes away (the CLI's socket closes,
  or its `--timeout`, 90s, passes), the build goes on and the worktree stays marked `undelivered`: the
  session's next `up` for that repo waits on it or returns it. Each `up` holds a claim on the worktree it waits
  for, and a later `up` from the same session takes the claim over (agents retry while the killed call still
  waits); the call that lost it picks again. The minute tick (`reclaim`) puts an undelivered worktree back in
  the pool once it's been ready 10 minutes with nothing changed in it; `worktree list` from the session
  delivers it instead, since the agent now knows its path.
- **Installs don't pile up.** `MAX_TASKS` (3) counts every build and recycle, a session's included, though a
  session's never waits for a slot. While a session waits on a build of a repo, rebalance starts no warm build
  of it (`waiting` says so).
- **Skipping setup.** `up --skip-setup` builds without the setup command and marks the worktree `setupSkipped`
  (its `build` event is `skipped`, left out of the build time that sizes the pool). `pick` only hands a running
  build to a call asking for the same kind. `setup()` runs the command later in a held worktree, one run per
  worktree (`setups`, counted in `MAX_TASKS` and pausing warm builds like a session's build). Reclaiming or
  releasing one recycles it, which runs setup, so the pool never holds a worktree without dependencies.
- **Repos by GitHub name.** `owner/repo` (when no such folder exists) or a GitHub URL resolves to the managed
  repo whose `origin` matches, else to ctrl's clone in `<worktree folder>/.repos/<owner>/<repo>`, cloned on
  the first `up` (`gh repo clone`, else `git clone`) into a temporary folder renamed when done.
- **Pool size** (`poolTarget()`): the repo's `up` timestamps of the last 7 days are replayed against a pool of
  1, 2, 3… worktrees refilled two at a time (one when builds take over `POOL.heavyMs`) in the repo's median build
  time, and the smallest one with at most 2% misses wins, capped at `POOL.autoMax` and the repo's cap on worktrees
  (`maxTotal`). No use in 7 days: 1. None in 30: 0. A pinned size
  (`warm`) skips all that.
- **Setups never outlive ctrl.** A setup runs in its own process group (so a timeout kills pnpm's workers too),
  which also means it would survive ctrl quitting and keep writing into a folder the next launch trashes.
  `stop()` kills every group (`killSetups()`), and the group id is saved on the worktree (`setupPid`) so
  `recover()` kills one a crash left running, once `ps` shows that group still runs the repo's setup command.
  The timeout is three times the repo's median build, between 30 and 90 minutes.
- **Releasing never reuses a path.** A recycled worktree is `git worktree move`d to a new id and folder before
  it's warm again, so a session that still remembers the old path (an unarchived one) hits a missing folder
  instead of another session's checkout.
- **Sessions:** main tells the service when sessions are archived (cleanup runs 30s later, after the undo toast)
  and deleted (released right away). The hourly cleanup asks main for each holder's state: `archived` and `gone`
  release, `unknown` (opencode not connected, an fx scan not done) keeps the worktree.
- **One owner per folder:** the worktree folder holds a marker naming the `worktrees.json` that manages it. A
  ctrl that finds someone else's marker (a preview started from a copy of your settings) falls back to its own
  default folder, so the "folders nothing tracks" cleanup can never reach another ctrl's worktrees.
- **Resources:** worktrees aren't mentioned in messages, so they don't come from the index. Main adds the ones
  the listed sessions hold to `resources:list` and `ctrl resources list` (type `worktree`, adapter
  `src/shared/adapters/worktrees.ts`), with the branch last read from git; a branch that changed since makes the
  panel ask again.
- **Bounded:** work is proportional to the repos and worktrees that exist (dozens), never to sessions. The view
  in `AppState.worktrees` is cached until something changes.

## Notifications

ctrl has **one** in-app notification: the toast (`src/renderer/Toast.tsx`). Don't add new banners,
popups or notification types. Raise a toast from main with `toast()` in `src/main/main.ts`:

```ts
toast({ icon: "archive", message: "Archived “x”", viewSessionID }, { undo })      // 8s, ⌘Z undoes
toast({ icon: "alert", message }, { sticky: true, action: { label: "Fix", run } }) // until dismissed
```

- **One at a time.** A newer toast replaces the one showing. The countdown pauses on hover.
- **Buttons:** View (`viewSessionID`), Undo (`undo`, also ⌘Z), and one primary `action` with any label.
  The callbacks stay in main; the renderer only sends back the toast id.
- **Sticky** (`duration: null`) is for problems that last, like a failing MCP server. Whoever raised
  it dismisses it with `dismissToast(id)` once the problem goes away.
- Add an icon to the `Toast["icon"]` union and `icons.tsx` if you need a new one.

The other channels each have a single purpose, so don't use them for anything else:

| Channel | Where | Only for |
|---|---|---|
| Sidebar banner (`problem` / `error` in `AppState`) | bottom of the sidebar | ctrl can't reach the opencode service, or a ctrl action failed |
| Sound (`src/main/sound.ts`, via `attention.ts`) | speakers | a session needs you, finished or failed; in the background only unless **Also when ctrl is focused** is on; never for a muted session (`ctrl session mute`) |
| Archived bar (`src/renderer/ArchivedBanner.tsx`) | over the session's prompt | the session on screen is archived, so it's read-only. A state of that session, not a notification: it leaves with it |

**Tools** (Settings → Tools) raise the sticky toasts for things that break outside ctrl: MCP servers and
CLIs whose login expires. Details in [Tools](#tools).

## Tools

One list of what you watch, `~/.config/ctrl/tools.json` (dev runs: `tools.dev.json`), owned by
`ToolsService` (`src/main/tools/service.ts`). ctrl checks each harness you use against it.

```text
scan (detect.ts, stateless) ─► opencode config · ~/.fx/mcp.json · ~/.aws/config · PATH
        │ apply (checked keys)
        ▼
tools.json { mcp: [...], cli: [...] } ◄── hand edits (watched)
        │
        ├─ MCP × harness you use ─► opencode: mcp.list + events (push)
        │                          └ fx: fx mcp list / show (poll, only with an fx session open)
        ├─ CLI checks (cli.ts) ───► sh -c <check>, launch · every N min · focus · Settings
        ▼
items() ─► AppState.tools, `ctrl tools list`, events
alerts ─► ToolAlerts (alerts.ts) ─► one sticky toast per problem + fix button
```

- **The list is the only state.** Detection reads files (opencode's `config.get`, `~/.fx/mcp.json`,
  `~/.aws/config`, PATH) and runs no CLI, and doesn't know what you watched before: the same Mac gives the
  same answer. Applying a scan only adds: it watches its checked keys that aren't in the list yet, and leaves
  everything already there (with your edits) as it is. Stopping watching one is Remove. MCP servers are keyed by
  name, so one in both opencode and fx is one entry.
- **Before tools.json exists** (no scan yet), opencode's MCP servers are watched as they are, like before.
- **Lazy per harness:** opencode counts once it's installed; fx once an fx session is open (`harnessesChanged()`
  from its processes, plus a 30s tick), then every 10 minutes and on focus after 2. A harness you don't use
  shows `unused` and costs nothing. `fx mcp show` connects to the server, so at most 3 run at a time.
- **Alerts** are computed from the items: a broken CLI; an MCP server failing or needing sign-in in one harness
  (`mcp:x@fx`); a harness missing servers from your list (`setup@fx`, one toast for all of them). Checking and
  reconnecting hold an open toast without raising one.
- **Fixes:** `setup@h` and a `not-set-up` server write into the harness (opencode `mcp.add`, `fx mcp add` with
  headers / env copied as they are); fx sign-in runs `fx mcp login` (browser); opencode sign-in and failures
  type a fix-it prompt in a new opencode session (sign-in: it tells you to run `opencode mcp auth <name>`); CLI fixes run their command (5 min, then check again), open their
  page (check again on focus) or type their prompt. A fix that didn't work toasts the problem again.
- **CLI checks** run in `/bin/sh` with stdin closed (a CLI asking a question fails instead of hanging), 20s
  timeout. Exit 127 means not installed; any other failure keeps the output's last line as the reason.
- **tools.json** is written atomically, `0600` (commands and env can hold secrets), and re-read when it changes
  on disk; entries it can't read are skipped, not fatal.
