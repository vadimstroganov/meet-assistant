import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  buildIdFor, EXTENSION_MARKER, fillExtension, foreignDirectoryProblem, installedBuildId, numericManifestVersion,
  TEMPLATE_PLACEHOLDERS, templateProblems, versionOfBuildId,
} from "../../src/install/extension-fill";
import { linkSecret } from "../../src/recorder/secret";
import { MANIFEST_ORIGIN_PLACEHOLDER } from "../../src/recorder/wire-contract";
import { MANIFEST_KEY_FILE, publicKeyOf } from "../../extension/build-manifest";
import { buildTemplate } from "../../scripts/build-extension";

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ma-extension-fill-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SECRET = "ab".repeat(32);
const P = TEMPLATE_PLACEHOLDERS;
const KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAtest";

function syntheticTemplate(over: Record<string, string> = {}): string {
  const dir = join(scratch(), "template");
  mkdirSync(join(dir, "img"), { recursive: true });
  const manifest = {
    manifest_version: 3,
    name: "Meet Assistant",
    version: "0.1.0",
    host_permissions: [`${MANIFEST_ORIGIN_PLACEHOLDER}/*`, "https://meet.google.com/*"],
    content_scripts: [{ matches: ["https://meet.google.com/*"], js: ["main.js"] }, { matches: ["https://meet.google.com/*"], js: ["isolated.js"] }],
    background: { service_worker: "worker.js" },
    icons: { 16: "img/icon-16.png" },
    action: { default_popup: "popup.html" },
  };
  const files: Record<string, string> = {
    "manifest.json": JSON.stringify(manifest, null, 2),
    "worker.js": `const auth = "Bearer ${P.token}"; const build = "${P.build}"; fetch("${P.origin}/v2/hello");`,
    "main.js": `const link = "${P.linkSecret}";`,
    "isolated.js": `const link = "${P.linkSecret}";`,
    "popup.html": "<!doctype html><title>Meet Assistant</title>",
    [MANIFEST_KEY_FILE]: JSON.stringify({ key: KEY }),
    ...over,
  };
  for (const [name, text] of Object.entries(files)) if (text !== "") writeFileSync(join(dir, name), text);
  writeFileSync(join(dir, "img", "icon-16.png"), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]));
  return dir;
}

const fillOpts = (templateDir: string, outDir: string, over: Partial<Parameters<typeof fillExtension>[0]> = {}) => ({
  templateDir,
  outDir,
  token: SECRET,
  linkSecret: linkSecret(SECRET),
  origin: "http://127.0.0.1:27190",
  buildId: buildIdFor("0.9.1", SECRET, 27190),
  includeKey: true,
  ...over,
});

test("buildIdFor is <version>-<8 hex of sha256(secret|port)>, stable, and changes with the secret and the port", () => {
  const id = buildIdFor("0.9.1", SECRET, 27190);
  expect(id).toMatch(/^0\.9\.1-[0-9a-f]{8}$/);
  expect(buildIdFor("0.9.1", SECRET, 27190)).toBe(id);
  expect(buildIdFor("0.9.1", SECRET, 27191)).not.toBe(id);
  expect(buildIdFor("0.9.1", "cd".repeat(32), 27190)).not.toBe(id);
  const expected = new Bun.CryptoHasher("sha256").update(`${SECRET}|27190`).digest("hex").slice(0, 8);
  expect(id).toBe(`0.9.1-${expected}`);
  expect(versionOfBuildId(id)).toBe("0.9.1");
  expect(versionOfBuildId(buildIdFor("0.9.1-main.abc1234", SECRET, 1))).toBe("0.9.1-main.abc1234");
});

test("the manifest version is numeric; labels go to version_name", () => {
  expect(numericManifestVersion("0.9.1")).toBe("0.9.1");
  expect(numericManifestVersion("0.9.1-main.abc1234")).toBe("0.9.1");
  expect(numericManifestVersion("1.2")).toBe("1.2");
  expect(numericManifestVersion("garbage")).toBe("0.0.0");
});

test("fill replaces every placeholder, keeps binaries byte for byte, and sets the manifest's origin and version", () => {
  const template = syntheticTemplate();
  const out = join(scratch(), "extension");
  const result = fillExtension(fillOpts(template, out, { version: "0.9.1-main.abc1234" }));
  const worker = readFileSync(join(out, "worker.js"), "utf8");
  expect(worker).toContain(`Bearer ${SECRET}`);
  expect(worker).toContain(`"${result.buildId}"`);
  expect(worker).toContain("http://127.0.0.1:27190/v2/hello");
  expect(readFileSync(join(out, "main.js"), "utf8")).toContain(linkSecret(SECRET));
  expect(readFileSync(join(out, "main.js"), "utf8")).not.toContain(SECRET); // no bearer in content scripts
  for (const file of readdirSync(out)) {
    if (!file.endsWith(".js") && !file.endsWith(".json")) continue;
    const text = readFileSync(join(out, file), "utf8");
    for (const placeholder of [...Object.values(P), MANIFEST_ORIGIN_PLACEHOLDER]) expect(text).not.toContain(placeholder);
  }
  const manifest = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  expect(manifest.host_permissions).toEqual(["http://127.0.0.1:27190/*", "https://meet.google.com/*"]);
  expect(manifest.version).toBe("0.9.1");
  expect(manifest.version_name).toBe("0.9.1-main.abc1234");
  expect(manifest.key).toBe(KEY);
  expect(existsSync(join(out, MANIFEST_KEY_FILE))).toBe(false); // read into the manifest, not copied
  expect([...readFileSync(join(out, "img", "icon-16.png"))]).toEqual([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
  expect(installedBuildId(out)).toBe(result.buildId);
  expect(existsSync(join(out, EXTENSION_MARKER))).toBe(true);
});

test("includeKey false leaves the key out (the id then derives from the path); asked for and missing, the fill fails", () => {
  const out = join(scratch(), "extension");
  fillExtension(fillOpts(syntheticTemplate(), out, { includeKey: false }));
  expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).key).toBeUndefined();
  // Without manifest-key.json a key cannot be given: failing is better than an extension whose id silently changes.
  const keyless = syntheticTemplate({ [MANIFEST_KEY_FILE]: "" });
  const other = join(scratch(), "extension");
  expect(() => fillExtension(fillOpts(keyless, other))).toThrow(MANIFEST_KEY_FILE);
  expect(existsSync(other)).toBe(false);
  fillExtension(fillOpts(keyless, other, { includeKey: false }));
  expect(JSON.parse(readFileSync(join(other, "manifest.json"), "utf8")).key).toBeUndefined();
  expect(() => fillExtension(fillOpts(syntheticTemplate({ [MANIFEST_KEY_FILE]: JSON.stringify({ key: "not base64!" }) }), join(scratch(), "x")))).toThrow(MANIFEST_KEY_FILE);
});

test("every file is written through the atomic writer, the marker after them and build.json last", () => {
  const template = syntheticTemplate();
  const out = join(scratch(), "extension");
  const order: string[] = [];
  fillExtension({ ...fillOpts(template, out), write: (path) => { order.push(relative(out, path)); } });
  expect(order.at(-1)).toBe("build.json");
  expect(order.at(-2)).toBe(EXTENSION_MARKER);
  expect([...order].sort()).toEqual(["build.json", EXTENSION_MARKER, "img/icon-16.png", "isolated.js", "main.js", "manifest.json", "popup.html", "worker.js"].sort());
});

test("a refill over an older build replaces it in place and never removes the directory or foreign files", () => {
  const template = syntheticTemplate();
  const out = join(scratch(), "extension");
  fillExtension(fillOpts(template, out, { buildId: buildIdFor("0.9.0", SECRET, 27190) }));
  writeFileSync(join(out, "notes.txt"), "kept");
  fillExtension(fillOpts(template, out));
  expect(installedBuildId(out)).toBe(buildIdFor("0.9.1", SECRET, 27190));
  expect(readFileSync(join(out, "notes.txt"), "utf8")).toBe("kept");
});

test("a leftover placeholder aborts the fill before anything is written", () => {
  const template = syntheticTemplate({ "popup.js": `const origin = "${MANIFEST_ORIGIN_PLACEHOLDER}";` });
  const out = join(scratch(), "extension");
  expect(() => fillExtension(fillOpts(template, out))).toThrow("popup.js still contains");
  expect(existsSync(out)).toBe(false);
});

test("only an empty directory, ours (marker) or this extension (by name) is written into; anything else is refused", () => {
  const dir = scratch();
  expect(foreignDirectoryProblem(join(dir, "missing"))).toBeNull();
  mkdirSync(join(dir, "empty"));
  expect(foreignDirectoryProblem(join(dir, "empty"))).toBeNull();
  mkdirSync(join(dir, "docs"));
  writeFileSync(join(dir, "docs", "thesis.txt"), "precious");
  expect(foreignDirectoryProblem(join(dir, "docs"))).toContain("is not the Meet Assistant extension directory");
  expect(() => fillExtension(fillOpts(syntheticTemplate(), join(dir, "docs")))).toThrow("is not the Meet Assistant extension directory");
  // Another extension (a mistyped --extension-dir): never overwritten, so never deleted by uninstall either.
  mkdirSync(join(dir, "other-ext"));
  writeFileSync(join(dir, "other-ext", "manifest.json"), JSON.stringify({ name: "uBlock Origin", manifest_version: 3 }));
  expect(foreignDirectoryProblem(join(dir, "other-ext"))).toContain('holds another extension ("uBlock Origin")');
  expect(() => fillExtension(fillOpts(syntheticTemplate(), join(dir, "other-ext")))).toThrow("another extension");
  expect(existsSync(join(dir, "other-ext", EXTENSION_MARKER))).toBe(false);
  mkdirSync(join(dir, "unnamed"));
  writeFileSync(join(dir, "unnamed", "manifest.json"), "{}");
  expect(foreignDirectoryProblem(join(dir, "unnamed"))).not.toBeNull();
  // This extension built by an older install (before the marker, or before the rebrand) is taken over.
  for (const name of ["Meet Assistant", "Meet Catcher"]) {
    const old = join(dir, name.replace(" ", "-"));
    mkdirSync(old);
    writeFileSync(join(old, "manifest.json"), JSON.stringify({ name }));
    expect(foreignDirectoryProblem(old)).toBeNull();
  }
  mkdirSync(join(dir, "marked"));
  writeFileSync(join(dir, "marked", EXTENSION_MARKER), "");
  writeFileSync(join(dir, "marked", "notes.txt"), "x");
  expect(foreignDirectoryProblem(join(dir, "marked"))).toBeNull();
});

test("the filled directory is private: 0700, every file 0600 (worker.js carries the secret), even over a looser one", () => {
  const out = join(scratch(), "meet-assistant-extension");
  mkdirSync(out, { mode: 0o755 });
  chmodSync(out, 0o755);
  writeFileSync(join(out, EXTENSION_MARKER), "");
  writeFileSync(join(out, "worker.js"), "old", { mode: 0o644 });
  fillExtension(fillOpts(syntheticTemplate(), out));
  expect(statSync(out).mode & 0o777).toBe(0o700);
  for (const file of ["worker.js", "manifest.json", "build.json", EXTENSION_MARKER, join("img", "icon-16.png")]) {
    expect(statSync(join(out, file)).mode & 0o777).toBe(0o600);
  }
  expect(statSync(join(out, "img")).mode & 0o077).toBe(0);
});

test("bad values are refused rather than pasted into JavaScript", () => {
  const template = syntheticTemplate();
  const out = join(scratch(), "extension");
  expect(() => fillExtension(fillOpts(template, out, { token: `x"; alert(1); "` }))).toThrow("hex");
  expect(() => fillExtension(fillOpts(template, out, { origin: "http://evil.example" }))).toThrow("origin");
  expect(() => fillExtension(fillOpts(template, out, { buildId: "1.0\"" }))).toThrow("build id");
});

test("templateProblems accepts a good template and names what a broken one lacks", () => {
  expect(templateProblems(syntheticTemplate())).toEqual([]);
  const broken = syntheticTemplate({ "worker.js": "no placeholders", "main.js": `"${P.token}"` });
  const problems = templateProblems(broken).join("\n");
  expect(problems).toContain("worker.js lacks the token placeholder");
  expect(problems).toContain("main.js lacks the link-key placeholder");
  expect(problems).toContain("main.js carries the token placeholder");
  expect(templateProblems(syntheticTemplate({ [MANIFEST_KEY_FILE]: "" })).join("\n")).toContain(`${MANIFEST_KEY_FILE} is missing`);
  const keyed = syntheticTemplate();
  const manifest = JSON.parse(readFileSync(join(keyed, "manifest.json"), "utf8"));
  writeFileSync(join(keyed, "manifest.json"), JSON.stringify({ ...manifest, key: KEY }));
  expect(templateProblems(keyed).join("\n")).toContain("manifest.json carries a key");
  const missing = syntheticTemplate();
  rmSync(join(missing, "img", "icon-16.png"));
  expect(templateProblems(missing).join("\n")).toContain("references img/icon-16.png, which is missing");
});

test("the real template build carries the placeholders and fills into a working extension", async () => {
  const template = join(scratch(), "template");
  await buildTemplate(template);
  expect(templateProblems(template)).toEqual([]);
  const out = join(scratch(), "extension");
  fillExtension(fillOpts(template, out, { includeKey: false }));
  const worker = readFileSync(join(out, "worker.js"), "utf8");
  expect(worker).toContain(SECRET);
  expect(worker).toContain("http://127.0.0.1:27190");
  expect(readFileSync(join(out, "isolated.js"), "utf8")).toContain(linkSecret(SECRET));
  expect(readFileSync(join(out, "isolated.js"), "utf8")).not.toContain(SECRET);
  expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).host_permissions[0]).toBe("http://127.0.0.1:27190/*");
  expect(JSON.parse(readFileSync(join(out, "manifest.json"), "utf8")).key).toBeUndefined();
  // The template carries the fixed key beside the manifest; the fill gives it to the manifest when extension_key asks.
  const realKey = publicKeyOf(readFileSync(join(import.meta.dir, "..", "..", "extension", MANIFEST_KEY_FILE), "utf8"));
  expect(readFileSync(join(template, MANIFEST_KEY_FILE), "utf8")).toBe(readFileSync(join(import.meta.dir, "..", "..", "extension", MANIFEST_KEY_FILE), "utf8"));
  const keyed = join(scratch(), "keyed");
  fillExtension(fillOpts(template, keyed));
  expect(JSON.parse(readFileSync(join(keyed, "manifest.json"), "utf8")).key).toBe(realKey);
}, 60_000);
