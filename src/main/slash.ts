import type { ChatCommand } from "../shared/types"

/**
 * ctrl's own `/` commands, whatever the harness: the chat composer (desktop and phone) lists them after the
 * harness's, and the bridge plugin adds them to the opencode TUI's prompt (bridge/tui.ts: all but /rename, which
 * opencode has, and without arguments).
 */
export const SLASH_COMMANDS: ChatCommand[] = [
  { name: "archive", description: "Archive this session" },
  { name: "quit", description: "Archive this session" },
  { name: "rename", description: "Rename this session", args: { hint: "<title>", required: true } },
  { name: "move", description: "Move this session to another space", args: { hint: "<space>", required: true } },
  { name: "spawn", description: "New child session, opened", args: { hint: "[prompt]" } },
  { name: "new", description: "New session next to this one (same space and parent), opened", args: { hint: "[prompt]" } },
]

export type SlashSpace = { id: string; name: string }

/** What the screen showing the session does next: open the new session, or leave the one it archived. */
export type SlashResult = { open?: string; left?: boolean }

type Deps = {
  exists(sessionID: string): boolean
  spaces(): SlashSpace[]
  archive(sessionID: string): void
  rename(sessionID: string, title: string): Promise<void>
  move(sessionID: string, spaceID: string): void
  /**
   * A new session in this one's space, folder and harness: its child, or its sibling (same parent). `focus`: put
   * it on the Mac's screen. Resolves with its id, or null when it has none yet (an fx terminal before its first prompt).
   */
  create(sessionID: string, opts: { as: "child" | "sibling"; prompt: string; focus: boolean }): Promise<string | null>
}

const norm = (s: string) => s.trim().toLowerCase()

/** The space `query` names: its id, its name, else the one name that starts with or contains it. */
export function findSpace(spaces: SlashSpace[], query: string): SlashSpace {
  const q = norm(query).replace(/^["“](.*)["”]$/, "$1")
  if (!spaces.length) throw new Error("There are no spaces yet: create one in the sidebar first")
  const names = spaces.map((s) => s.name).join(", ")
  if (!q) throw new Error(`Name a space: /move <space> (${names})`)
  const found =
    spaces.find((s) => s.id === query.trim()) ??
    one(spaces.filter((s) => norm(s.name) === q)) ??
    one(spaces.filter((s) => norm(s.name).startsWith(q))) ??
    one(spaces.filter((s) => norm(s.name).includes(q)))
  if (found) return found
  const several = spaces.filter((s) => norm(s.name).includes(q))
  if (several.length > 1) throw new Error(`“${query.trim()}” matches ${several.map((s) => s.name).join(", ")}: be more specific`)
  throw new Error(`No space named “${query.trim()}” (${names})`)
}

const one = <T>(list: T[]): T | undefined => (list.length === 1 ? list[0] : undefined)

export function createSlash(deps: Deps) {
  return {
    list: (): ChatCommand[] => SLASH_COMMANDS,
    has: (name: string) => SLASH_COMMANDS.some((c) => c.name === name),
    /** Runs `/name args` on a session. `focus`: what it opens goes on the Mac's screen (false from the phone). */
    run: async (sessionID: string, name: string, args: string, { focus }: { focus: boolean }): Promise<SlashResult> => {
      if (!deps.exists(sessionID)) throw new Error("This session doesn't exist anymore")
      args = args.trim()
      switch (name) {
        case "archive":
        case "quit":
          deps.archive(sessionID)
          return { left: true }
        case "rename":
          if (!args) throw new Error("Type the new title: /rename <title>")
          await deps.rename(sessionID, args)
          return {}
        case "move":
          deps.move(sessionID, findSpace(deps.spaces(), args).id)
          return {}
        case "spawn":
        case "new": {
          const id = await deps.create(sessionID, { as: name === "spawn" ? "child" : "sibling", prompt: args, focus })
          return id ? { open: id } : {}
        }
      }
      throw new Error(`Unknown command: /${name}`)
    },
  }
}

export type Slash = ReturnType<typeof createSlash>
