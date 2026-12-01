import { execFileSync } from "node:child_process"
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { Crypto } from "./service"

/** Where the AES key lives. read() is null until a key has been written. */
export type KeyStore = { read(): Buffer | null; write(key: Buffer): void }

/** Marks secrets encrypted by aesCrypto, so ones saved by an older ctrl can be told apart. */
const PREFIX = "v2:"

/**
 * AES-256-GCM with a key from `store`, made on first use. `legacy` decrypts secrets saved before the prefix
 * existed (safeStorage's); without it, an unprefixed secret is read as AES too (older previews' files).
 */
export function aesCrypto(store: KeyStore, legacy?: (secret: string) => string): Crypto {
  let cached: Buffer | null = null
  const key = () => {
    if (cached) return cached
    let found = store.read()
    if (!found) {
      found = randomBytes(32)
      store.write(found)
    }
    return (cached = found)
  }
  const open = (secret: string) => {
    const raw = Buffer.from(secret, "base64")
    const decipher = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12))
    decipher.setAuthTag(raw.subarray(12, 28))
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")
  }
  return {
    encrypt: (plain) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key(), iv)
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
      return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")
    },
    decrypt: (secret) => {
      if (secret.startsWith(PREFIX)) return open(secret.slice(PREFIX.length))
      return legacy ? legacy(secret) : open(secret)
    },
    isLegacy: (secret) => !!legacy && !secret.startsWith(PREFIX),
  }
}

/** The key in a file (0600), for runs whose HOME has no Keychain: previews (CTRL_SECRETS_FILE, set by scripts/preview.mjs). */
export function fileKeyStore(file: string): KeyStore {
  return {
    read: () => (existsSync(file) ? Buffer.from(readFileSync(file, "utf8"), "base64") : null),
    write: (key) => {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, key.toString("base64"), { mode: 0o600 })
    },
  }
}

const SECURITY = "/usr/bin/security"
const ITEM = ["-s", "ctrl AI Gateway", "-a", "encryption key"]
const ITEM_NOT_FOUND = 44

/**
 * The key in the login Keychain, read and written through Apple's `security` tool rather than by ctrl itself.
 * macOS then never asks: the item belongs to `security`, which keeps the same signature, whereas ctrl's own
 * signature has no Team ID, so each build counted as a new app and asked again (Electron's safeStorage).
 */
export function keychainKeyStore(): KeyStore {
  return {
    read: () => {
      try {
        const hex = execFileSync(SECURITY, ["find-generic-password", ...ITEM, "-w"], { encoding: "utf8", stdio: "pipe" }).trim()
        return hex ? Buffer.from(hex, "hex") : null
      } catch (err) {
        if ((err as { status?: number }).status === ITEM_NOT_FOUND) return null
        throw err
      }
    },
    write: (key) => {
      // Through stdin (interactive mode), so the key never shows up in `ps`.
      const [, service, , account] = ITEM
      execFileSync(SECURITY, ["-i"], {
        input: `add-generic-password -U -s "${service}" -a "${account}" -w ${key.toString("hex")}\n`,
        stdio: "pipe",
      })
      const back = execFileSync(SECURITY, ["find-generic-password", ...ITEM, "-w"], { encoding: "utf8", stdio: "pipe" }).trim()
      if (back !== key.toString("hex")) throw new Error("couldn't save the key in the Keychain")
    },
  }
}

/** Electron's safeStorage, which older ctrl versions encrypted keys with: only read now, to move them over. */
export function safeStorageDecrypt(safeStorage: Electron.SafeStorage) {
  return (secret: string) => safeStorage.decryptString(Buffer.from(secret, "base64"))
}
