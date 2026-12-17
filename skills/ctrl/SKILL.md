---
name: ctrl
description: Know where you are and drive the ctrl app (the window running your opencode / fx sessions) with the `ctrl` CLI. Use when you run inside ctrl (CTRL_SOCKET is set) and need context about your surroundings - this session, the space it's in, the other sessions in that space, or the PRs, issues and links shared across it - or when the user mentions "this space", "my other sessions", "what I was working on" or work done in another session. Also use to create, find, file, rename, archive or open sessions or spaces, start parallel sessions and wait for them (or do something once a child session is done), reference or read another session (including when the prompt mentions one as `@session[Title](ses_…)` or `session[Title](fx:…)`, or asks to look at, use or continue a session by id), change ctrl settings, or switch what ctrl shows on screen. Also use to get a git worktree: when you need to change, build, test or review code in a repo and you're not already in a checkout meant for it, `ctrl worktree up <repo>` gives this session a ready one (latest base branch, dependencies installed), and you can hold several at once.
---

# ctrl CLI

`ctrl` controls the running ctrl app: spaces, sessions, references between sessions, settings and
what's on screen. It's built for agents: every reply is one JSON object on stdout.

## Run it

```bash
sh <skill base directory>/ctrl.sh <command> [args]
```

`ctrl.sh` runs the CLI that ships with the app, even if another `ctrl` comes first in PATH. Inside
terminals ctrl runs, plain `ctrl` works too.

## Where am I?

Inside a session ctrl runs, `self` is the session you're in. Start here:

```bash
ctrl session get self                                  # this session: title, folder, spaceID, parentID, children
ctrl space get self                                    # its space: name, folder, instructions
ctrl session list --space self --fields id,title,status  # the other sessions in the space
ctrl session list --parent self --fields id,title,status # sessions started from this one (child sessions)
ctrl resources list --space self                       # PRs, issues, links and referenced sessions in the space
ctrl session read <id>                                 # digest of another session
```

## Read a referenced session

When the user drags a session onto the terminal, ctrl puts `@session[Title](id)` in the prompt
(`session[Title](id)` in fx, which reads a leading `@` as a file). The id is `ses_…` (opencode) or `fx:…`
(fx), kept as is. Load its context before answering:

```bash
ctrl session read <id> | jq -r .data.digest            # title, folder, each turn (prompt + final reply), tools, files, last commands
ctrl session read <id> --turn 3 | jq -r .data.digest   # everything said in one turn
```

- Briefly say which session you read (its title) so the user knows the reference resolved. Don't paste the
  digest back unless asked.
- The session may live in another folder: its `directory` line says where its files are.
- Reading is read-only: never send prompts to, change or archive a session you were only asked to read.

## Work on a repo: worktrees

Sessions in ctrl aren't tied to a folder. To change, build, test or review code, take a git worktree
instead of working in the user's own checkout: ctrl keeps a pool of them warm, so it's usually instant.

```bash
ctrl worktree up ~/code/acme-app     # → data.path: this session's checkout (latest base branch, deps installed)
git -C <path> switch -c my-feature   # it's on a detached HEAD: create a branch before committing
ctrl worktree list                   # the worktrees this session holds (id, repo, path, branch)
ctrl worktree down <id|path>         # give one back early (refuses unsaved work; --force discards it)
```

- **Work in `data.path`:** pass it as the working directory of every command (or `cd` there). Your session
  doesn't move, and you can hold several worktrees, of one repo or of many: one per branch or PR you work on.
- **`<repo>`** is the path of a git checkout on this Mac (anywhere inside it), the name of a repo ctrl
  already manages (`ctrl worktree config` lists them), or a GitHub repo (`owner/repo` or its URL): ctrl uses
  the checkout it manages with that origin, or clones it once. Don't clone repos yourself into a temp folder.
  A new repo is set up on its own.
- **Every `up` takes another worktree.** To find the ones you already hold, use `ctrl worktree list` (or
  `worktrees` in `ctrl session get self`), not `up` again.
- **Read `data.hint` and `data.cold`,** not just `data.path` (`jq -r .data.path` hides them): the hint says
  how old the base commit is and how to get the very latest. `cold: true` means it had to be built (checkout
  + install), which can take minutes.
- **On `TIMEOUT` (after 90s) or a killed command, run the same `up` again**, and keep doing so: it waits for
  the same build instead of starting another. Don't work around it with a worktree you found elsewhere; one
  your session never asks for again goes back to the pool after 10 minutes.
- **Only reading, reviewing or editing?** `ctrl worktree up <repo> --skip-setup` gives a checkout in seconds
  when the pool is empty, without dependencies (`setupSkipped: true`; a warm one, already installed, still
  comes first). Before tests, typecheck or commits (commit hooks often need them), run
  `ctrl worktree setup <id>`: it installs them, and like `up` you run it again after a TIMEOUT.
- **Reviewing a PR:** `up`, then `gh pr checkout <n>` in the worktree. If git says the branch is already
  checked out elsewhere, `ctrl worktree list --all` shows which session holds it: use that worktree if it's
  yours or your parent's, else review detached (`git fetch origin pull/<n>/head && git checkout --detach FETCH_HEAD`).
- **Child sessions** (`ctrl session new`) can work in your worktree: give them its path. Or they take their own.
- **No cleanup needed:** archiving the session releases its worktrees (the folder goes away, uncommitted
  changes with it; branches and pushed work stay). So commit and push what matters before archiving, and
  don't use a worktree's path after releasing it.
- Don't run `git worktree add` yourself for this, and don't keep the path in a shell variable called `path`
  (zsh ties it to `PATH`).

## Hand work to a child session, act when it's done

Your session only runs while it has a turn. Once you end your turn, nothing wakes you when a child session
finishes: "I'll do X as soon as it's ready" with nothing waiting means the user has to come back and poke you.
So when you need to do something after a child is done (use its output, post a summary, start the next step):

1. Start the child: `ctrl session new --title … --prompt - < prompt.md` (it's in `data.id`).
2. Before ending your turn, wait for it **as a background command** that wakes you when it exits:

   ```bash
   ctrl session wait <id> --for done --timeout 3600000
   ```

   - opencode: the shell tool with `background: true` and a shell `timeout` longer than the wait's (e.g.
     `3700000`): the shell tool stops background commands at its own timeout, 2 minutes by default.
   - Other harnesses: their background command (Claude Code: `run_in_background`). With none, run it in the
     foreground and keep the turn going.
   - Several children: one background wait each, or one command that waits for all of them in a row.
3. When it wakes you, read the reply's `status`: `idle` / `unread` = done (`ctrl session read <id>` for what
   it did), `needs-input` = it asks something (answer with `ctrl session send <id> --text -`, or ask the
   user, then wait again), `failed` = look at it and tell the user. On `TIMEOUT` it's still running: start
   the same wait again.

Tell the user what you're waiting for in one line ("waiting for the image session, I'll post the draft
when it's done"), then end your turn.

## Learn the commands

```bash
sh <skill base directory>/ctrl.sh help --json     # every command, typed arguments, output shapes, errors
sh <skill base directory>/ctrl.sh help session new  # one command
```

Don't guess flags: read `help` first. The most used ones:

| Command | Does |
|---|---|
| `session list [--space <s>] [--status needs-input]` | find sessions |
| `session new [--space <s>] [--parent <s>\|none] [--title t] [--prompt p\|-] [--mute] [--focus]` | start one (background unless `--focus`; `--prompt -` reads stdin; `--mute`: it plays no sounds) |
| `session mute <s>...` · `session unmute <s>...` | turn a session's sounds off / back on |
| `session wait <s> --for done [--timeout ms]` | block until its turn is over (in the background to be woken, see above) |
| `session read <s>` | digest of another session's context |
| `session reference <src> --into <dst> [--text t] [--submit]` | reference one session in another |
| `session move <s> [--space <space\|none>] [--parent <s>\|none]` · `session archive <s>` | file / nest / archive |
| `space create <name> [--directory d]` · `space list` | spaces |
| `worktree up <repo>` · `worktree list` · `worktree setup [<id\|path>]` · `worktree down [<id\|path>]` | take / list / install deps in / give back a git worktree (see above) |
| `settings list` · `settings set <key> <value>` | settings |
| `focus <s> [--raise]` | put a session on screen |

## Rules

- Sessions: an id (`ses_…`, `fx:…`), `self` (the session you're in), `current` (on screen) or
  `name:<title>`. Spaces: an id, `name:<name>`, `self` (your session's space) or `current`.
- Sessions form a tree: a session can have child sessions (`parentID`, `children`). `session new` run from
  a session makes a child of it by default, in the same space and folder, so the user sees where it came
  from. Pass `--parent none` only when the new session is unrelated to yours.
- Check `ok`. On errors, read `error.code` and follow `error.hint`; `AMBIGUOUS` lists `candidates`
  (retry with an id).
- Don't change what's on screen (`focus`, `--focus`, `ui …`) unless the user asked for it.
- You can't delete sessions, only archive them (`session archive`, reversible). If the user wants a
  session deleted, tell them to do it from ctrl's sidebar.
- The CLI shows the user no toasts. Replies to archive, archive-all and space delete carry an `undo`
  command: mention it to the user ("you can undo this with …") or run it if they ask.
- Run it through `ctrl.sh`, or with `AI_AGENT=<your name>` set, so sessions you create are marked as made
  by an agent (opencode sets `AI_AGENT` for you).
- Pass long or multi-line text on stdin, not inline: `--prompt - < prompt.md`, `--text - <<'EOF'`.
- Use `--fields id,title` on lists to keep output small.
- To check a prompt was taken (`session new --prompt`, `session send`), look for status `running`, then
  `session wait <s> --for done`. `session read` shows an fx turn in progress with what it did so far. fx
  only reports `needs-input` for sessions open in ctrl, so give waits on fx a `--timeout`.
- This skill comes with the ctrl app: ctrl installs its copy (the folder with a `.ctrl-skill` file) and
  refreshes it at launch, so every ctrl update brings the matching skill. Don't edit that copy, it gets
  replaced: change `skills/ctrl` in the ctrl repo. `ctrl skill status` shows whether it's current.
