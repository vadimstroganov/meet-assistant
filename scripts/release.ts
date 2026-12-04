#!/usr/bin/env bun
// Builds the release artifact, `dist/` (docs/design-v2.md §3). User machines never run `bun install` or a build: a
// release tag carries the built files, and installs and updates extract them with `git archive <tag> dist`.
//
//   bun run release <X.Y.Z>                  the release: bumps package.json and the extension manifest, turns
//                                            CHANGELOG's [Unreleased] into [X.Y.Z], builds dist/, and commits them.
//                                            Never tags or pushes: it prints the commands for the maintainer. It must
//                                            run on the exact Bun package.json pins (release.json pins that Bun for
//                                            every install, and CI rebuilds the tag on it to prove dist/ reproducible).
//   bun run release --no-commit [<version>]  a build only (development, CI's reproducibility check, `install.sh
//                                            --channel main`); the version defaults to package.json's.
//   --out <dir>                              build somewhere other than <repo>/dist (with --no-commit).
//
// dist/ holds:
//   meet-assistant.js   one Bun bundle (target bun) of src/cli/main.ts: every entry, every dependency (libflacjs, the
//                       MCP SDK, zod) inside; it runs from any directory with no node_modules next to it
//   prompts/            the shipped prompts (appRoot() finds them next to the bundle)
//   extension/          the extension TEMPLATE (scripts/build-extension.ts --template), with extension/manifest-key.json
//                       beside its keyless manifest: the fill adds the key when config extension_key asks for it
//   boot.js             the stable launcher the installer copies to <data>/boot.js
//   release.json        {version, schemaVersion, indexScheme, bun}

import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { templateProblems } from "../src/install/extension-fill";
import { BOOT_FILE, BUNDLE_FILE, isVersion, pinnedBunVersion, RELEASE_FILE, type ReleaseInfo } from "../src/install/release-info";
import { buildTemplate } from "./build-extension";

export const REPO_ROOT = resolve(import.meta.dir, "..");
/** What the build machine's checkout path becomes inside the bundle. */
export const BUILD_ROOT_PLACEHOLDER = "/meet-assistant-build";

const SCHEMA_RE = /\bCURRENT_SCHEMA_VERSION\s*(?::\s*number\s*)?=\s*(\d+)/;
const INDEX_SCHEME_RE = /\bexport const INDEX_SCHEME\s*=\s*"([^"]+)"/;

/** The schema version and index scheme, read from source (both are one-line literals by contract). */
export function readSourceConstants(root: string): { schemaVersion: number; indexScheme: string } {
  const db = readFileSync(join(root, "src", "db", "index.ts"), "utf8");
  const vectors = readFileSync(join(root, "src", "core", "vectors.ts"), "utf8");
  const schema = SCHEMA_RE.exec(db);
  const scheme = INDEX_SCHEME_RE.exec(vectors);
  if (schema === null) throw new Error("src/db/index.ts: no CURRENT_SCHEMA_VERSION literal");
  if (scheme === null) throw new Error("src/core/vectors.ts: no INDEX_SCHEME literal");
  return { schemaVersion: Number(schema[1]), indexScheme: scheme[1]! };
}

/** package.json with its version replaced, the formatting kept. */
export function bumpPackageJson(text: string, version: string): string {
  const next = text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`);
  if (next === text && !text.includes(`"version": "${version}"`)) throw new Error("package.json has no version field");
  return next;
}

/** The extension manifest template with its version and version_name replaced, the formatting kept. */
export function bumpManifest(text: string, version: string): string {
  const next = text.replace(/("version"\s*:\s*")[^"]*(")/, `$1${version}$2`).replace(/("version_name"\s*:\s*")[^"]*(")/, `$1${version}$2`);
  if (!/"version"\s*:/.test(text)) throw new Error("extension/manifest.json has no version field");
  return next;
}

/**
 * CHANGELOG.md with the [Unreleased] section's entries moved under `## [X.Y.Z] - <date>`, and an empty [Unreleased]
 * left on top. Refuses an empty [Unreleased] (nothing to release) and a version that already has a section.
 */
export function releaseChangelog(text: string, version: string, date: string): string {
  const lines = text.split("\n");
  const start = lines.findIndex((line) => line.trim() === "## [Unreleased]");
  if (start === -1) throw new Error("CHANGELOG.md has no ## [Unreleased] section");
  if (lines.some((line) => line.startsWith(`## [${version}]`))) throw new Error(`CHANGELOG.md already has a section for ${version}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## ["));
  const body = end === -1 ? rest : rest.slice(0, end);
  if (body.join("\n").trim() === "") throw new Error("CHANGELOG.md [Unreleased] is empty: nothing to release");
  return [...lines.slice(0, start + 1), "", `## [${version}] - ${date}`, ...lines.slice(start + 1)].join("\n");
}

/** A Bun plugin that serves package.json with `version` replaced, so the bundle's VERSION is the release's. */
function versionPlugin(root: string, version: string): Bun.BunPlugin {
  const packagePath = join(root, "package.json");
  return {
    name: "meet-assistant-version",
    setup(build) {
      build.onLoad({ filter: /package\.json$/ }, (args) => {
        const pkg = JSON.parse(readFileSync(args.path, "utf8")) as Record<string, unknown>;
        if (resolve(args.path) === packagePath) pkg.version = version;
        return { contents: JSON.stringify(pkg), loader: "json" };
      });
    },
  };
}

export interface BuildOptions {
  root: string;
  outDir: string;
  version: string;
  /** The source commit (builds from a checkout); a tagged release leaves it out. */
  commit?: string;
  log?: (line: string) => void;
  /** The bundle entry (tests); src/cli/main.ts by default. */
  entry?: string;
}

/** Builds dist/ into `outDir` (replaced as a whole: built beside it, then renamed into place). */
export async function buildDist(o: BuildOptions): Promise<ReleaseInfo> {
  const log = o.log ?? ((line: string) => console.log(line));
  if (!isVersion(o.version)) throw new Error(`"${o.version}" is not a version (X.Y.Z or X.Y.Z-label)`);
  const pkg = JSON.parse(readFileSync(join(o.root, "package.json"), "utf8")) as { engines?: { bun?: string } };
  const constants = readSourceConstants(o.root);
  const staging = `${o.outDir}.partial`;
  rmSync(staging, { recursive: true, force: true });
  mkdirSync(staging, { recursive: true });

  const bundled = await Bun.build({
    entrypoints: [o.entry ?? join(o.root, "src", "cli", "main.ts")],
    outdir: staging,
    target: "bun",
    format: "esm",
    minify: false,
    naming: BUNDLE_FILE,
    plugins: [versionPlugin(o.root, o.version)],
  });
  if (!bundled.success) throw new AggregateError(bundled.logs, "bundle failed");
  const outputs = readdirSync(staging);
  if (outputs.length !== 1 || outputs[0] !== BUNDLE_FILE) throw new Error(`the bundle must be one file, got ${outputs.join(", ")}`);
  // Bun inlines CommonJS `__dirname` as the build machine's absolute path (libflacjs has one, unused by its asm.js
  // build). The same release must come out byte-identical on any machine (CI rebuilds and diffs it), and must not
  // carry the maintainer's home directory: the checkout's path becomes a fixed neutral one.
  const bundlePath = join(staging, BUNDLE_FILE);
  const text = readFileSync(bundlePath, "utf8").replaceAll(resolve(o.root), BUILD_ROOT_PLACEHOLDER);
  writeFileSync(bundlePath, text, { mode: 0o755 });
  log(`bundle      ${BUNDLE_FILE}`);

  cpSync(join(o.root, "prompts"), join(staging, "prompts"), { recursive: true });
  log("prompts     prompts/");
  // The template build copies extension/manifest-key.json beside the manifest; templateProblems fails a release
  // without it (installs could not give the extension its fixed id).
  await buildTemplate(join(staging, "extension"));
  const problems = templateProblems(join(staging, "extension"));
  if (problems.length > 0) throw new Error(`extension template: ${problems.join("; ")}`);
  log("extension   extension/ (template)");
  cpSync(join(o.root, "boot", "boot.js"), join(staging, BOOT_FILE));
  log(`launcher    ${BOOT_FILE}`);

  const info: ReleaseInfo = {
    version: o.version,
    schemaVersion: constants.schemaVersion,
    indexScheme: constants.indexScheme,
    bun: pinnedBunVersion(pkg.engines?.bun),
    ...(o.commit === undefined ? {} : { commit: o.commit }),
  };
  writeFileSync(join(staging, RELEASE_FILE), `${JSON.stringify(info, null, 2)}\n`);
  log(`release     ${JSON.stringify(info)}`);

  rmSync(o.outDir, { recursive: true, force: true });
  renameSync(staging, o.outDir);
  return info;
}

/**
 * Runs `<bun> <dist>/meet-assistant.js help` from an unrelated directory with an empty home (the bundle must stand
 * alone), then its `__selftest`, which every update of an installed copy runs before switching: a bundle that does not
 * route it (src/cli/main.ts) could never be updated to, so it fails the release.
 */
export function verifyBundle(outDir: string): void {
  const scratch = mkdtempSync(join(tmpdir(), "meet-assistant-release-check-"));
  try {
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: scratch,
      MEET_ASSISTANT_HOME: join(scratch, "data"),
      MEET_ASSISTANT_CONFIG_DIR: join(scratch, "config"),
    };
    const run = Bun.spawnSync([process.execPath, join(outDir, BUNDLE_FILE), "help"], { cwd: scratch, env, stdout: "pipe", stderr: "pipe" });
    const out = run.stdout.toString();
    if (run.exitCode !== 0 || !out.includes("meet-assistant <command>")) {
      throw new Error(`the bundle does not run from another directory (exit ${run.exitCode}): ${run.stderr.toString().trim()}`);
    }
    // The same selftest an update runs before it switches (an empty database here).
    const selftest = Bun.spawnSync([process.execPath, join(outDir, BUNDLE_FILE), "__selftest", "--db", join(scratch, "selftest.db"), "--data", env.MEET_ASSISTANT_HOME], {
      cwd: scratch, env: { ...env, HTTPS_PROXY: "http://127.0.0.1:9", HTTP_PROXY: "http://127.0.0.1:9" }, stdout: "pipe", stderr: "pipe",
    });
    const stderr = selftest.stderr.toString();
    if (stderr.includes("unknown command: __selftest")) {
      throw new Error("the bundle does not route __selftest (src/cli/main.ts): installed copies could never verify, so never apply, this release");
    }
    if (selftest.exitCode !== 0) {
      throw new Error(`the bundle fails its selftest: ${selftest.stdout.toString().trim() || stderr.trim()}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function git(root: string, args: string[]): { code: number; out: string; err: string } {
  const run = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, out: run.stdout.toString().trim(), err: run.stderr.toString().trim() };
}

function mustGit(root: string, args: string[]): string {
  const result = git(root, args);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.err || `exit ${result.code}`}`);
  return result.out;
}

export interface ReleaseArgs {
  version: string | null;
  commit: boolean;
  outDir: string | null;
}

export function parseReleaseArgs(argv: readonly string[]): ReleaseArgs {
  let version: string | null = null;
  let commit = true;
  let outDir: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--no-commit") commit = false;
    else if (arg === "--out") {
      const value = argv[++i];
      if (value === undefined) throw new Error("--out needs a directory");
      outDir = resolve(value);
    } else if (arg.startsWith("--")) throw new Error(`unknown option ${arg}`);
    else if (version === null) version = arg.replace(/^v/, "");
    else throw new Error(`unexpected argument ${arg}`);
  }
  if (commit && version === null) throw new Error("usage: bun run release <X.Y.Z> | bun run release --no-commit [<version>] [--out <dir>]");
  if (commit && outDir !== null) throw new Error("--out is for --no-commit builds; a release commits <repo>/dist");
  if (commit && version !== null && !/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`a release version is X.Y.Z, got ${version}`);
  return { version, commit, outDir };
}

export interface RunReleaseOptions {
  /** The Bun building the release (default: this one); a release refuses any other than the pinned one. */
  bunVersion?: string;
  /** The bundle entry (tests); src/cli/main.ts by default. */
  entry?: string;
}

export async function runRelease(argv: readonly string[], root = REPO_ROOT, opts: RunReleaseOptions = {}): Promise<void> {
  const args = parseReleaseArgs(argv);
  const pkgText = readFileSync(join(root, "package.json"), "utf8");
  const pkg = JSON.parse(pkgText) as { version: string; engines?: { bun?: string } };
  const current = pkg.version;
  const version = args.version ?? current;
  const outDir = args.outDir ?? join(root, "dist");
  const building = opts.bunVersion ?? Bun.version;
  const pinned = pinnedBunVersion(pkg.engines?.bun);
  const bunMismatch = building === pinned ? null : `this is Bun ${building}, but package.json pins Bun ${pinned} (release.json names it for every install)`;

  if (!args.commit) {
    if (bunMismatch !== null) console.warn(`warning: ${bunMismatch}; the build may differ from a release build`);
    await buildDist({ root, outDir, version, ...(opts.entry === undefined ? {} : { entry: opts.entry }) });
    verifyBundle(outDir);
    console.log(`\nbuilt ${version} into ${outDir} (not committed)`);
    return;
  }

  if (bunMismatch !== null) throw new Error(`${bunMismatch}: run the release with Bun ${pinned}`);
  const tag = `v${version}`;
  if (git(root, ["status", "--porcelain"]).out !== "") throw new Error("the working tree has changes: commit or stash them first");
  if (git(root, ["rev-parse", "-q", "--verify", `refs/tags/${tag}`]).code === 0) throw new Error(`tag ${tag} already exists (tags are never moved: pick the next version)`);
  const branch = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]).out;
  if (branch !== "master") console.warn(`warning: releasing from ${branch}, not master; the updater accepts only tags reachable from master`);

  const date = new Date().toISOString().slice(0, 10);
  const changelogText = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const changelog = releaseChangelog(changelogText, version, date);
  const manifestPath = join(root, "extension", "manifest.json");
  const manifestText = readFileSync(manifestPath, "utf8");
  writeFileSync(join(root, "package.json"), bumpPackageJson(pkgText, version));
  writeFileSync(join(root, "CHANGELOG.md"), changelog);
  writeFileSync(manifestPath, bumpManifest(manifestText, version)); // what chrome://extensions shows
  try {
    await buildDist({ root, outDir, version, ...(opts.entry === undefined ? {} : { entry: opts.entry }) });
    verifyBundle(outDir);
    if (!existsSync(join(outDir, BUNDLE_FILE))) throw new Error("dist was not built");
  } catch (error) {
    // The tree was clean before: put it back as it was, so the next attempt starts from the same place.
    writeFileSync(join(root, "package.json"), pkgText);
    writeFileSync(join(root, "CHANGELOG.md"), changelogText);
    writeFileSync(manifestPath, manifestText);
    rmSync(outDir, { recursive: true, force: true });
    if (git(root, ["cat-file", "-e", "HEAD:dist"]).code === 0) git(root, ["checkout", "-q", "HEAD", "--", "dist"]);
    throw error;
  }

  mustGit(root, ["add", "--", "package.json", "CHANGELOG.md", "extension/manifest.json", "dist"]);
  mustGit(root, ["commit", "-m", `Release ${tag}`]);
  const sha = mustGit(root, ["rev-parse", "HEAD"]);
  console.log(`
Committed the release ${tag} as ${sha.slice(0, 12)}. Nothing was tagged or pushed. Next, by hand:

  git push origin master                       # then wait until the pipeline for ${sha.slice(0, 12)} is green
  git tag -a ${tag} -m "Meet Assistant ${version}" ${sha}
  git push origin ${tag}

Installed copies apply the tag automatically once it is older than auto_update_delay_hours (default 12).`);
}

if (import.meta.main) {
  try {
    await runRelease(process.argv.slice(2));
  } catch (error) {
    if (error instanceof AggregateError) for (const log of error.errors) console.error(log);
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
