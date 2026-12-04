// The Chrome extension id that the fixed `key` (extension/manifest-key.json, added to the manifest by the build unless
// extension_key is off) gives the extension on every machine: the first 128 bits of SHA-256 over the key's DER bytes,
// written with the letters a-p. The private half of the key is not in the repository (an unpacked extension needs only
// the public one). Shared by the manifest test and the UI e2e.
export const EXTENSION_ID = "cfekmabbhdchjjinolffehfjajckokog";

/** Chrome's id for an extension whose manifest carries this base64 public key. */
export async function extensionIdOf(key: string): Promise<string> {
  const der = Uint8Array.from(atob(key), (c) => c.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", der));
  return [...digest.slice(0, 16)].map((b) => String.fromCharCode(97 + (b >> 4)) + String.fromCharCode(97 + (b & 15))).join("");
}
