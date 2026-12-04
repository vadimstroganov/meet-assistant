import { afterAll, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CURRENT_SCHEMA_VERSION } from "../../src/db";
import { INDEX_SCHEME } from "../../src/core/vectors";
import { templateProblems } from "../../src/install/extension-fill";
import { compareVersions, parseReleaseInfo, pinnedBunVersion, readReleaseInfo } from "../../src/install/release-info";
import {
  BUILD_ROOT_PLACEHOLDER, buildDist, bumpManifest, bumpPackageJson, parseReleaseArgs, readSourceConstants, releaseChangelog, runRelease,
  verifyBundle,
} from "../../scripts/release";
import { REPO_ROOT } from "../helpers";

// An entry that runs CLI commands but does not route __selftest (src/cli/main.ts does): a release refuses its bundle.
const NO_SELFTEST_ENTRY = `import { runCli } from "./src/cli/registry";
process.exit(await runCli(process.argv.slice(2)));
`;

const dirs: string[] = [];
const scratch = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "ma-release-"));
  dirs.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("the schema version and the index scheme are read from their one-line literals in source", () => {
  expect(readSourceConstants(REPO_ROOT)).toEqual({ schemaVersion: CURRENT_SCHEMA_VERSION, indexScheme: INDEX_SCHEME });
});

test("the extension manifest gets the new version and version_name with its formatting kept", () => {
  const text = '{\n  "manifest_version": 3,\n  "version": "0.9.0",\n  "version_name": "0.9.0",\n  "name": "Meet Assistant"\n}\n';
  expect(bumpManifest(text, "0.9.2")).toBe(text.replaceAll("0.9.0", "0.9.2"));
  expect(() => bumpManifest("{}", "0.9.2")).toThrow("no version field");
});

test("package.json gets the new version with its formatting kept", () => {
  const text = '{\n  "name": "meet-assistant",\n  "version": "0.9.0",\n  "type": "module"\n}\n';
  expect(bumpPackageJson(text, "0.9.1")).toBe(text.replace("0.9.0", "0.9.1"));
});

test("the changelog's [Unreleased] entries move under the release heading, an empty [Unreleased] stays on top", () => {
  const text = "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- a bug\n\n## [0.9.0] - 2026-09-01\n\n- first\n";
  const next = releaseChangelog(text, "0.9.1", "2026-10-01");
  expect(next).toBe("# Changelog\n\n## [Unreleased]\n\n## [0.9.1] - 2026-10-01\n\n### Fixed\n\n- a bug\n\n## [0.9.0] - 2026-09-01\n\n- first\n");
  expect(() => releaseChangelog("# Changelog\n\n## [Unreleased]\n\n## [0.9.0] - x\n- a\n", "0.9.1", "d")).toThrow("nothing to release");
  expect(() => releaseChangelog(text, "0.9.0", "d")).toThrow("already has a section");
  expect(() => releaseChangelog("# Changelog\n", "0.9.1", "d")).toThrow("no ## [Unreleased]");
});

test("release arguments: a release needs X.Y.Z; --no-commit takes any version and --out", () => {
  expect(parseReleaseArgs(["0.9.1"])).toEqual({ version: "0.9.1", commit: true, outDir: null });
  expect(parseReleaseArgs(["v0.9.1"]).version).toBe("0.9.1");
  expect(parseReleaseArgs(["--no-commit"])).toEqual({ version: null, commit: false, outDir: null });
  expect(parseReleaseArgs(["--no-commit", "0.9.1-main.abc1234", "--out", "/tmp/x"]).outDir).toBe("/tmp/x");
  expect(() => parseReleaseArgs([])).toThrow("usage");
  expect(() => parseReleaseArgs(["0.9.1-rc.1"])).toThrow("X.Y.Z");
  expect(() => parseReleaseArgs(["0.9.1", "--out", "/tmp/x"])).toThrow("--out");
  expect(() => parseReleaseArgs(["--frobnicate"])).toThrow("unknown option");
});

test("release.json parsing, version ordering and the pinned Bun", () => {
  const info = parseReleaseInfo('{"version":"0.9.1","schemaVersion":9,"indexScheme":"v2","bun":"1.3.14"}');
  expect(info).toEqual({ version: "0.9.1", schemaVersion: 9, indexScheme: "v2", bun: "1.3.14" });
  expect(() => parseReleaseInfo('{"version":"x","schemaVersion":9,"indexScheme":"v2","bun":"1.3.14"}')).toThrow("version");
  expect(() => parseReleaseInfo('{"version":"0.9.1","schemaVersion":9,"indexScheme":"v2","bun":">=1.3"}')).toThrow("bun");
  expect(() => parseReleaseInfo("nope")).toThrow("not JSON");
  expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
  expect(compareVersions("0.9.1-main.abc", "0.9.1")).toBeLessThan(0);
  expect(compareVersions("1.0.0", "1.0.0")).toBe(0);
  expect(pinnedBunVersion(">=1.3.14")).toBe("1.3.14");
  expect(pinnedBunVersion("1.3.14")).toBe("1.3.14");
  expect(() => pinnedBunVersion(undefined)).toThrow("names no version");
});

test("buildDist makes a standalone release: one bundle, prompts, a valid template, boot.js, release.json", async () => {
  const out = join(scratch(), "dist");
  const info = await buildDist({ root: REPO_ROOT, outDir: out, version: "0.9.1-test.1", log: () => {} });
  expect(info).toEqual({ version: "0.9.1-test.1", schemaVersion: CURRENT_SCHEMA_VERSION, indexScheme: INDEX_SCHEME, bun: pinnedBunVersion((JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")) as { engines: { bun: string } }).engines.bun) });
  expect(readReleaseInfo(out)).toEqual(info);
  expect(readdirSync(out).sort()).toEqual(["boot.js", "extension", "meet-assistant.js", "prompts", "release.json"]);
  expect(existsSync(join(out, "prompts", "summary.md"))).toBe(true);
  expect(templateProblems(join(out, "extension"))).toEqual([]);
  // The fixed key ships beside the keyless manifest, for the fill.
  expect(readFileSync(join(out, "extension", "manifest-key.json"), "utf8")).toBe(readFileSync(join(REPO_ROOT, "extension", "manifest-key.json"), "utf8"));
  expect(JSON.parse(readFileSync(join(out, "extension", "manifest.json"), "utf8")).key).toBeUndefined();
  expect(readFileSync(join(out, "boot.js"), "utf8")).toBe(readFileSync(join(REPO_ROOT, "boot", "boot.js"), "utf8"));
  const bundle = readFileSync(join(out, "meet-assistant.js"), "utf8");
  expect(bundle).not.toContain(REPO_ROOT);
  expect(bundle).toContain(BUILD_ROOT_PLACEHOLDER);
  expect(existsSync(`${out}.partial`)).toBe(false);
  verifyBundle(out);

  // The bundle carries the release's version and exports main() for boot.js; boot.js runs it from a data root.
  const data = join(scratch(), "data");
  mkdirSync(join(data, "versions"), { recursive: true });
  cpSync(out, join(data, "versions", "0.9.1-test.1"), { recursive: true });
  cpSync(join(out, "boot.js"), join(data, "boot.js"));
  symlinkSync("versions/0.9.1-test.1", join(data, "current"));
  const home = scratch();
  const env = { PATH: process.env.PATH ?? "", HOME: home, MEET_ASSISTANT_CONFIG_DIR: join(home, "config"), HTTPS_PROXY: "http://127.0.0.1:9" };
  const run = Bun.spawnSync([process.execPath, join(data, "boot.js"), "help"], { cwd: home, env, stdout: "pipe", stderr: "pipe" });
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toContain("meet-assistant <command>");
  const version = Bun.spawnSync([process.execPath, "-e", `const m = await import(${JSON.stringify(join(data, "current", "meet-assistant.js"))}); console.log(typeof m.main)`], { cwd: home, env, stdout: "pipe" });
  expect(version.stdout.toString().trim()).toBe("function");
}, 120_000);

test("a release commits package.json, the extension manifest, CHANGELOG.md and dist, and never tags", async () => {
  // The next patch after the repository's own version, so the rehearsal always changes every versioned file.
  const [major, minor, patch] = (JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")).version as string).split(".").map(Number);
  const next = `${major}.${minor}.${patch! + 1}`;
  const root = scratch();
  for (const dir of ["src", "extension", "prompts", "boot", "scripts"]) cpSync(join(REPO_ROOT, dir), join(root, dir), { recursive: true });
  writeFileSync(join(root, "no-selftest-entry.ts"), NO_SELFTEST_ENTRY);
  for (const file of ["package.json", "tsconfig.json"]) cpSync(join(REPO_ROOT, file), join(root, file));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n- something new\n\n## [0.9.0] - 2026-09-01\n\n- first\n");
  writeFileSync(join(root, ".gitignore"), "node_modules\n");
  const git = (...args: string[]) => {
    const run = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "user.name=Release Test", "-c", "user.email=release@example.invalid", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
    if (run.exitCode !== 0) throw new Error(run.stderr.toString());
    return run.stdout.toString().trim();
  };
  git("init", "-q", "-b", "master");
  git("config", "core.hooksPath", "/dev/null");
  git("config", "commit.gpgsign", "false");
  git("config", "user.name", "Release Test");
  git("config", "user.email", "release@example.invalid");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  // Built on any Bun but the pinned one, a release is refused before anything changes.
  await expect(runRelease([next], root, { bunVersion: "1.0.0" })).rejects.toThrow("but package.json pins Bun");
  expect(git("status", "--porcelain")).toBe("");
  // A bundle that cannot run its selftest fails the release, and the tree is put back as it was.
  await expect(runRelease([next], root, { entry: join(root, "no-selftest-entry.ts") })).rejects.toThrow("does not route __selftest");
  expect(git("status", "--porcelain")).toBe("");
  const logs: string[] = [];
  const original = console.log;
  console.log = (...parts: unknown[]) => { logs.push(parts.join(" ")); };
  try {
    await runRelease([next], root);
  } finally {
    console.log = original;
  }
  expect(git("log", "-1", "--format=%s")).toBe(`Release v${next}`);
  expect(git("tag", "--list")).toBe("");
  expect(git("status", "--porcelain")).toBe("");
  expect(git("show", "--name-only", "--format=", "HEAD").split("\n")).toEqual(expect.arrayContaining(["package.json", "extension/manifest.json", "CHANGELOG.md", "dist/release.json", "dist/meet-assistant.js", "dist/boot.js"]));
  expect(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version).toBe(next);
  const manifest = JSON.parse(readFileSync(join(root, "extension", "manifest.json"), "utf8"));
  expect([manifest.version, manifest.version_name]).toEqual([next, next]);
  expect(readFileSync(join(root, "CHANGELOG.md"), "utf8")).toContain(`## [Unreleased]\n\n## [${next}] - `);
  expect(readReleaseInfo(join(root, "dist"))?.version).toBe(next);
  const printed = logs.join("\n");
  expect(printed).toContain(`git tag -a v${next}`);
  expect(printed).toContain(`git push origin v${next}`);
  await expect(runRelease([next], root)).rejects.toThrow("already has a section");
}, 180_000);

test("verifyBundle fails a bundle that does not route __selftest, or whose selftest fails", () => {
  const dist = scratch();
  const bundle = (selftest: string) => writeFileSync(join(dist, "meet-assistant.js"), `const command = process.argv[2];
if (command === "help") { console.log("usage: meet-assistant <command>"); process.exit(0); }
${selftest}
console.error("unknown command: " + command);
process.exit(1);
`);
  bundle("");
  expect(() => verifyBundle(dist)).toThrow("does not route __selftest");
  bundle(`if (command === "__selftest") { console.log(JSON.stringify({ ok: false, checks: [{ name: "database", ok: false, detail: "broken" }] })); process.exit(1); }`);
  expect(() => verifyBundle(dist)).toThrow("fails its selftest");
  bundle(`if (command === "__selftest") { console.log(JSON.stringify({ ok: true, checks: [] })); process.exit(0); }`);
  expect(() => verifyBundle(dist)).not.toThrow();
});
