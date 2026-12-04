// The extension↔daemon identifiers are frozen: an installed extension keeps talking to a newer daemon until it reloads.
// A change here breaks every extension already loaded in Chrome, so each value is pinned literally.
import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAIN_HELLO as SHARED_MAIN_HELLO, linkProof } from "../../extension/src/shared";
import { linkSecret, serviceProof } from "../../src/recorder/secret";
import {
  BUILD_DEFINES, BUILD_HEADER, CALL_ROUTE, LINK_SECRET_SUFFIX, MAIN_HELLO, MANIFEST_ORIGIN_PLACEHOLDER, META_HEADER, NONCE_PATTERN, ROUTES,
  GROUP_BOUNDARY, RECORDING_ID_FILE, PENDING_TITLE, DELETION_JOURNAL, GUARDED_PREFIX, guardedRoute, unguardedRoute, SERVICE_PROOF_SALT, callPath, linkProofInput, linkSecretInput, serviceProofInput,
} from "../../src/recorder/wire-contract";
import { REPO_ROOT } from "../helpers";

test("the frozen identifiers keep their values", () => {
  expect(DELETION_JOURNAL).toBe("delete.json");
  expect(PENDING_TITLE).toBe("rename-pending.json");
  expect(GUARDED_PREFIX).toBe("/v2/guarded/");
  expect(RECORDING_ID_FILE).toBe("recording-id.json");
  expect(GROUP_BOUNDARY).toBe("group-boundary.json");
  expect(MAIN_HELLO).toBe("gmc2-hello");
  expect(SHARED_MAIN_HELLO).toBe(MAIN_HELLO);
  expect(SERVICE_PROOF_SALT).toBe("gmc2:");
  expect(LINK_SECRET_SUFFIX).toBe(":link");
  expect(META_HEADER).toBe("x-gmc-meta");
  expect(BUILD_HEADER).toBe("x-ma-build");
  expect(MANIFEST_ORIGIN_PLACEHOLDER).toBe("__SERVICE_ORIGIN__");
  expect(BUILD_DEFINES).toEqual({
    token: "__GMC_TOKEN__", linkSecret: "__GMC_LINK_SECRET__", build: "__GMC_BUILD__",
    serviceOrigin: "__GMC_SERVICE_ORIGIN__", sampleCodes: "__GMC_SAMPLE_CODES__",
  });
  expect(ROUTES).toEqual({
    hello: "/v2/hello", build: "/v2/build", status: "/v2/status", calls: "/v2/calls", event: "/v2/event", pcm: "/v2/pcm",
    updateCheck: "/v2/update/check", updateActivate: "/v2/update/activate", updateInstall: "/v2/update/install", aiResume: "/v2/ai/resume",
    sttRetry: "/v2/stt/retry", configReload: "/v2/config/reload", storeRetry: "/v2/store/retry",
    callGroup: "/v2/group", callNotes: "/v2/notes",
  });
});

test("the derivations: service proof, link secret and link proof", () => {
  const secret = "0f".repeat(32);
  const nonce = "0123456789abcdef-01";
  expect(serviceProofInput(nonce)).toBe("gmc2:0123456789abcdef-01");
  expect(linkSecretInput(secret)).toBe(`${secret}:link`);
  expect(linkProofInput("L", nonce)).toBe("L:0123456789abcdef-01");
  expect(serviceProof(secret, nonce)).toBe(createHmac("sha256", secret).update(`gmc2:${nonce}`).digest("hex"));
  expect(linkSecret(secret)).toBe(createHash("sha256").update(`${secret}:link`).digest("hex"));
  // Known vectors: an extension built long ago computes exactly these.
  expect(serviceProof("s3cret", "0123456789abcdef")).toBe("0fafedb41146a828bbf2eb8dafb0e92e2124a7ad427045fdf819edb88f56133f");
  expect(linkSecret("s3cret")).toBe("78033e0e0fc147580e24c02b3d3b2ab0ebc97733c9b1e0c2b489f91e4e0765f0");
});

test("the worker's WebCrypto proof and the page realm's link proof agree with the daemon's", async () => {
  const secret = "s3cret";
  const nonce = "fedcba9876543210";
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(serviceProofInput(nonce)));
  expect([...new Uint8Array(signature)].map((b) => b.toString(16).padStart(2, "0")).join("")).toBe(serviceProof(secret, nonce));
  const link = linkSecret(secret);
  expect(await linkProof(crypto.subtle.digest.bind(crypto.subtle), link, nonce)).toBe(createHash("sha256").update(`${link}:${nonce}`).digest("hex"));
});

test("routes, nonces and call paths", () => {
  expect(NONCE_PATTERN.test("0123456789abcdef")).toBe(true);
  expect(NONCE_PATTERN.test("short")).toBe(false);
  expect(NONCE_PATTERN.test("ZZZZZZZZZZZZZZZZ")).toBe(false);
  expect(guardedRoute(callPath("page-1~2", "title"))).toBe("/v2/guarded/calls/page-1~2/title");
  expect(guardedRoute(ROUTES.callGroup)).toBe("/v2/guarded/group");
  expect(unguardedRoute("/v2/guarded/calls/page-1")).toBe("/v2/calls/page-1");
  expect(callPath("page-1~2")).toBe("/v2/calls/page-1~2");
  expect(callPath("a b", "title")).toBe("/v2/calls/a%20b/title");
  expect(CALL_ROUTE.exec("/v2/calls/page-1/markdown")?.slice(1)).toEqual(["page-1", "markdown"]);
  expect(CALL_ROUTE.exec("/v2/calls/page-1")?.[1]).toBe("page-1");
  expect(CALL_ROUTE.exec("/v2/calls/page-1")?.[2]).toBeUndefined();
  expect(CALL_ROUTE.exec("/v2/calls/page-1/delete")).toBeNull();
});

test("the daemon and the extension use the contract instead of their own copies of it", () => {
  for (const file of ["src/recorder/app.ts", "src/recorder/secret.ts", "extension/src/worker.ts", "extension/src/shared.ts", "scripts/build-extension.ts"]) {
    const code = readFileSync(join(REPO_ROOT, file), "utf8")
      .split("\n")
      .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
      .join("\n");
    for (const literal of ['"gmc2-hello"', "gmc2:", '"x-gmc-meta"', '"/v2/', "`/v2/"]) {
      expect(`${file}: ${code.includes(literal) ? literal : "clean"}`).toBe(`${file}: clean`);
    }
  }
});
