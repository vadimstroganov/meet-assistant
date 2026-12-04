// The extension↔daemon wire contract: every identifier both sides must agree on, in one place, imported by the daemon
// (src/recorder) and bundled into the extension (extension/src). FROZEN: an installed extension keeps talking to a
// newer daemon until it reloads itself, so these never change, including the historical "gmc2" names
// (test/recorder/wire-contract.test.ts pins every value). A new identifier may be added; none is ever renamed.
//
// Dependency-free on purpose: the extension's content scripts bundle it, and it must not pull in node:* modules.

/** The page realm ↔ relay handshake: the key of the relay's window.postMessage offering its MessagePort. */
export const MAIN_HELLO = "gmc2-hello";

/** The service proves it holds the secret: proof = hex HMAC-SHA256(secret, SERVICE_PROOF_SALT + nonce). */
export const SERVICE_PROOF_SALT = "gmc2:";
export const serviceProofInput = (nonce: string): string => `${SERVICE_PROOF_SALT}${nonce}`;

/** The key the page realm and the relay use instead of the secret: linkSecret = hex SHA-256(secret + ":link"). */
export const LINK_SECRET_SUFFIX = ":link";
export const linkSecretInput = (secret: string): string => `${secret}${LINK_SECRET_SUFFIX}`;
/** The relay's proof to the page realm: hex SHA-256(linkSecret + ":" + nonce). */
export const linkProofInput = (linkSecret: string, nonce: string): string => `${linkSecret}:${nonce}`;

/** A nonce the worker may send to /v2/hello. */
export const NONCE_PATTERN = /^[0-9a-f-]{16,64}$/;

/** POST /v2/pcm: the batch metadata (JSON), next to the raw PCM body. */
export const META_HEADER = "x-gmc-meta";
/** Sent by workers built by Meet Assistant: the build id baked into the extension, so the daemon knows what runs. */
export const BUILD_HEADER = "x-ma-build";

/** Routes. Everything but hello needs `authorization: Bearer <secret>`. */
export const ROUTES = {
  hello: "/v2/hello",
  build: "/v2/build",
  status: "/v2/status",
  calls: "/v2/calls",
  event: "/v2/event",
  pcm: "/v2/pcm",
  // docs/design-v2.md §7; the daemon answers them once their workstreams land
  updateCheck: "/v2/update/check",
  updateActivate: "/v2/update/activate",
  updateInstall: "/v2/update/install",
  aiResume: "/v2/ai/resume",
  sttRetry: "/v2/stt/retry",
  configReload: "/v2/config/reload",
  storeRetry: "/v2/store/retry",
  callGroup: "/v2/group",
  callNotes: "/v2/notes",
} as const;

/** Persistent recording identity and manual grouping boundaries. */
export const RECORDING_ID_FILE = "recording-id.json";
export const GROUP_BOUNDARY = "group-boundary.json";
export const PENDING_TITLE = "rename-pending.json";
export const DELETION_JOURNAL = "delete.json";

/** GET/DELETE /v2/calls/:id, /v2/calls/:id/markdown and POST /v2/calls/:id/title; the id is URI-encoded. */
export const GUARDED_PREFIX = "/v2/guarded/";
const V2_PREFIX = "/v2/";
export const guardedRoute = (path: string): string => GUARDED_PREFIX + path.slice(V2_PREFIX.length);
export const unguardedRoute = (path: string): string => V2_PREFIX + path.slice(GUARDED_PREFIX.length);

export const CALL_ROUTE = /^\/v2\/calls\/([^/]+)(?:\/(markdown|title))?$/;
export const callPath = (id: string, action?: "markdown" | "title"): string =>
  `${ROUTES.calls}/${encodeURIComponent(id)}${action === undefined ? "" : `/${action}`}`;

/** Build-time constants the extension build substitutes (scripts/build-extension.ts). */
export const BUILD_DEFINES = {
  token: "__GMC_TOKEN__",
  linkSecret: "__GMC_LINK_SECRET__",
  build: "__GMC_BUILD__",
  serviceOrigin: "__GMC_SERVICE_ORIGIN__",
  sampleCodes: "__GMC_SAMPLE_CODES__",
} as const;

/** Replaced by the service origin in manifest.json's host permissions. */
export const MANIFEST_ORIGIN_PLACEHOLDER = "__SERVICE_ORIGIN__";
