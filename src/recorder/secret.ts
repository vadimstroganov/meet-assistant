import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { linkSecretInput, serviceProofInput } from "./wire-contract";

// The extension and the service share one secret, baked into the local build. The worker sends it as a bearer
// only after the service proved it holds it too (serviceProof), so a squatter on the port never learns it.
//
// Only install/repair (and the dev extension build) create it: a daemon that made a new one on its own would lock out
// the extension already built with the old one, silently. The daemon only loads it.

/** The secret in `file`, or null when there is none (missing, empty or unreadable). */
export function loadSecret(file: string): string | null {
  try {
    const secret = readFileSync(file, "utf8").trim();
    return secret === "" ? null : secret;
  } catch {
    return null;
  }
}

/**
 * The secret in `file`, creating it (32 random bytes as hex, 0600, in a 0700 directory) only when the file is missing
 * or empty. Any other read error throws: overwriting a secret we merely failed to read would lock out the extension
 * already built with it. The new file is written under a temporary name and renamed into place.
 */
export function createSecretIfMissing(file: string): { secret: string; created: boolean } {
  let text: string | null = null;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (text !== null && text.trim() !== "") return { secret: text.trim(), created: false };
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const secret = randomBytes(32).toString("hex");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${secret}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
  return { secret, created: true };
}

export const serviceProof = (secret: string, nonce: string): string => createHmac("sha256", secret).update(serviceProofInput(nonce)).digest("hex");

// The page realm and the relay authenticate their handshake with a key derived from the secret, never the secret
// itself: content-script code runs next to Meet's, and a leak there must not expose the service bearer.
export const linkSecret = (secret: string): string => createHash("sha256").update(linkSecretInput(secret)).digest("hex");
