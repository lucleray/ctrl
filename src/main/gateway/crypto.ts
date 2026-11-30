import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { Crypto } from "./service"

/** The macOS Keychain, through Electron's safeStorage (its key is the "ctrl Safe Storage" Keychain item). */
export function keychainCrypto(safeStorage: Electron.SafeStorage): Crypto {
  return {
    encrypt: (plain) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error("encryption isn't available")
      return safeStorage.encryptString(plain).toString("base64")
    },
    decrypt: (secret) => safeStorage.decryptString(Buffer.from(secret, "base64")),
  }
}

/**
 * AES-256-GCM with a key kept in `file` (0600), for runs whose HOME has no Keychain: previews, which run in a
 * sandbox HOME (CTRL_SECRETS_FILE, set by scripts/preview.mjs).
 */
export function fileCrypto(file: string): Crypto {
  const key = () => {
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, randomBytes(32).toString("base64"), { mode: 0o600 })
    }
    return Buffer.from(readFileSync(file, "utf8"), "base64")
  }
  return {
    encrypt: (plain) => {
      const iv = randomBytes(12)
      const cipher = createCipheriv("aes-256-gcm", key(), iv)
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()])
      return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")
    },
    decrypt: (secret) => {
      const raw = Buffer.from(secret, "base64")
      const decipher = createDecipheriv("aes-256-gcm", key(), raw.subarray(0, 12))
      decipher.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8")
    },
  }
}
