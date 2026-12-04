// The extension's manifest: a fixed key (so every install has the same id) that the build adds only when asked, a
// numeric version Chrome accepts next to a free-form label, and the permissions the extension has always asked for (a
// new one would disable the installed extension until the user accepts it).
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MANIFEST_ORIGIN_PLACEHOLDER } from "../../src/recorder/wire-contract";
import { MANIFEST_KEY_FILE, materializeManifest, publicKeyOf, readManifest } from "../../extension/build-manifest";
import pkg from "../../package.json";
import { buildLocal } from "../../scripts/build-extension";
import { EXTENSION_ID, extensionIdOf } from "./extension-id";

const root = join(import.meta.dir, "..", "..", "extension");
const template = readFileSync(join(root, "manifest.json"), "utf8");
const manifest = JSON.parse(template) as Record<string, unknown>;
const key = publicKeyOf(readFileSync(join(root, MANIFEST_KEY_FILE), "utf8"));
const ORIGIN = "http://127.0.0.1:27190";

test("the template has no key: a build that copies it as it is keeps an installed extension's id", () => {
  expect(manifest.key).toBeUndefined();
  expect(template).not.toContain(key);
});

test("the fixed key gives the extension its known id", async () => {
  expect(await extensionIdOf(key)).toBe(EXTENSION_ID);
  expect(EXTENSION_ID).toMatch(/^[a-p]{32}$/u);
});

test("the key is a 2048-bit RSA public key", async () => {
  const der = Uint8Array.from(atob(key), (c) => c.charCodeAt(0));
  const imported = await crypto.subtle.importKey("spki", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, true, ["verify"]);
  expect(imported.type).toBe("public");
  expect((imported.algorithm as RsaHashedKeyAlgorithm).modulusLength).toBe(2048);
});

test("the build adds the key when extension_key is on, and leaves it out when it is off", () => {
  const withKey = JSON.parse(readManifest(root, { serviceOrigin: ORIGIN, key: true, versionName: "0.9.0 (build 2026-09-26)" })) as Record<string, unknown>;
  expect(withKey.key).toBe(key);
  expect(withKey.version_name).toBe("0.9.0 (build 2026-09-26)");
  expect(withKey.host_permissions).toEqual([`${ORIGIN}/*`, "https://meet.google.com/*"]);
  const pathId = JSON.parse(readManifest(root, { serviceOrigin: ORIGIN, key: false })) as Record<string, unknown>;
  expect(pathId.key).toBeUndefined();
  expect(pathId.version_name).toBe(manifest.version_name); // no label given: the template's
  // Apart from the key and the origin, both are the template.
  const { key: _key, version_name: _label, host_permissions: _hosts, ...rest } = withKey;
  const { version_name: _l, host_permissions: _h, ...templateRest } = manifest;
  expect(rest).toEqual(templateRest);
  expect(pathId).toEqual({ ...manifest, host_permissions: [`${ORIGIN}/*`, "https://meet.google.com/*"] });
});

test("a key asked for and not there fails the build instead of changing the id", () => {
  const dir = mkdtempSync(join(tmpdir(), "ma-manifest-"));
  writeFileSync(join(dir, "manifest.json"), template);
  expect(() => readManifest(dir, { serviceOrigin: ORIGIN, key: true })).toThrow(MANIFEST_KEY_FILE);
  expect(JSON.parse(readManifest(dir, { serviceOrigin: ORIGIN, key: false })).key).toBeUndefined();
  writeFileSync(join(dir, MANIFEST_KEY_FILE), JSON.stringify({ key: "not base64!" }));
  expect(() => readManifest(dir, { serviceOrigin: ORIGIN, key: true })).toThrow(MANIFEST_KEY_FILE);
  // A template that carried a key of its own never passes it on unasked.
  expect(JSON.parse(materializeManifest(JSON.stringify({ ...manifest, key }), null, { serviceOrigin: ORIGIN, key: false })).key).toBeUndefined();
});

test("no private key ships with the extension", () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(root);
  const leaks = files.filter((path) => /\.(pem|key|crx)$/u.test(path) || readFileSync(path).includes("PRIVATE KEY"));
  expect(leaks).toEqual([]);
});

test("version is numeric and the package's; version_name is the label", () => {
  expect(manifest.version).toMatch(/^\d{1,5}(\.\d{1,5}){0,3}$/u);
  expect(manifest.version).toBe(pkg.version);
  expect(typeof manifest.version_name).toBe("string");
  expect((manifest.version_name as string).length).toBeGreaterThan(0);
});

test("permissions are unchanged", () => {
  expect(manifest.permissions).toEqual(["alarms", "notifications", "scripting", "storage"]);
  expect(manifest.host_permissions).toEqual([`${MANIFEST_ORIGIN_PLACEHOLDER}/*`, "https://meet.google.com/*"]);
  expect(manifest.manifest_version).toBe(3);
  expect(manifest.background).toEqual({ service_worker: "worker.js" });
});

test("the dev build (scripts/build-extension.ts) gives the manifest the key when extension_key is on, none when off", async () => {
  const home = mkdtempSync(join(tmpdir(), "ma-dev-build-"));
  try {
    const env = (name: string) => ({
      HOME: home,
      MEET_ASSISTANT_HOME: join(home, name, "data"),
      MEET_ASSISTANT_CONFIG_DIR: join(home, name, "config"),
      MEET_ASSISTANT_EXTENSION_DIR: join(home, name, "extension"),
      MEET_ASSISTANT_PORT: "27555",
    });
    const on = await buildLocal(env("on"), home);
    expect(on.key).toBe(true);
    const keyed = JSON.parse(readFileSync(join(on.extensionDir, "manifest.json"), "utf8")) as Record<string, unknown>;
    expect(keyed.key).toBe(key);
    expect(keyed.host_permissions).toEqual(["http://127.0.0.1:27555/*", "https://meet.google.com/*"]);
    expect(keyed.version_name).toBe(`${pkg.version} (${on.build})`);
    expect(JSON.parse(readFileSync(join(on.extensionDir, "build.json"), "utf8"))).toEqual({ build: on.build });

    const off = env("off");
    mkdirSync(off.MEET_ASSISTANT_CONFIG_DIR, { recursive: true });
    writeFileSync(join(off.MEET_ASSISTANT_CONFIG_DIR, "config.json"), JSON.stringify({ extension_key: false }));
    const built = await buildLocal(off, home);
    expect(built.key).toBe(false);
    expect((JSON.parse(readFileSync(join(built.extensionDir, "manifest.json"), "utf8")) as Record<string, unknown>).key).toBeUndefined();
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
