import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  classifyGitError, hardenedGitEnv, httpsUrlFor, maskCredentials, parseRemoteTags, tokenHeader, userSshCommand,
} from "../../src/install/git";
import { readSourceInfo } from "../../src/install/release-info";
import {
  activateRelease, checkForUpdate, fetchUrl, prepareRelease, pruneVersions, recordCheck, type CheckOutcome, type UpdaterEnv,
} from "../../src/install/update";
import { patchUpdateState, readActivation, readUpdateState } from "../../src/install/update-state";
import { runProcess, type Run } from "../../src/platform/process";
import { dataRoot, scratchDir, Upstream, type DataRoot } from "./fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const NOW = new Date();
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3600_000);

function updater(root: DataRoot, over: Partial<UpdaterEnv> = {}): UpdaterEnv & { logs: string[] } {
  const logs: string[] = [];
  return {
    paths: root.paths,
    config: root.config,
    run: runProcess,
    env: root.env,
    now: () => NOW,
    log: (line) => logs.push(line),
    currentVersion: "0.9.0",
    install: null,
    logs,
    ...over,
  };
}

const bunFor = async () => process.execPath;

function setup(releases: (upstream: Upstream) => void, over = {}): { upstream: Upstream; root: DataRoot } {
  const home = scratchDir("ma-update-", dirs);
  const upstream = new Upstream(home);
  releases(upstream);
  const root = dataRoot(home, { version: "0.9.0" }, upstream, over);
  return { upstream, root };
}

test("no newer tag: up to date, and nothing is fetched", async () => {
  const { root } = setup((u) => u.release({ version: "0.9.0" }));
  const outcome = await checkForUpdate(updater(root), { manual: false });
  expect(outcome).toEqual({ kind: "up_to_date" });
});

test("a newer annotated tag past the delay is prepared (extracted, selftested) and activated", async () => {
  const { root, upstream } = setup((u) => {
    u.release({ version: "0.9.0" });
    u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(13) });
  });
  const u = updater(root);
  const outcome = await checkForUpdate(u, { manual: false });
  expect(outcome.kind).toBe("available");
  if (outcome.kind !== "available") return;
  expect(outcome.auto).toBe(true);
  expect(outcome.candidate).toMatchObject({ version: "0.9.1", tag: "v0.9.1", indexChange: false });
  expect(outcome.candidate.commit).toBe(upstream.git("rev-parse", "v0.9.1^{commit}"));

  const prepared = await prepareRelease(u, outcome.candidate, { bunFor });
  expect(prepared).toEqual({ ok: true, dir: join(root.paths.versionsDir, "0.9.1") });
  expect(readdirSync(root.paths.versionsDir).sort()).toEqual(["0.9.0", "0.9.1"]);
  expect(readSourceInfo(join(root.paths.versionsDir, "0.9.1"))).toEqual({ channel: "stable", ref: "v0.9.1", commit: outcome.candidate.commit });
  // Prepared once: a second prepare keeps it as it is.
  expect(await prepareRelease(u, outcome.candidate, { bunFor: async () => { throw new Error("not needed"); } })).toMatchObject({ ok: true });

  const activated = activateRelease({ paths: root.paths, config: root.config, install: null, now: () => NOW, log: () => {} }, "0.9.1");
  expect(activated.ok).toBe(true);
  expect(readlinkSync(root.paths.currentLink)).toBe("versions/0.9.1");
  expect(readActivation(root.paths.stateDir)).toMatchObject({ from: "0.9.0", to: "0.9.1", attempts: 0 });
  expect(activateRelease({ paths: root.paths, config: root.config, install: null, now: () => NOW, log: () => {} }, "0.9.1")).toEqual({ ok: false, error: "0.9.1 is already active" });
});

test("a tag younger than auto_update_delay_hours waits (an older eligible one applies meanwhile); update by hand takes the newest", async () => {
  const { root } = setup((u) => {
    u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(30) });
    u.release({ version: "0.9.2" }, { taggedAt: hoursAgo(1) });
  });
  const auto = await checkForUpdate(updater(root), { manual: false });
  expect(auto).toMatchObject({ kind: "available", auto: true, newest: "0.9.2", candidate: { version: "0.9.1" } });

  const onlyNew = setup((u) => u.release({ version: "0.9.2" }, { taggedAt: hoursAgo(1) }));
  const waiting = await checkForUpdate(updater(onlyNew.root), { manual: false });
  expect(waiting).toMatchObject({ kind: "available", auto: false, candidate: { version: "0.9.2" } });
  if (waiting.kind === "available") expect(waiting.note).toContain("applied automatically after");
  const manual = await checkForUpdate(updater(onlyNew.root), { manual: true });
  expect(manual).toMatchObject({ kind: "available", candidate: { version: "0.9.2" } });
});

test("blocked versions are skipped unless explicitly allowed", async () => {
  const { root } = setup((u) => u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20) }));
  patchUpdateState(root.paths.stateDir, { blocked: ["0.9.1"] });
  expect(await checkForUpdate(updater(root), { manual: false })).toEqual({ kind: "up_to_date" });
  expect(await checkForUpdate(updater(root), { manual: true })).toEqual({ kind: "up_to_date" });
  expect((await checkForUpdate(updater(root), { manual: true, allowBlocked: true })).kind).toBe("available");
});

test("a release that changes the search-index scheme is never applied automatically", async () => {
  const { root } = setup((u) => u.release({ version: "0.9.1", indexScheme: "v3" }, { taggedAt: hoursAgo(20) }));
  const auto = await checkForUpdate(updater(root), { manual: false });
  expect(auto.kind).toBe("needs_manual");
  if (auto.kind === "needs_manual") expect(auto.reason).toContain("rebuilds the search index");
  const manual = await checkForUpdate(updater(root), { manual: true });
  expect(manual).toMatchObject({ kind: "available", candidate: { version: "0.9.1", indexChange: true } });
  const button = await checkForUpdate(updater(root), { manual: true, skipIndexChange: true });
  expect(button).toMatchObject({ kind: "needs_manual", candidate: { version: "0.9.1" } });
  expect(recordCheck(root.paths.stateDir, button, NOW, true)).toMatchObject({ state: "needs_manual", available: "0.9.1" });
  const state = recordCheck(root.paths.stateDir, auto, NOW, true);
  expect(state).toMatchObject({ state: "needs_manual", available: "0.9.1" });
});

test.each([1, 20])("a manual check without index changes selects the plain release tagged %s hours ago", async (hours) => {
  const { root } = setup((u) => {
    u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(hours) });
    u.release({ version: "0.9.2", indexScheme: "v3" });
    u.release({ version: "0.9.3", indexScheme: "v3" });
  });
  expect(await checkForUpdate(updater(root), { manual: true, skipIndexChange: true }))
    .toMatchObject({ kind: "available", auto: false, candidate: { version: "0.9.1", indexChange: false } });
});

test("lightweight tags and tags off master are refused", async () => {
  const { root } = setup((u) => {
    u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20), lightweight: true });
    u.release({ version: "0.9.2" }, { taggedAt: hoursAgo(20), branch: "experiment" });
  });
  const u = updater(root);
  const outcome = await checkForUpdate(u, { manual: true });
  expect(outcome.kind).toBe("failed");
  if (outcome.kind === "failed") expect(outcome.error).toContain("no usable release tag");
  expect(u.logs.join("\n")).toContain("v0.9.1 is not an annotated tag");
  expect(u.logs.join("\n")).toContain("v0.9.2 is not on master");
});

test("a moved tag does not break the next fetch (tags are fetched with --force)", async () => {
  const { root, upstream } = setup((u) => u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20) }));
  const first = await checkForUpdate(updater(root), { manual: false });
  expect(first.kind).toBe("available");
  upstream.git("tag", "-d", "v0.9.1");
  const moved = upstream.release({ version: "0.9.1" }, { taggedAt: hoursAgo(19) });
  const second = await checkForUpdate(updater(root), { manual: false });
  expect(second.kind).toBe("available");
  if (second.kind === "available") expect(second.candidate.commit).toBe(moved);
});

test("a failing selftest leaves nothing behind and says why", async () => {
  const { root } = setup((u) => u.release({ version: "0.9.1", selftest: "fail" }, { taggedAt: hoursAgo(20) }));
  const u = updater(root);
  const outcome = await checkForUpdate(u, { manual: false });
  if (outcome.kind !== "available") throw new Error(`expected available, got ${outcome.kind}`);
  const prepared = await prepareRelease(u, outcome.candidate, { bunFor });
  expect(prepared.ok).toBe(false);
  if (!prepared.ok) expect(prepared.error).toContain("database: migration 10 failed on real data");
  expect(readdirSync(root.paths.versionsDir)).toEqual(["0.9.0"]);
  expect(readdirSync(root.paths.stateDir).filter((name) => name.startsWith("selftest-"))).toEqual([]);
});

test("the selftest child makes a VACUUM INTO copy of the real database itself (the caller never blocks on it); the copy is removed", async () => {
  const { root } = setup((u) => u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20) }));
  const db = new Database(root.config.dbPath);
  db.run("CREATE TABLE calls (id TEXT)");
  db.run("INSERT INTO calls VALUES ('c1')");
  db.close();
  const copyPath = join(root.paths.stateDir, "selftest-0.9.1.db");
  const seen: string[][] = [];
  const spy: Run = async (cmd, opts) => {
    if (cmd[2] !== "__selftest") return runProcess(cmd, opts);
    seen.push([...cmd]);
    // Nothing copied in this process: the child does it.
    expect(existsSync(copyPath)).toBe(false);
    expect(opts?.env?.HTTPS_PROXY).toBe("http://127.0.0.1:9");
    const result = await runProcess(cmd, opts);
    const copy = new Database(copyPath, { readonly: true });
    expect((copy.query("SELECT COUNT(*) AS n FROM calls").get() as { n: number }).n).toBe(1);
    copy.close();
    return result;
  };
  const u = updater(root, { run: spy });
  const outcome = await checkForUpdate(u, { manual: false });
  if (outcome.kind !== "available") throw new Error("expected available");
  expect((await prepareRelease(u, outcome.candidate, { bunFor })).ok).toBe(true);
  expect(seen).toHaveLength(1);
  expect(seen[0]!.slice(2)).toEqual(["__selftest", "--source-db", root.config.dbPath, "--db", copyPath, "--data", root.paths.dataRoot]);
  expect(existsSync(copyPath)).toBe(false);
});

test("the user's ssh identity is read inside repo.git: an includeIf keyed on the release remote applies", async () => {
  const { root, upstream } = setup((u) => u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20) }));
  const work = join(root.home, "work.gitconfig");
  writeFileSync(work, "[core]\n\tsshCommand = ssh -i ~/.ssh/work_key\n");
  const global = join(root.home, "global.gitconfig");
  writeFileSync(global, `[includeIf "hasconfig:remote.*.url:${upstream.dir}/**"]\n\tpath = ${work}\n`);
  Bun.spawnSync(["git", "--git-dir", root.paths.repoGit, "config", "remote.origin.url", `${upstream.dir}/.git`], { env: root.env });
  const env = { ...root.env, GIT_CONFIG_GLOBAL: global };
  // Outside the repository git does not see it (the old lookup); inside it does.
  expect(Bun.spawnSync(["git", "config", "--get", "core.sshCommand"], { env, cwd: root.home }).stdout.toString().trim()).toBe("");
  expect(await userSshCommand({ run: runProcess, gitDir: root.paths.repoGit, env, token: null })).toBe("ssh -i ~/.ssh/work_key");
  const calls: { cmd: string[]; env: Record<string, string | undefined> }[] = [];
  const spy: Run = async (cmd, opts) => {
    calls.push({ cmd: [...cmd], env: opts?.env ?? {} });
    return runProcess(cmd, opts);
  };
  expect((await checkForUpdate(updater(root, { run: spy, env }), { manual: false })).kind).toBe("available");
  const lsRemote = calls.find((call) => call.cmd.includes("ls-remote"))!;
  expect(lsRemote.env.GIT_SSH_COMMAND).toBe("ssh -i ~/.ssh/work_key -o BatchMode=yes -o ConnectTimeout=15");
});

test("a repository the daemon cannot read is an error with the fix; offline stays silent for 3 days", async () => {
  const { root } = setup((u) => u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20) }));
  Bun.spawnSync(["git", "--git-dir", root.paths.repoGit, "config", "remote.origin.url", join(root.home, "gone")], { env: root.env });
  const failed = await checkForUpdate(updater(root), { manual: false });
  expect(failed.kind).toBe("failed");

  const offline: CheckOutcome = { kind: "failed", failure: "offline", error: "Could not resolve host: gitlab.example" };
  patchUpdateState(root.paths.stateDir, { lastSuccessAt: hoursAgo(24).toISOString(), state: "up_to_date" });
  expect(recordCheck(root.paths.stateDir, offline, NOW, true)).toMatchObject({ state: "up_to_date" });
  patchUpdateState(root.paths.stateDir, { lastSuccessAt: hoursAgo(80).toISOString() });
  expect(recordCheck(root.paths.stateDir, offline, NOW, true)).toMatchObject({ state: "offline", error: offline.error });
  const auth: CheckOutcome = { kind: "failed", failure: "auth", error: "git ls-remote: Permission denied (publickey)" };
  const recorded = recordCheck(root.paths.stateDir, auth, NOW, true);
  expect(recorded.state).toBe("error");
  expect(recorded.error).toContain("update_token");
  // What a colleague can do without the maintainer: a personal access token; a deploy token is the alternative.
  expect(recorded.error).toContain("create an access token that can read the repository and run");
  expect(recorded.error).toContain("`meet-assistant config set update_token <token>`");
  expect(recorded.error).toContain("`<username>:<token>`");
});

test("recordCheck keeps blocked versions boot.js wrote and reports auto_update off", () => {
  const home = scratchDir("ma-update-", dirs);
  const root = dataRoot(home, { version: "0.9.0" });
  patchUpdateState(root.paths.stateDir, { blocked: ["0.9.3"] });
  const available: CheckOutcome = {
    kind: "available", auto: true, note: null, newest: "0.9.4",
    candidate: { version: "0.9.4", tag: "v0.9.4", commit: "c", taggedAt: 0, indexChange: false, release: { version: "0.9.4", schemaVersion: 9, indexScheme: "v2", bun: "1.3.14" } },
  };
  expect(recordCheck(root.paths.stateDir, available, NOW, false)).toMatchObject({ state: "available", available: "0.9.4", blocked: ["0.9.3"], error: "auto_update is off: run `meet-assistant update`" });
  expect(readUpdateState(root.paths.stateDir).blocked).toEqual(["0.9.3"]);
});

test("activation snapshots the database when the schema grows, and refuses without room for it", () => {
  const home = scratchDir("ma-update-", dirs);
  const root = dataRoot(home, { version: "0.9.0" });
  mkdirSync(join(root.paths.versionsDir, "0.9.1"), { recursive: true });
  writeFileSync(join(root.paths.versionsDir, "0.9.1", "meet-assistant.js"), "");
  writeFileSync(join(root.paths.versionsDir, "0.9.1", "release.json"), JSON.stringify({ version: "0.9.1", schemaVersion: 10, indexScheme: "v2", bun: "1.3.14" }));
  const db = new Database(root.config.dbPath);
  db.run("PRAGMA user_version = 9");
  db.run("CREATE TABLE calls (id TEXT)");
  db.close();
  const deps = { paths: root.paths, config: root.config, install: null, now: () => NOW, log: () => {} };
  const refused = activateRelease({ ...deps, freeBytes: () => 1_000_000 }, "0.9.1");
  expect(refused.ok).toBe(false);
  if (!refused.ok) expect(refused.error).toContain("not enough free disk");
  expect(readlinkSync(root.paths.currentLink)).toBe("versions/0.9.0");

  const done = activateRelease({ ...deps, freeBytes: () => 100e9 }, "0.9.1");
  expect(done.ok).toBe(true);
  if (!done.ok) return;
  expect(done.activation.snapshot).toStartWith(join(root.paths.backupsDir, "calls-0.9.0-to-0.9.1-"));
  const copy = new Database(done.activation.snapshot!, { readonly: true });
  expect((copy.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(9);
  copy.close();
});

test("activation flips runtime/bun to the pinned Bun and records the old one; an override is left alone", () => {
  const home = scratchDir("ma-update-", dirs);
  const root = dataRoot(home, { version: "0.9.0" });
  mkdirSync(join(root.paths.versionsDir, "0.9.1"), { recursive: true });
  writeFileSync(join(root.paths.versionsDir, "0.9.1", "meet-assistant.js"), "");
  writeFileSync(join(root.paths.versionsDir, "0.9.1", "release.json"), JSON.stringify({ version: "0.9.1", schemaVersion: 9, indexScheme: "v2", bun: "1.3.15" }));
  mkdirSync(join(root.paths.runtimeDir, "bun-1.3.14", "bin"), { recursive: true });
  symlinkSync("bun-1.3.14/bin/bun", root.paths.runtimeBun);
  const deps = { paths: root.paths, config: root.config, install: null, now: () => NOW, log: () => {} };
  const missing = activateRelease(deps, "0.9.1");
  expect(missing).toEqual({ ok: false, error: "Bun 1.3.15 for 0.9.1 is not installed" });
  mkdirSync(join(root.paths.runtimeDir, "bun-1.3.15", "bin"), { recursive: true });
  writeFileSync(join(root.paths.runtimeDir, "bun-1.3.15", "bin", "bun"), "");
  const done = activateRelease(deps, "0.9.1");
  expect(done.ok).toBe(true);
  expect(readlinkSync(root.paths.runtimeBun)).toBe("bun-1.3.15/bin/bun");
  expect(readActivation(root.paths.stateDir)).toMatchObject({ fromBun: "bun-1.3.14/bin/bun", toBun: "bun-1.3.15/bin/bun" });
});

test("pruning keeps the named versions and the Buns they pin", () => {
  const home = scratchDir("ma-update-", dirs);
  const root = dataRoot(home, { version: "0.9.0" });
  for (const [version, bun] of [["0.8.0", "1.3.10"], ["0.9.1", "1.3.14"], ["0.9.2", "1.3.15"]] as const) {
    mkdirSync(join(root.paths.versionsDir, version), { recursive: true });
    writeFileSync(join(root.paths.versionsDir, version, "release.json"), JSON.stringify({ version, schemaVersion: 9, indexScheme: "v2", bun }));
  }
  mkdirSync(join(root.paths.versionsDir, "0.9.3.partial"), { recursive: true });
  for (const bun of ["1.3.10", "1.3.14", "1.3.15"]) mkdirSync(join(root.paths.runtimeDir, `bun-${bun}`, "bin"), { recursive: true });
  symlinkSync("bun-1.3.15/bin/bun", root.paths.runtimeBun);
  pruneVersions(root.paths, ["0.9.2", "0.9.1"], () => {});
  expect(readdirSync(root.paths.versionsDir).sort()).toEqual(["0.9.1", "0.9.2"]);
  expect(readdirSync(root.paths.runtimeDir).sort()).toEqual(["bun", "bun-1.3.14", "bun-1.3.15"]);
});

// ---- git hardening -----------------------------------------------------------------------------------------------------

test("background git never prompts, keeps the user's ssh command and carries the token outside argv", () => {
  const env = hardenedGitEnv({ PATH: "/usr/bin" }, "ssh -i ~/.ssh/work", "gitlab+deploy-token-7:s3cret");
  expect(env).toMatchObject({
    GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "", SSH_ASKPASS_REQUIRE: "never", GCM_INTERACTIVE: "never",
    GIT_SSH_COMMAND: "ssh -i ~/.ssh/work -o BatchMode=yes -o ConnectTimeout=15",
    GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader",
  });
  expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${Buffer.from("gitlab+deploy-token-7:s3cret").toString("base64")}`);
  expect(hardenedGitEnv({ GIT_SSH_COMMAND: "ssh -F cfg" }, null).GIT_SSH_COMMAND).toBe("ssh -F cfg -o BatchMode=yes -o ConnectTimeout=15");
  expect(hardenedGitEnv({}, null).GIT_SSH_COMMAND).toBe("ssh -o BatchMode=yes -o ConnectTimeout=15");
  expect(hardenedGitEnv({}, null).GIT_CONFIG_COUNT).toBeUndefined();
  expect(tokenHeader("glpat-abc")).toBe(`Authorization: Basic ${Buffer.from("oauth2:glpat-abc").toString("base64")}`);
});

test("with a token, a user's insteadOf rule that sends HTTPS back to ssh does not take the address", () => {
  const home = scratchDir("ma-insteadof-", dirs);
  writeFileSync(join(home, ".gitconfig"), '[url "git@gitlab.example.com:"]\n\tinsteadOf = https://gitlab.example.com/\n');
  const url = "https://gitlab.example.com/team/meet-assistant.git";
  const base = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
  const resolved = (env: Record<string, string | undefined>) =>
    Bun.spawnSync(["git", "ls-remote", "--get-url", url], { env, cwd: home }).stdout.toString().trim(); // no network
  expect(resolved(hardenedGitEnv(base, null))).toBe("git@gitlab.example.com:team/meet-assistant.git"); // the rule applies
  expect(resolved(hardenedGitEnv(base, null, "glpat-abc", url))).toBe(url); // the token's HTTPS address stays
});

test("with a token, fetches go to the HTTPS form of an ssh remote", () => {
  expect(httpsUrlFor("git@gitlab.example:Example.Team/meet-assistant.git")).toBe("https://gitlab.example/Example.Team/meet-assistant.git");
  expect(httpsUrlFor("ssh://git@gitlab.example:2222/group/repo.git")).toBe("https://gitlab.example/group/repo.git");
  expect(httpsUrlFor("https://gitlab.example/group/repo.git")).toBe("https://gitlab.example/group/repo.git");
  expect(httpsUrlFor("/local/clone")).toBeNull();
  expect(fetchUrl("git@host:g/r.git", null)).toBe("git@host:g/r.git");
  expect(fetchUrl("git@host:g/r.git", "tok")).toBe("https://host/g/r.git");
  expect(fetchUrl("/local/clone", "tok")).toBe("/local/clone");
});

test("git failures are classified; credentials never reach logs", () => {
  const r = (stderr: string, timedOut = false) => ({ code: 128, stdout: "", stderr, ...(timedOut ? { timedOut } : {}) });
  expect(classifyGitError(r("ssh: Could not resolve hostname gitlab.example: nodename nor servname provided"))).toBe("offline");
  expect(classifyGitError(r("fatal: unable to access 'https://x/': Failed to connect to x port 443"))).toBe("offline");
  expect(classifyGitError(r("", true))).toBe("offline");
  expect(classifyGitError(r("git@gitlab.example: Permission denied (publickey).\nfatal: Could not read from remote repository."))).toBe("auth");
  expect(classifyGitError(r("remote: HTTP Basic: Access denied"))).toBe("auth");
  expect(classifyGitError(r("fatal: 'x' does not appear to be a git repository"))).toBe("error");
  expect(maskCredentials("fatal: unable to access 'https://oauth2:glpat-xyz@gitlab.example/r.git/'")).toBe("fatal: unable to access 'https://***@gitlab.example/r.git/'");
  expect(parseRemoteTags(`${"a".repeat(40)}\trefs/tags/v0.9.1\n${"b".repeat(40)}\trefs/tags/v1.0.0\n`)).toEqual([{ sha: "a".repeat(40), tag: "v0.9.1" }, { sha: "b".repeat(40), tag: "v1.0.0" }]);
});

test("the check runs git with the hardened environment and never passes the token in argv", async () => {
  const { root } = setup((u) => u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20) }));
  const calls: { cmd: string[]; env: Record<string, string | undefined> }[] = [];
  const spy: Run = async (cmd, opts) => {
    calls.push({ cmd: [...cmd], env: opts?.env ?? {} });
    return runProcess(cmd, opts);
  };
  await checkForUpdate(updater(root, { run: spy, config: { ...root.config, updateToken: "tok-123" } }), { manual: false });
  const lsRemote = calls.find((call) => call.cmd.includes("ls-remote"))!;
  expect(lsRemote.env.GIT_TERMINAL_PROMPT).toBe("0");
  expect(lsRemote.env.GIT_CONFIG_VALUE_0).toContain("Authorization: Basic");
  for (const call of calls) expect(call.cmd.join(" ")).not.toContain("tok-123");
  expect(readFileSync(join(root.paths.repoGit, "config"), "utf8")).not.toContain("tok-123");
});
