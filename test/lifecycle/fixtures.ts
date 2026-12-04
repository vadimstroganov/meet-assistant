// Shared fixtures for the lifecycle tests: a release repository with annotated tags (a real git repository in a tmp
// directory, no network), a data root laid out like an install, and fake release bundles.

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../../src/config";
import { resolvePaths, type Paths } from "../../src/paths";
import { testConfig } from "../helpers";

/** git with no user or system configuration: the owner's url rewrites, hooks and signing never apply. */
export function gitEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Release Bot",
    GIT_AUTHOR_EMAIL: "bot@example.invalid",
    GIT_COMMITTER_NAME: "Release Bot",
    GIT_COMMITTER_EMAIL: "bot@example.invalid",
    ...extra,
  };
}

export function runGit(cwd: string, home: string, args: string[], extra: Record<string, string> = {}): string {
  const proc = Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd, env: gitEnv(home, extra), stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${proc.stderr.toString()}`);
  return proc.stdout.toString().trim();
}

/**
 * A bundle that answers `__selftest` (ok or failing) and exports main() for boot.js. Like the real selftest, it copies
 * `--source-db` into `--db` (VACUUM INTO) when given one.
 */
export function fakeBundle(selftest: "ok" | "fail" = "ok"): string {
  const report = selftest === "ok"
    ? { ok: true, checks: [{ name: "database", ok: true, detail: "fine" }] }
    : { ok: false, checks: [{ name: "database", ok: false, detail: "migration 10 failed on real data" }] };
  return `import { Database } from "bun:sqlite";
const argv = process.argv.slice(2);
if (argv[0] === "__selftest") {
  const flag = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : null);
  if (flag("--source-db") !== null) {
    const source = new Database(flag("--source-db"), { readwrite: true, create: false });
    source.run("VACUUM INTO ?", [flag("--db")]);
    source.close();
  }
  console.log(${JSON.stringify(JSON.stringify(report))});
  process.exit(${selftest === "ok" ? 0 : 1});
}
export async function main() { return { exitCode: 0 }; }
`;
}

export interface ReleaseSpec {
  version: string;
  indexScheme?: string;
  bun?: string;
  schemaVersion?: number;
  selftest?: "ok" | "fail";
}

export function writeRelease(dir: string, spec: ReleaseSpec): void {
  mkdirSync(join(dir, "extension"), { recursive: true });
  writeFileSync(join(dir, "meet-assistant.js"), fakeBundle(spec.selftest));
  writeFileSync(join(dir, "release.json"), JSON.stringify({
    version: spec.version, schemaVersion: spec.schemaVersion ?? 9, indexScheme: spec.indexScheme ?? "v2", bun: spec.bun ?? "1.3.14",
  }));
}

export class Upstream {
  readonly dir: string;
  constructor(readonly home: string) {
    this.dir = join(home, "upstream");
    mkdirSync(this.dir, { recursive: true });
    runGit(this.dir, home, ["init", "-q", "-b", "master"]);
    writeFileSync(join(this.dir, "README.md"), "meet-assistant\n");
    this.git("add", "-A");
    this.git("commit", "-q", "-m", "initial");
  }

  git(...args: string[]): string {
    return runGit(this.dir, this.home, args);
  }

  /** Commits a release's dist/ on the current branch and tags it (annotated unless lightweight), dated `taggedAt`. */
  release(spec: ReleaseSpec, opts: { taggedAt?: Date; lightweight?: boolean; branch?: string } = {}): string {
    if (opts.branch) this.git("checkout", "-q", "-B", opts.branch);
    rmSync(join(this.dir, "dist"), { recursive: true, force: true });
    writeRelease(join(this.dir, "dist"), spec);
    this.git("add", "-A");
    this.git("commit", "-q", "--allow-empty", "-m", `Release v${spec.version}`);
    const date = `${Math.floor((opts.taggedAt ?? new Date(Date.now() - 48 * 3600_000)).getTime() / 1000)} +0000`;
    const tagArgs = opts.lightweight ? ["tag", `v${spec.version}`] : ["tag", "-a", `v${spec.version}`, "-m", `Meet Assistant ${spec.version}`];
    runGit(this.dir, this.home, tagArgs, { GIT_COMMITTER_DATE: date });
    if (opts.branch) this.git("checkout", "-q", "master");
    return this.git("rev-parse", "HEAD");
  }
}

export interface DataRoot {
  home: string;
  paths: Paths;
  env: Record<string, string>;
  config: Config;
}

/** A data root with version `current` active (versions/<v> + current link) and, optionally, a bare mirror of `upstream`. */
export function dataRoot(home: string, current: ReleaseSpec, upstream?: Upstream, over: Partial<Config> = {}): DataRoot {
  const env = { MEET_ASSISTANT_HOME: join(home, "data"), MEET_ASSISTANT_CONFIG_DIR: join(home, "config") };
  const paths = resolvePaths(env, home);
  mkdirSync(paths.stateDir, { recursive: true });
  writeRelease(join(paths.versionsDir, current.version), current);
  symlinkSync(join("versions", current.version), paths.currentLink);
  if (upstream) {
    runGit(home, home, ["clone", "-q", "--bare", upstream.dir, paths.repoGit]);
    runGit(home, home, ["--git-dir", paths.repoGit, "update-ref", "refs/remotes/origin/master", "refs/heads/master"]);
  }
  const config = testConfig({ dbPath: join(paths.dataRoot, "calls.db"), autoUpdateDelayHours: 12, ...over });
  return { home, paths, env: gitEnv(home), config };
}

export function scratchDir(prefix: string, dirs: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
