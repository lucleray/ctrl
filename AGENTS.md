# ctrl

Read `docs/ARCHITECTURE.md` first, especially **Principles** and **Notifications**.

Two workflows, picked by what the user says:

| The user says | Workflow |
| --- | --- |
| "develop this", "build this", "let's start building", "new feature", "try this" | [Working on a change](#working-on-a-change) |
| "publish", "ship it", "release", "deploy", "roll out", "looks good, publish" | [Publishing](#publishing) |

## Working on a change

When asked to build something in ctrl, unless told otherwise:

1. **One branch, one worktree.** Branch off the latest `origin/main` in a git worktree of its own, so changes
   running in parallel don't mix. Never work in a checkout that someone else's preview is running from.
2. **Run it as a preview.** `npm install` if needed, then `npm run preview` in the background (one per
   worktree). It's a separate ctrl labelled with the branch, in a sandbox of seeded spaces and sessions with
   its own opencode, next to the installed app: never replace or restart the installed `/Applications/ctrl.app`
   (agents usually run inside it). `--reset` reseeds it. When a change needs data the seed lacks, add it to
   `PREVIEW_SESSIONS` in `scripts/demo/seed.mjs`. See `docs/DEVELOPMENT.md` → Previews.
3. **Hand it over.** Tell the user the branch, that the preview is up, and the phone link it printed when the
   change touches the phone view (`src/remote`). Leave the preview showing the change, so the user can review
   it without hunting for it: drive it with its CLI line (`session focus` on the session that shows it,
   `ui settings`, `ui resources`, `ui palette`, ...) and seed a session for it if none fits. When a screen
   can't be reached from the CLI yet, add the command (`src/shared/cli/commands.ts`). Several things to see:
   show the main one, and list the CLI lines (or clicks) for the others.
4. **Iterate.** Live reload picks up edits: say whether the user needs to do anything (refresh the phone, wait
   for the app to restart). Keep the preview running between turns.
5. **Check before saying it's done.** `npm run typecheck`, and `npm test` when CLI code changed. Drive the
   preview with the CLI line it printed, or take a screenshot with the debug hooks. Don't interrupt the user:
   never bring the preview's window to the front or focus it (it opens in a corner, unfocused, on purpose).
6. **Commit and push** the branch as you go. Open a pull request only when asked.
7. **Clean up** when the work is dropped: stop the preview (that stops its opencode service too), remove the
   worktree, and delete its `ctrl-preview/<label>` folder. If the preview handed out git worktrees
   (`ctrl worktree up`, kept in its sandbox), run `git worktree prune` in the repos they came from.
   Publishing cleans up too.

## Publishing

When asked to publish, all the way to the user's installed app:

1. **Merge to `main`.** In the branch's worktree: `git fetch origin`, `git merge origin/main` if `main` moved
   (merge, never rebase), check again (`npm run typecheck`, `npm test`), then `git push origin HEAD:main` and
   delete the remote branch. If the branch has a pull request, merge that instead (`gh pr merge`). Skip this
   step when the work is already on `main`.
2. **Bump the version** on `main`: `npm version minor --no-git-tag-version`, commit as just the version
   (`0.30.0`), push to `main`.
3. **Release** from that clean commit: `npm run release` (a few minutes: builds and signs arm64 + x64, then
   creates the GitHub release; `docs/DEVELOPMENT.md` → Releasing).
4. **Clean up:** stop the preview, remove the worktree, delete its `ctrl-preview/<label>` folder (as in
   step 7 above).
5. **Update the installed app last:** `ctrl app update check`, then `ctrl app update install`. ctrl quits,
   swaps itself and relaunches, and the agent doing it may be running inside it: make it the very last
   command. This is the only time an agent restarts the installed app.

## Public repo

This repo is public: anyone can read the code, docs, tests, demo data, screenshots and git history.

- No secrets, ever: tokens, keys, certificates, passwords, not even in tests or examples.
- Nothing specific to one person's or one company's setup: home paths, usernames, machine names, cloud
  profiles, internal hostnames, private repos, chat channels, doc or ticket links, colleagues' handles.
- Examples and fixtures use made-up or public data: `acme`, `example.com`, `/Users/me`, public open source
  repos. Screenshots come from the demo seed (`scripts/demo/seed.mjs`).
- Something copied from a real session, log or config: swap its ids, URLs and names before committing.
- Not sure whether something is fine to publish? Leave it out and ask.

## Rules

- Catalog every feature you add, change or remove in `docs/FEATURES.md`, in the same commit.
- Notifying the user inside the app always goes through the toast (`toast()` in `src/main/main.ts`).
  Don't add new banners, popups or notification types.
- `README.md` is for people deciding to install ctrl: keep it short. Technical details go in `docs/`
  (`ARCHITECTURE.md`, `DEVELOPMENT.md`, `USAGE.md`).
- README screenshots come from demo data: `node scripts/demo/capture.mjs` (`docs/DEVELOPMENT.md` → Screenshots).
- ctrl is harness-agnostic: settings are configured once, in ctrl's words, and ctrl applies them to every
  harness. Follow the principle in [docs/HARNESSES.md](docs/HARNESSES.md#principle-configure-once-every-harness-follows)
  for every setting or feature you add.
- ctrl runs two harnesses, opencode and fx: keep [docs/HARNESSES.md](docs/HARNESSES.md)'s support table current
  when a feature works differently (or not at all) for one of them.
- The `ctrl` CLI is for agents: follow the principles in [docs/CLI.md](docs/CLI.md) for every command you add.
- fx refuses session files others can read: anything written under `~/.fx/sessions` or `~/.fx/agents` must
  stay `0600`.
- Test runs must not leave fx sessions behind in `~/.fx/sessions`: run them with `CTRL_FX_HOME` (ctrl passes it
  to fx as `FX_HOME`), or delete the ones you create. fx reads agent profiles from `~/.fx/agents` either way.
- Add tests for what you change. They must stay fast (`npm test` well under a second) and never flaky: follow
  [docs/TESTING.md](docs/TESTING.md).
