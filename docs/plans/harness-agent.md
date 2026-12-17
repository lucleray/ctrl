# Plan: every harness through HarnessAgent

Status: plan only, nothing of it is built yet. It comes after the prep work listed below.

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

## Spike

A script outside ctrl:

```text
local-folder sandbox provider (minimal)
        │
opencode or fx session on a local folder
        │  move
        ▼
Vercel Sandbox ──► move back to the local folder

log every stream part: subagents, shells, usage, cache tokens, native questions
```
