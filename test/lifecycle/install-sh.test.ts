// install.sh end to end on this machine, offline: a clone with an annotated release tag carrying a real dist/ (built
// from this checkout), MEET_ASSISTANT_BUN pointing at the Bun running the tests, a tmp HOME, no service, no Chrome, no
// MCP, a fake login shell, and a port nobody listens on.

import { afterAll, expect, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readInstallRecord } from "../../src/install/record";
import { resolvePaths } from "../../src/paths";
import { buildDist } from "../../scripts/release";
import { REPO_ROOT } from "../helpers";
import { gitEnv, scratchDir, Upstream } from "./fixtures";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freePort(): number {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = server.port!;
  server.stop(true);
  return port;
}

test("bash syntax: install.sh parses with the system bash (3.2 on macOS)", () => {
  const check = Bun.spawnSync(["/bin/bash", "-n", join(REPO_ROOT, "install.sh")], { stdout: "pipe", stderr: "pipe" });
  expect(check.stderr.toString()).toBe("");
  expect(check.exitCode).toBe(0);
});

// CI containers run tests as root, where install.sh (rightly) refuses to run: there, that refusal is the test.
const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

test.if(asRoot)("install.sh refuses root", () => {
  const home = scratchDir("ma-install-sh-", dirs);
  const run = Bun.spawnSync(["/bin/bash", join(REPO_ROOT, "install.sh"), "--yes"], { env: { ...gitEnv(home) }, stdout: "pipe", stderr: "pipe" });
  expect(run.exitCode).toBe(1);
  expect(run.stderr.toString()).toContain("do not run the installer as root");
});

test.if(!asRoot)("install.sh installs the newest tag's dist offline, and a second run repairs", async () => {
  const home = scratchDir("ma-install-sh-", dirs);
  const upstream = new Upstream(home);
  upstream.release({ version: "0.9.0" }, { taggedAt: new Date(Date.now() - 72 * 3600_000) });
  cpSync(join(REPO_ROOT, "install.sh"), join(upstream.dir, "install.sh"));
  await buildDist({ root: REPO_ROOT, outDir: join(upstream.dir, "dist"), version: "0.9.1", log: () => {} });
  upstream.git("add", "-A");
  upstream.git("commit", "-q", "-m", "Release v0.9.1");
  Bun.spawnSync(["git", "-c", "tag.gpgsign=false", "tag", "-a", "v0.9.1", "-m", "Meet Assistant 0.9.1"], { cwd: upstream.dir, env: gitEnv(home) });
  // A later, untagged commit must not be what gets installed.
  writeFileSync(join(upstream.dir, "README.md"), "work in progress\n");
  upstream.git("commit", "-q", "-am", "wip");

  const shell = join(home, "fake-login-shell");
  writeFileSync(shell, "#!/bin/sh\nprintf '__MEET_ASSISTANT_ENV_START__\\nPATH=/usr/bin:/bin\\n\\n__MEET_ASSISTANT_ENV_END__\\n'\n");
  chmodSync(shell, 0o755);
  const env = {
    ...gitEnv(home),
    SHELL: shell,
    MEET_ASSISTANT_BUN: process.execPath,
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
  };
  const port = freePort();
  const run = () => Bun.spawnSync(["/bin/bash", join(upstream.dir, "install.sh"), "--yes", "--no-service", "--skip-chrome", "--no-mcp", "--no-verify", "--no-path", "--port", String(port)], {
    cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const first = run();
  const out = first.stdout.toString();
  expect(first.stderr.toString()).toBe("");
  expect(first.exitCode).toBe(0);
  expect(out).toContain("Installing Meet Assistant 0.9.1 into");
  expect(out).toContain("Meet Assistant 0.9.1 is installed");

  const paths = resolvePaths(env, home);
  expect(readlinkSync(paths.runtimeBun)).toBe(process.execPath);
  expect(readlinkSync(paths.currentLink)).toBe("versions/0.9.1");
  expect(JSON.parse(readFileSync(join(paths.versionsDir, "0.9.1", "source.json"), "utf8"))).toEqual({
    channel: "stable", ref: "v0.9.1", commit: upstream.git("rev-parse", "v0.9.1^{commit}"),
  });
  const record = readInstallRecord(paths.installJson);
  expect(record.kind === "ok" && record.record).toMatchObject({ version: "0.9.1", port, serviceKind: "none", source: realpathSync(upstream.dir) });
  expect(existsSync(join(paths.defaultExtensionDir, "build.json"))).toBe(true);

  // The installed command runs through the shim, boot.js and current.
  const help = Bun.spawnSync([paths.shimPath, "help"], { env, stdout: "pipe", stderr: "pipe" });
  expect(help.exitCode).toBe(0);
  expect(help.stdout.toString()).toContain("meet-assistant <command>");

  const secret = readFileSync(paths.secretFile, "utf8");
  const second = run();
  expect(second.exitCode).toBe(0);
  expect(second.stdout.toString()).toContain("0.9.1 is already unpacked.");
  expect(readFileSync(paths.secretFile, "utf8")).toBe(secret);

  // A newer tag the user rolled back from (blocked in update.json): a repair keeps the installed version and says how
  // to take the blocked one anyway.
  const releaseJson = join(upstream.dir, "dist", "release.json");
  writeFileSync(releaseJson, JSON.stringify({ ...JSON.parse(readFileSync(releaseJson, "utf8")), version: "0.9.2" }, null, 2));
  upstream.git("commit", "-q", "-am", "Release v0.9.2");
  Bun.spawnSync(["git", "-c", "tag.gpgsign=false", "tag", "-a", "v0.9.2", "-m", "Meet Assistant 0.9.2"], { cwd: upstream.dir, env: gitEnv(home) });
  mkdirSync(paths.stateDir, { recursive: true });
  writeFileSync(join(paths.stateDir, "update.json"), JSON.stringify({ state: "up_to_date", blocked: ["0.9.2"], lastRollback: { from: "0.9.2", to: "0.9.1", at: new Date().toISOString() } }, null, 2));
  const kept = run();
  const keptOut = kept.stdout.toString();
  expect(kept.stderr.toString()).toBe("");
  expect(kept.exitCode).toBe(0);
  expect(keptOut).toContain("Meet Assistant 0.9.2 is blocked on this machine");
  expect(keptOut).toContain("./install.sh --allow-blocked installs it anyway");
  expect(keptOut).toContain("Keeping the installed Meet Assistant 0.9.1");
  expect(keptOut).toContain("Meet Assistant 0.9.1 is installed");
  expect(readlinkSync(paths.currentLink)).toBe("versions/0.9.1");
  expect(existsSync(join(paths.versionsDir, "0.9.2"))).toBe(false);
  // Taken on request: installed, and no longer blocked.
  const taken = Bun.spawnSync(["/bin/bash", join(upstream.dir, "install.sh"), "--yes", "--no-service", "--skip-chrome", "--no-mcp", "--no-verify", "--no-path", "--port", String(port), "--allow-blocked"], {
    cwd: home, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  expect(taken.stderr.toString()).toBe("");
  expect(taken.exitCode).toBe(0);
  expect(taken.stdout.toString()).toContain("Installing Meet Assistant 0.9.2 into");
  expect(readlinkSync(paths.currentLink)).toBe("versions/0.9.2");
  expect(JSON.parse(readFileSync(join(paths.stateDir, "update.json"), "utf8"))).toMatchObject({ blocked: [], lastRollback: null });

  // Since then a newer release was installed (by an update): this clone's older tag is refused, and install.sh has not
  // repointed runtime/bun on the way (the newer release keeps the Bun it was activated with).
  const newer = join(paths.versionsDir, "0.9.5");
  cpSync(join(paths.versionsDir, "0.9.1"), newer, { recursive: true });
  writeFileSync(join(newer, "release.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(newer, "release.json"), "utf8")), version: "0.9.5" }));
  rmSync(paths.currentLink);
  symlinkSync("versions/0.9.5", paths.currentLink);
  rmSync(paths.runtimeBun);
  symlinkSync("bun-1.3.99/bin/bun", paths.runtimeBun);
  const third = run();
  expect(third.exitCode).toBe(1);
  expect(third.stderr.toString()).toContain("Meet Assistant 0.9.5 is installed, newer than this 0.9.2");
  expect(readlinkSync(paths.runtimeBun)).toBe("bun-1.3.99/bin/bun");
  expect(readlinkSync(paths.currentLink)).toBe("versions/0.9.5");
}, 180_000);

test("musl is detected from ldd's output even though musl's ldd exits non-zero (pipefail)", () => {
  const home = scratchDir("ma-install-sh-", dirs);
  const fakeLdd = (text: string, code: number) => {
    writeFileSync(join(home, "ldd"), `#!/bin/sh\necho '${text}' >&2\nexit ${code}\n`);
    chmodSync(join(home, "ldd"), 0o755);
  };
  const detect = () => Bun.spawnSync(["/bin/bash", "-c", `set -euo pipefail; eval "$(sed -n '/^is_musl() {/,/^}/p' '${join(REPO_ROOT, "install.sh")}')"; if is_musl; then echo musl; else echo glibc; fi`], {
    env: { PATH: `${home}:/usr/bin:/bin` }, stdout: "pipe", stderr: "pipe",
  }).stdout.toString().trim();
  if (existsSync("/etc/alpine-release")) return; // Alpine answers before ldd is asked
  fakeLdd("musl libc (x86_64)\nVersion 1.2.5", 1);
  expect(detect()).toBe("musl");
  fakeLdd("ldd (GNU libc) 2.41", 0);
  expect(detect()).toBe("glibc");
});

test("install.sh picks the newest tag that is not blocked, and keeps the installed version when the newest one is", () => {
  const home = scratchDir("ma-install-sh-", dirs);
  const functions = ["version_sort", "in_list", "blocked_versions", "pick_release"]
    .map((name) => `eval "$(sed -n '/^${name}() {/,/^}$/p' '${join(REPO_ROOT, "install.sh")}')"`).join("\n");
  const bash = (script: string, ...args: string[]) => {
    const proc = Bun.spawnSync(["/bin/bash", "-c", `set -euo pipefail\n${functions}\n${script}`, "bash", ...args], { env: { PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe" });
    expect(proc.stderr.toString()).toBe("");
    expect(proc.exitCode).toBe(0);
    return proc.stdout.toString().trim();
  };
  const pick = (tags: string[], blocked: string[], current: string, allow = false) =>
    bash(`pick_release "$1" "$2" "$3" "$4"`, tags.join("\n"), blocked.join("\n"), current, allow ? "1" : "0");
  const tags = ["0.9.0", "0.9.1", "0.9.3"];
  expect(pick(tags, [], "0.9.1")).toBe("0.9.3 install");
  // The smoke report: rolled back from 0.9.3 to 0.9.1, then ./install.sh again: 0.9.1 is kept and repaired.
  expect(pick(tags, ["0.9.3"], "0.9.1")).toBe("0.9.1 repair");
  expect(pick(tags, ["0.9.3"], "0.9.1", true)).toBe("0.9.3 install");
  // A newer tag that is not blocked is still an update; a fresh install takes the newest one that is not blocked.
  expect(pick(["0.9.0", "0.9.1", "0.9.2", "0.9.3"], ["0.9.3"], "0.9.1")).toBe("0.9.2 install");
  expect(pick(tags, ["0.9.3"], "")).toBe("0.9.1 install");
  // Already on the blocked version (installed before this check): a repair of it, never a downgrade.
  expect(pick(tags, ["0.9.3"], "0.9.3")).toBe("0.9.3 repair");
  expect(pick(tags, ["0.9.0", "0.9.1", "0.9.3"], "")).toBe("");
  // A clone older than the installed version is left to the installer (it refuses the downgrade).
  expect(pick(tags, [], "0.9.5")).toBe("0.9.3 install");
  // A version that only contains a blocked one's digits is not blocked.
  expect(pick(["0.9.1", "0.9.13"], ["0.9.1"], "")).toBe("0.9.13 install");

  // update.json as the product writes it (pretty JSON, other fields around the list).
  const file = join(home, "update.json");
  writeFileSync(file, JSON.stringify({ state: "up_to_date", error: "blocked for now", blocked: ["0.9.3", "0.10.0"], lastRollback: { from: "0.9.3", to: "0.9.1", at: "x" } }, null, 2));
  expect(bash(`blocked_versions "$1"`, file)).toBe("0.9.3\n0.10.0");
  writeFileSync(file, JSON.stringify({ blocked: [] }));
  expect(bash(`blocked_versions "$1"`, file)).toBe("");
  expect(bash(`blocked_versions "$1"`, join(home, "missing.json"))).toBe("");
});

test.if(!asRoot)("install.sh refuses a clone without release tags and a bad channel; --help explains", () => {
  const home = scratchDir("ma-install-sh-", dirs);
  const upstream = new Upstream(home);
  cpSync(join(REPO_ROOT, "install.sh"), join(upstream.dir, "install.sh"));
  const env = { ...gitEnv(home), MEET_ASSISTANT_BUN: process.execPath };
  const noTags = Bun.spawnSync(["/bin/bash", join(upstream.dir, "install.sh"), "--yes"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  expect(noTags.exitCode).toBe(1);
  expect(noTags.stderr.toString()).toContain("no release tag");
  const help = Bun.spawnSync(["/bin/bash", join(upstream.dir, "install.sh"), "--help"], { env, stdout: "pipe" });
  expect(help.stdout.toString()).toContain("Usage: ./install.sh");
  const bad = Bun.spawnSync(["/bin/bash", join(upstream.dir, "install.sh"), "--channel", "nightly"], { env, stdout: "pipe", stderr: "pipe" });
  expect(bad.stderr.toString()).toContain("--channel must be stable or main");
});
