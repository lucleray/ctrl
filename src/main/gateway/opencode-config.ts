import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { KEY_PROVIDER_PREFIX, type KeyProviderConfig } from "./service"

/** opencode's global config, where ctrl keeps its per-key providers (opencode also merges opencode.jsonc next to it). */
export const opencodeConfigFile = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode", "opencode.json")

/**
 * The config with ctrl's providers (`ctrl-…`) replaced by `providers`, everything else as it was; null when
 * nothing changes.
 */
export function withKeyProviders(config: Record<string, unknown>, providers: Record<string, KeyProviderConfig>): Record<string, unknown> | null {
  const current = (config.providers ?? {}) as Record<string, unknown>
  const next: Record<string, unknown> = {}
  for (const [id, value] of Object.entries(current)) if (!id.startsWith(KEY_PROVIDER_PREFIX)) next[id] = value
  Object.assign(next, providers)
  if (JSON.stringify(next) === JSON.stringify(current)) return null
  const out = { ...config }
  if (Object.keys(next).length) out.providers = next
  else delete out.providers
  return out
}

/** Writes ctrl's providers into opencode's global config; refuses a file it can't read as plain JSON. */
export async function writeKeyProviders(providers: Record<string, KeyProviderConfig>, file = opencodeConfigFile()): Promise<boolean> {
  let config: Record<string, unknown> = {}
  if (existsSync(file)) {
    try {
      config = JSON.parse(readFileSync(file, "utf8"))
    } catch {
      throw new Error(`ctrl can't edit ${file.replace(homedir(), "~")}: it isn't plain JSON`)
    }
  }
  const next = withKeyProviders(config, providers)
  if (!next) return false
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`)
  return true
}
