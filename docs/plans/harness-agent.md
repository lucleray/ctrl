# Plan: every harness through HarnessAgent

Status: the prep work is done and the spike ran ([results](#spike-results-december-23-2026)). Nothing is built
in ctrl yet.

## Milestones

Remote first: it adds an entry next to the current harnesses, so nothing people use today can break.

1. **"fx remote", experimental.** fx through HarnessAgent, its tools in a Vercel Sandbox.
   - **a.** ctrl drives the turns, so the Mac has to be awake.
   - **b.** A small deployed app drives them, so they survive the Mac sleeping.
2. **Local sessions through HarnessAgent**, with a local-folder sandbox provider, and moving a session between
   the Mac and the cloud. The current sources go only once the gaps below are closed.

## Goal

Run every harness through the AI SDK [`HarnessAgent`](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent)
(v2, [durable execution](https://vercel.com/changelog/harnessagent-v2-durable-execution)), on the Mac and in
the cloud (Vercel Sandbox):

- **Sessions in the cloud:** remote control without the Mac being awake.
- **Movable sessions:** a session moves from the Mac to the cloud and back.
- **One code path** for opencode, fx, Claude Code, Codex and Pi, through the adapters
  `@ai-sdk/harness-opencode`, `-fx`, `-claude-code`, `-codex`, `-pi` on top of `@ai-sdk/harness`.

ctrl keeps its own `HarnessSource` / `HarnessChat` interface (`src/main/harness.ts`). A new source implements
it on top of HarnessAgent, next to the current ones.

```text
          HarnessSource / HarnessChat   (ctrl, kept)
                        │
                   HarnessAgent
                 ┌──────┴───────┐
                 ▼              ▼
          local sandbox    Vercel Sandbox
       (worktree on Mac)      (cloud)
                 └──────┬───────┘
                 one durable world

move a session = keep the session, point it at another sandbox
```

## What HarnessAgent gives

- **Durable sessions** in a `world`: `@workflow/world-local`, `world-vercel` or Postgres. A session handle is
  3 strings: `sessionId`, `sandboxId`, `runId`.
- **Turns:** `prompt` (queued), `steer`, `cancel`, `pause` / `continue`, `withdraw`, `readStream` (reattach to
  a running turn), `drive`.
- **Tool approvals:** `builtinToolApprovalPolicy` with path and command rules, answered with
  `sendToolApprovalResponses`.
- **Client-side tools:** a tool without `execute` pauses the turn (`tool-without-execute`), answered with
  `sendToolResults`.
- **Host tools:** AI SDK tools that run in ctrl's process.
- **Config:** `instructions`, `skills`, `model`, `reasoning`, `mcpServers` (remote HTTP only).
- **Usage** in the AI SDK shape: tokens, no cost.
- **`raw` stream parts** for harness-native events.
- **Where the harness runs:**
  - opencode, fx, Pi: on the host; only their file and shell tools hit the sandbox.
  - Claude Code, Codex: inside the sandbox.
- **Experimental packages:** v1 → v2 dropped every session. Expect breaking changes.

## Mapping to HarnessChat

| HarnessChat | HarnessAgent |
|---|---|
| `send` | `prompt` (idle) or `steer` (turn running) |
| `stop` | `cancel` |
| `pending` / `reply` | tool approval requests / `sendToolApprovalResponses` |
| `page` | chat items built from `readStream` parts |
| `model.set` | `prepareCall` (model, reasoning) |
| `stats` | tokens × AI Gateway prices, computed by ctrl (prep work) |
| question forms (`answer`) | ctrl's own question tool as a client-side tool (prep work) |

## Prep work first

Done before this plan starts, so a HarnessAgent source drops in next to the current ones:

- **No fx tag** in the UI.
- **Chat only:** no terminals. Old fx terminal sessions open read-only.
- **Harnesses as a list:** a settings map, `create()` per source, descriptors instead of opencode / fx
  branches. "opencode remote" and "fx remote" can then be added next to the current ones, tested, made the
  default, and the old ones removed.
- **ctrl-owned questions:** one question tool, the same for every harness.
- **ctrl-computed cost and context:** from tokens, not from the harness.

## Open questions

Check each with a throwaway spike before building:

1. **Local sandbox.** Only `@ai-sdk/sandbox-vercel` and `@ai-sdk/sandbox-just-bash` (a simulated shell) exist.
   Running on the Mac's worktree needs a custom local-folder sandbox provider.
2. **Switching sandbox.** `sandboxId` is part of the handle: can a session change it? This is the whole
   "move" feature.
3. **Files move apart from the world:** git push / pull of a branch, or a snapshot for uncommitted work.
4. **One world for the Mac and the cloud:** `world-vercel` or Postgres; `world-local` is Mac only. Turns that
   survive the Mac sleeping need a deployed drive endpoint (e.g. a small app with `withDurableHarnessAgent`),
   shipped as a template anyone can deploy.
5. **Harness-native state** of in-sandbox harnesses (Claude Code, Codex) following a move.
6. **Subagents and background shells:** Claude Code forwards subagent tool activity (text and reasoning opt-in
   through `raw` parts); undocumented for opencode and fx; no way to stop one subagent or move a shell to the
   background. The main known gap (today's `activity()`, `work`, `background()`).
7. **Native question tools** of each harness: turn them off (`inactiveTools`) and use ctrl's tool.
8. **Cache tokens:** do the adapters report them? Needed for a correct cost.
9. **Claude Code `autoMode`:** escalated permission checks are denied (they can't pause durably).

## Lost compared to today

- Sessions made outside ctrl (a harness's own TUI, other terminals) don't show up.
- Local stdio MCP servers: use remote MCP servers or host tools instead.
- Compaction is automatic only (no `/compact`).

## Spike results (December 23, 2026)

A script outside ctrl: `@ai-sdk/harness` and `harness-fx` 2.0.13, `sandbox-vercel` 1.0.225, `world-local` 5.7.3.

| Checked | Result |
|---|---|
| Clone, fix, test, commit, push | ✅ 18s, 8s of it installing SSH |
| New sandbox / resumed sandbox | ✅ about 0.5s / 0.2s |
| Process killed mid-turn | ✅ a new process replays the turn and continues it. The running command comes back as a `tool-error`, though it may have finished |
| Questions (`ask_user` without `execute`) | ✅ answered from another process with `sendToolResults` |
| Approval of `git push` only | ✅ approved commands also emit a `tool-approval-request`, with `isAutomatic: true`: skip those |
| Steer | ✅ taken at the next step |
| Stop | ⚠️ the turn ends in about 20ms, but its shell command keeps running in the sandbox: ctrl has to kill it |
| Usage | ✅ with cache reads and writes, per step and per turn |
| Move to another sandbox | ⚠️ `createSession` refuses another `sandboxId`, but `getSandboxSession` can return any sandbox for it. The conversation follows, the files don't |
| ctrl's Electron and esbuild bundle | ✅ needs `fx-core.wasm` next to `main.js` (2 MB). `world-local` fails to start once bundled (`Invalid version string: "bundled"`): turns still run, its recovery queue doesn't |

To know when building:

- **One agent `id` for every session.** The world's queue wakes sessions by it, and logs an error every 5
  seconds for an id nobody registered.
- **`world-local` is unencrypted** unless it's given a key, and it holds the whole conversation.
- **The sandbox image has `git` and `gh`, no SSH:** use HTTPS. The sandbox firewall can add the GitHub token to
  requests, so it never enters the sandbox.
- **A failing `onSession` must throw,** or the turn goes on in an empty folder.

Not checked: the opencode adapter, subagents, a local-folder sandbox, `world-vercel`.
