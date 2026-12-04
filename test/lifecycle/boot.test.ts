import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../helpers";

// boot.js is plain JavaScript (no types): loaded by path so the type checker treats it as untyped.
const BOOT_SOURCE = join(REPO_ROOT, "boot", "boot.js");

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A release whose main() records how it was started into <data>/ran.jsonl. */
const GOOD_RELEASE = `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
export async function main(argv) {
  const entry = { version: VERSION, argv, script: process.argv[1], home: process.env.MEET_ASSISTANT_HOME,
    configDir: process.env.MEET_ASSISTANT_CONFIG_DIR ?? null, config: process.env.MEET_ASSISTANT_CONFIG ?? null,
    entry: process.env.MEET_ASSISTANT_ENTRY ?? null };
  appendFileSync(join(process.env.MEET_ASSISTANT_HOME, "ran.jsonl"), JSON.stringify(entry) + "\\n");
  return { exitCode: argv[0] === "fail" ? 3 : 0 };
}
`;
/** A release that crashes on start. */
const CRASHING_RELEASE = `throw new Error("boom: this release cannot start");\nexport async function main() { return { exitCode: 0 }; }\n`;

interface Fixture {
  data: string;
  boot: string;
  run(...args: string[]): { code: number; out: string; err: string };
  ran(): { version: string; argv: string[]; script: string; home: string; configDir: string | null; config: string | null; entry: string | null }[];
  current(): string;
  activation(): Record<string, unknown> | null;
  update(): Record<string, unknown> | null;
  log(): string;
}

function release(data: string, version: string, source: string, bun = "1.3.14"): void {
  const dir = join(data, "versions", version);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "meet-assistant.js"), source.replace("VERSION", JSON.stringify(version)));
  writeFileSync(join(dir, "release.json"), JSON.stringify({ version, schemaVersion: 9, indexScheme: "v2", bun }));
}

function fixture(opts: { current: string; releases: Record<string, string>; install?: Record<string, unknown>; activation?: Record<string, unknown> }): Fixture {
  const root = mkdtempSync(join(tmpdir(), "ma-boot-"));
  dirs.push(root);
  const data = join(root, "data");
  mkdirSync(join(data, "state"), { recursive: true });
  for (const [version, source] of Object.entries(opts.releases)) release(data, version, source);
  symlinkSync(join("versions", opts.current), join(data, "current"));
  cpSync(BOOT_SOURCE, join(data, "boot.js"));
  if (opts.install) writeFileSync(join(data, "install.json"), JSON.stringify({ schema: 2, serviceKind: "none", ...opts.install }));
  if (opts.activation) writeFileSync(join(data, "state", "activation.json"), JSON.stringify(opts.activation));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: root,
    // What a user's shell may carry: the launcher must pin its own root over these.
    MEET_ASSISTANT_HOME: join(root, "elsewhere"),
    MEET_ASSISTANT_CONFIG: join(root, "explicit.json"),
    XDG_DATA_HOME: join(root, "xdg"),
  };
  const readJson = (path: string) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null);
  return {
    data,
    boot: join(data, "boot.js"),
    run: (...args) => {
      const proc = Bun.spawnSync([process.execPath, join(data, "boot.js"), ...args], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
      return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
    },
    ran: () => (existsSync(join(data, "ran.jsonl")) ? readFileSync(join(data, "ran.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []),
    current: () => readlinkSync(join(data, "current")),
    activation: () => readJson(join(data, "state", "activation.json")),
    update: () => readJson(join(data, "state", "update.json")),
    log: () => (existsSync(join(data, "logs", "daemon.log")) ? readFileSync(join(data, "logs", "daemon.log"), "utf8") : ""),
  };
}

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

test("a command runs the release in current with its arguments unchanged and the data root pinned", () => {
  const f = fixture({ current: "0.9.0", releases: { "0.9.0": GOOD_RELEASE }, install: { configDir: "/pinned/config" } });
  expect(f.run("list", "--json").code).toBe(0);
  expect(f.run("fail").code).toBe(3);
  const [first] = f.ran();
  // Without a dataRoot in install.json the root is the launcher's own (resolved) directory.
  const root = realpathSync(f.data);
  expect(first).toEqual({
    version: "0.9.0", argv: ["list", "--json"], script: join(root, "boot.js"), home: root, configDir: "/pinned/config", config: join(f.data, "..", "explicit.json"),
    // The bundle's own resolved path: what the daemon spawns its pipeline child with (never `current`, which may move).
    entry: join(root, "versions", "0.9.0", "meet-assistant.js"),
  });
});

test("the daemon ignores an explicit MEET_ASSISTANT_CONFIG; install.json's spelling of the root is kept", () => {
  const f = fixture({ current: "0.9.0", releases: { "0.9.0": GOOD_RELEASE }, install: { configDir: "/pinned/config" } });
  const link = join(f.data, "..", "linked-data");
  symlinkSync(f.data, link);
  writeFileSync(join(f.data, "install.json"), JSON.stringify({ schema: 2, serviceKind: "none", configDir: "/pinned/config", dataRoot: link }));
  expect(f.run("daemon").code).toBe(0);
  expect(f.ran()[0]).toMatchObject({ argv: ["daemon"], home: link, configDir: "/pinned/config", config: null });
});

test("a release that crashes on start is reverted after three attempts and blocked; the old version then runs", () => {
  const f = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": CRASHING_RELEASE },
    activation: { from: "0.9.0", to: "0.9.1", startedAt: new Date().toISOString(), attempts: 0 },
  });
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = f.run("daemon");
    expect(result.code).toBe(1);
    expect(f.activation()?.attempts).toBe(attempt);
    expect(f.current()).toBe("versions/0.9.1");
  }
  expect(f.log()).toContain("cannot load");
  const fourth = f.run("daemon");
  expect(fourth.code).toBe(0);
  expect(f.current()).toBe("versions/0.9.0");
  expect(f.ran().map((r) => r.version)).toEqual(["0.9.0"]);
  expect(f.activation()).toMatchObject({ from: "0.9.0", to: "0.9.1", attempts: 4, revertReason: "0.9.1 did not start (3 attempts)" });
  expect(f.update()).toMatchObject({ blocked: ["0.9.1"] });
  // Not a failed check: the revert is its own note for status and doctor, the last check's state stays as it was.
  expect(f.update()?.state).toBeUndefined();
  expect(f.update()?.error).toBeUndefined();
  expect(f.update()?.lastRevert).toMatchObject({ version: "0.9.1", from: "0.9.0", reason: "0.9.1 did not start (3 attempts)" });
  expect(f.log()).toContain("reverted to 0.9.0 and blocked 0.9.1");
  // Settled: later starts leave it alone.
  expect(f.run("daemon").code).toBe(0);
  expect(f.current()).toBe("versions/0.9.0");
});

test("an activation that has not confirmed within three minutes is reverted on the next start", () => {
  const f = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": GOOD_RELEASE },
    activation: { from: "0.9.0", to: "0.9.1", startedAt: minutesAgo(4), attempts: 1 },
  });
  expect(f.run("daemon").code).toBe(0);
  expect(f.current()).toBe("versions/0.9.0");
  expect(f.activation()?.revertReason).toBe("0.9.1 did not confirm within 3 minutes");
});

test("a confirmed activation, and a CLI command during a pending one, change nothing", () => {
  const confirmed = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": GOOD_RELEASE },
    activation: { from: "0.9.0", to: "0.9.1", startedAt: minutesAgo(10), attempts: 1, confirmedAt: minutesAgo(9) },
  });
  expect(confirmed.run("daemon").code).toBe(0);
  expect(confirmed.current()).toBe("versions/0.9.1");
  expect(confirmed.activation()?.attempts).toBe(1);

  const pending = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": GOOD_RELEASE },
    activation: { from: "0.9.0", to: "0.9.1", startedAt: minutesAgo(10), attempts: 1 },
  });
  expect(pending.run("status").code).toBe(0);
  expect(pending.current()).toBe("versions/0.9.1");
  expect(pending.activation()?.attempts).toBe(1);
});

test("a revert restores the Bun the old version ran on", () => {
  const f = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": CRASHING_RELEASE },
    activation: { from: "0.9.0", to: "0.9.1", startedAt: minutesAgo(5), attempts: 2, fromBun: "bun-1.3.14/bin/bun", toBun: "bun-1.3.15/bin/bun" },
  });
  mkdirSync(join(f.data, "runtime"), { recursive: true });
  symlinkSync("bun-1.3.15/bin/bun", join(f.data, "runtime", "bun"));
  f.run("daemon");
  expect(readlinkSync(join(f.data, "runtime", "bun"))).toBe("bun-1.3.14/bin/bun");
});

test("a MEET_ASSISTANT_BUN link (dev, nix) is never repointed", () => {
  const f = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": CRASHING_RELEASE },
    activation: { from: "0.9.0", to: "0.9.1", startedAt: minutesAgo(5), attempts: 2 },
  });
  mkdirSync(join(f.data, "runtime", "bun-1.3.14", "bin"), { recursive: true });
  writeFileSync(join(f.data, "runtime", "bun-1.3.14", "bin", "bun"), "");
  symlinkSync("/home/u/.nix-profile/bin/bun", join(f.data, "runtime", "bun"));
  f.run("daemon");
  expect(f.current()).toBe("versions/0.9.0");
  expect(readlinkSync(join(f.data, "runtime", "bun"))).toBe("/home/u/.nix-profile/bin/bun");
});

test("rollback runs in the launcher, so it works when current cannot even load", () => {
  const f = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": CRASHING_RELEASE },
    install: { configDir: "/c", version: "0.9.1", previousVersion: "0.9.0" },
  });
  writeFileSync(join(f.data, "state", "update.json"), JSON.stringify({ state: "up_to_date", checkedAt: "2026-09-26T10:00:00.000Z", error: null }));
  const result = f.run("rollback");
  expect(result.code).toBe(0);
  expect(result.out).toContain("Rolled back from 0.9.1 to 0.9.0");
  expect(result.out).toContain("`meet-assistant update --allow-blocked` takes it");
  expect(result.out).toContain("No service is installed");
  expect(f.current()).toBe("versions/0.9.0");
  expect(f.update()?.blocked).toEqual(["0.9.1"]);
  // A rollback is noted as one, never as a failed update check (the check's own state is kept).
  expect(f.update()).toMatchObject({ state: "up_to_date", error: null, lastRollback: { from: "0.9.1", to: "0.9.0" } });
  expect(Date.parse(String((f.update()?.lastRollback as { at: string }).at))).toBeGreaterThan(0);
  expect(f.activation()).toMatchObject({ from: "0.9.1", to: "0.9.0", rollback: true });
  expect(f.activation()?.confirmedAt).toBeString();
  const install = JSON.parse(readFileSync(join(f.data, "install.json"), "utf8"));
  expect(install).toMatchObject({ version: "0.9.0", previousVersion: "0.9.1" });
  // The rolled-back-to version runs, and a later daemon start does not undo the rollback.
  expect(f.run("daemon").code).toBe(0);
  expect(f.current()).toBe("versions/0.9.0");
});

test("rollback picks the newest older version on disk when nothing names one, and refuses when there is none", () => {
  const f = fixture({ current: "0.10.0", releases: { "0.8.0": GOOD_RELEASE, "0.9.2": GOOD_RELEASE, "0.10.0": GOOD_RELEASE, "0.11.0": GOOD_RELEASE } });
  expect(f.run("rollback").code).toBe(0);
  expect(f.current()).toBe("versions/0.9.2");
  expect(f.run("rollback", "--to", "0.8.0").code).toBe(0);
  expect(f.current()).toBe("versions/0.8.0");
  const missing = f.run("rollback", "--to", "0.1.0");
  expect(missing.code).toBe(1);
  expect(missing.out).toContain("0.1.0 is not installed");

  const only = fixture({ current: "0.9.0", releases: { "0.9.0": GOOD_RELEASE } });
  const none = only.run("rollback");
  expect(none.code).toBe(1);
  expect(none.out).toContain("no previous version");
});

test("a missing current release is reported with the fix", () => {
  const f = fixture({ current: "0.9.0", releases: { "0.9.0": GOOD_RELEASE } });
  rmSync(join(f.data, "versions", "0.9.0"), { recursive: true });
  const result = f.run("daemon");
  expect(result.code).toBe(1);
  expect(result.err).toContain("Run ./install.sh");
  expect(f.log()).toContain("not installed completely");
});

test("rollback's restart loads the plist on disk again when launchd runs an older job; systemd re-reads its units", async () => {
  const boot = await import(BOOT_SOURCE);
  const f = fixture({ current: "0.9.0", releases: { "0.9.0": GOOD_RELEASE }, install: { configDir: "/c", serviceKind: "launchd" } });
  const home = join(f.data, "..");
  const agents = join(home, "Library", "LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const plist = join(agents, "com.github.vadimstroganov.meet-assistant.plist");
  writeFileSync(plist, "<plist><dict>\n<key>ProgramArguments</key>\n<array>\n<string>/d/runtime/bun</string>\n<string>/d/boot.js</string>\n<string>daemon</string>\n</array>\n</dict></plist>\n");
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const job = `gui/${uid}/com.github.vadimstroganov.meet-assistant`;
  // A spawnSync stand-in: never the real launchctl or systemctl.
  const fake = (loaded: string[] | null, calls: string[]) => (cmd: string, args: string[]) => {
    calls.push(`${cmd} ${args.join(" ")}`);
    if (args[0] === "print") {
      return loaded === null
        ? { status: 113, stdout: "", stderr: "Could not find service" }
        : { status: 0, stdout: `${job} = {\n\tstate = running\n\targuments = {\n${loaded.map((arg) => `\t\t${arg}`).join("\n")}\n\t}\n}\n`, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  };
  const paths = boot.layout(f.data);
  const out: string[] = [];
  const stale: string[] = [];
  boot.restartService(paths, (line: string) => out.push(line), fake(["/d/runtime/bun", "/old/boot.js", "daemon"], stale), home);
  expect(stale).toEqual([`launchctl print ${job}`, `launchctl bootout ${job}`, `launchctl bootstrap gui/${uid} ${plist}`]);
  expect(out).toEqual(["Service restarted."]);
  const same: string[] = [];
  boot.restartService(paths, () => {}, fake(["/d/runtime/bun", "/d/boot.js", "daemon"], same), home);
  expect(same).toEqual([`launchctl print ${job}`, `launchctl kickstart -k ${job}`]);
  const unloaded: string[] = [];
  boot.restartService(paths, () => {}, fake(null, unloaded), home);
  expect(unloaded.slice(1)).toEqual([`launchctl bootout ${job}`, `launchctl bootstrap gui/${uid} ${plist}`]);

  writeFileSync(join(f.data, "install.json"), JSON.stringify({ schema: 2, serviceKind: "systemd", configDir: "/c" }));
  const systemd: string[] = [];
  boot.restartService(paths, () => {}, fake(null, systemd), home);
  expect(systemd).toEqual(["systemctl --user daemon-reload", "systemctl --user restart meet-assistant.service"]);
});

test("checkActivation and rollbackTarget are pure functions over a data root", async () => {
  const boot = await import(BOOT_SOURCE);
  const f = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": GOOD_RELEASE },
    activation: { from: "0.9.0", to: "0.9.1", startedAt: "2026-09-26T10:00:00.000Z", attempts: 0 },
  });
  const paths = boot.layout(f.data);
  const t0 = Date.parse("2026-09-26T10:00:00.000Z");
  expect(boot.checkActivation(paths, t0 + 10_000)).toEqual({ action: "pending", attempts: 1 });
  expect(boot.checkActivation(paths, t0 + 20_000)).toEqual({ action: "pending", attempts: 2 });
  expect(boot.checkActivation(paths, t0 + boot.MAX_PENDING_MS + 1).action).toBe("reverted");
  expect(boot.currentVersion(paths)).toBe("0.9.0");
  expect(boot.rollbackTarget(paths, "0.9.0", null)).toBeNull();
});

test("rollback after an automatic revert never moves forward into the version that was just reverted", () => {
  const f = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": CRASHING_RELEASE },
    install: { configDir: "/c", version: "0.9.0", previousVersion: null },
    activation: { from: "0.9.0", to: "0.9.1", startedAt: new Date().toISOString(), attempts: 3 },
  });
  expect(f.run("daemon").code).toBe(0);
  expect(f.current()).toBe("versions/0.9.0");
  // What an older release's reconcile wrote on the reverted start: the broken version as "previous".
  writeFileSync(join(f.data, "install.json"), JSON.stringify({ schema: 2, serviceKind: "none", configDir: "/c", version: "0.9.0", previousVersion: "0.9.1" }));
  const result = f.run("rollback");
  expect(result.code).toBe(1);
  expect(result.out).toContain("no previous version");
  expect(f.current()).toBe("versions/0.9.0");
  expect(f.update()?.blocked).toEqual(["0.9.1"]);

  // With an older version on disk, rollback goes back to it, not forward.
  cpSync(join(f.data, "versions", "0.9.0"), join(f.data, "versions", "0.8.0"), { recursive: true });
  expect(f.run("rollback").code).toBe(0);
  expect(f.current()).toBe("versions/0.8.0");
  // An explicit --to may still go anywhere installed (the blocked version included: the user asked, and it is no
  // longer blocked).
  expect(f.run("rollback", "--to", "0.9.1").code).toBe(0);
  expect(f.current()).toBe("versions/0.9.1");
  expect(f.update()?.blocked).toEqual(["0.9.0", "0.8.0"]);
  expect(f.log()).toContain("rollback: 0.9.1 is no longer blocked (chosen with --to)");
});

test("rollback goes back to the version a confirmed update came from, even when an older record still blocks it", () => {
  // The smoke report: 0.9.0 -> 0.9.1, rollback (0.9.1 blocked), `update --allow-blocked` took 0.9.1 again, an older
  // updater confirmed it without unblocking, then an update 0.9.1 -> 0.9.3 was confirmed.
  const f = fixture({
    current: "0.9.3",
    releases: { "0.9.1": GOOD_RELEASE, "0.9.3": GOOD_RELEASE },
    install: { configDir: "/c", version: "0.9.3", previousVersion: "0.9.1" },
    activation: { from: "0.9.1", to: "0.9.3", startedAt: minutesAgo(10), attempts: 1, confirmedAt: minutesAgo(9) },
  });
  writeFileSync(join(f.data, "state", "update.json"), JSON.stringify({ blocked: ["0.9.1"] }));
  const result = f.run("rollback");
  expect(result.code).toBe(0);
  expect(f.current()).toBe("versions/0.9.1");
  expect(f.update()?.blocked).toEqual(["0.9.1", "0.9.3"]);

  // Not so for a rollback record: its `from` is the version the user left on purpose.
  const left = fixture({
    current: "0.9.3",
    releases: { "0.9.1": GOOD_RELEASE, "0.9.3": GOOD_RELEASE },
    install: { configDir: "/c", version: "0.9.3", previousVersion: "0.9.1" },
    activation: { from: "0.9.1", to: "0.9.3", startedAt: minutesAgo(10), attempts: 0, confirmedAt: minutesAgo(10), rollback: true },
  });
  writeFileSync(join(left.data, "state", "update.json"), JSON.stringify({ blocked: ["0.9.1"] }));
  expect(left.run("rollback").code).toBe(1);
  expect(left.current()).toBe("versions/0.9.3");
});

test("a second rollback does not toggle back to the version the first one left", () => {
  const f = fixture({
    current: "0.9.1",
    releases: { "0.9.0": GOOD_RELEASE, "0.9.1": GOOD_RELEASE },
    install: { configDir: "/c", version: "0.9.1", previousVersion: "0.9.0" },
  });
  expect(f.run("rollback").code).toBe(0);
  expect(f.current()).toBe("versions/0.9.0");
  expect(f.activation()).toMatchObject({ from: "0.9.1", to: "0.9.0" });
  const again = f.run("rollback");
  expect(again.code).toBe(1);
  expect(f.current()).toBe("versions/0.9.0");
});
