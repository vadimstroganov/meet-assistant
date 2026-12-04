import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeRollbackCommand } from "../../src/cli/commands/rollback";
import { makeUpdateCommand } from "../../src/cli/commands/update";
import { parseArgs } from "../../src/cli/args";
import { writeInstallRecord, type InstallRecord } from "../../src/install/record";
import { patchUpdateState, readActivation, readUpdateState } from "../../src/install/update-state";
import { cliDeps, fakeDaemon, seams, spyRun } from "./cli-helpers";
import { dataRoot, scratchDir, Upstream } from "./fixtures";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SECRET = "ef".repeat(32);
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);

function setup(serviceKind: InstallRecord["serviceKind"] = "none") {
  const home = scratchDir("ma-update-cli-", dirs);
  const upstream = new Upstream(home);
  upstream.release({ version: "0.9.0" }, { taggedAt: hoursAgo(100) });
  upstream.release({ version: "0.9.1" }, { taggedAt: hoursAgo(1) });
  const root = dataRoot(home, { version: "0.9.0" }, upstream);
  const env = { ...root.env, MEET_ASSISTANT_HOME: root.paths.dataRoot, MEET_ASSISTANT_CONFIG_DIR: root.paths.configDir };
  mkdirSync(root.paths.configDir, { recursive: true });
  writeFileSync(root.paths.configFile, JSON.stringify({ port: 27555 }));
  writeFileSync(root.paths.secretFile, SECRET);
  writeFileSync(root.paths.bootJs, "// launcher");
  writeInstallRecord(root.paths.installJson, {
    schema: 2, product: "meet-assistant", dataRoot: root.paths.dataRoot, configDir: root.paths.configDir, version: "0.9.0",
    previousVersion: null, channel: "stable", source: upstream.dir, port: 27555, extensionDir: root.paths.defaultExtensionDir,
    serviceKind, shimPath: join(home, "bin", "meet-assistant"), bunOverride: process.execPath, installedAt: "x", updatedAt: "x",
  });
  return { home, root, env };
}

const launcher = (cmd: readonly string[]) => (cmd[1]?.endsWith("boot.js") ? { code: 0, stdout: "repaired\n" } : null);

test("update --check reports the newest release even inside the delay (a manual update ignores it)", async () => {
  const { home, env } = setup();
  const c = cliDeps(env, home);
  const code = await makeUpdateCommand(seams()).run(parseArgs(["update", "--check"], ["check"]), c.deps);
  expect(code).toBe(0);
  expect(c.out.join("\n")).toContain("0.9.1 is available");
});

test("without a service, update prepares the release, switches, and lets the new code repair itself", async () => {
  const { home, root, env } = setup("none");
  const run = spyRun(launcher);
  const c = cliDeps(env, home);
  const code = await makeUpdateCommand(seams({ run })).run(parseArgs(["update"], ["check", "now", "yes"]), c.deps);
  expect(c.err).toEqual([]);
  expect(code).toBe(0);
  expect(readlinkSync(root.paths.currentLink)).toBe("versions/0.9.1");
  expect(run.calls.find((cmd) => cmd[1] === root.paths.bootJs)).toEqual([root.paths.runtimeBun, root.paths.bootJs, "install", "--repair", "--yes", "--no-service", "--skip-chrome", "--no-mcp"]);
  expect(readActivation(root.paths.stateDir)).toMatchObject({ from: "0.9.0", to: "0.9.1" });
  expect(readActivation(root.paths.stateDir)?.confirmedAt).toBeString();
  expect(c.out.join("\n")).toContain("Switched to 0.9.1.");
});

test("without a service, a version taken again with --allow-blocked is no longer blocked once switched to", async () => {
  const { home, root, env } = setup("none");
  patchUpdateState(root.paths.stateDir, { blocked: ["0.9.1"], lastRollback: { from: "0.9.1", to: "0.9.0", at: hoursAgo(1).toISOString() } });
  const c = cliDeps(env, home);
  const code = await makeUpdateCommand(seams({ run: spyRun(launcher) })).run(parseArgs(["update", "--allow-blocked"], ["check", "now", "allow-blocked", "yes"]), c.deps);
  expect(c.err).toEqual([]);
  expect(code).toBe(0);
  expect(readlinkSync(root.paths.currentLink)).toBe("versions/0.9.1");
  expect(readUpdateState(root.paths.stateDir)).toMatchObject({ blocked: [], lastRollback: null });
  expect(readActivation(root.paths.stateDir)).toMatchObject({ from: "0.9.0", to: "0.9.1", unblocked: ["0.9.1"] });
});

test("with a running service, update prepares and hands the switch to the daemon", async () => {
  const { home, root, env } = setup("launchd");
  const activations: unknown[] = [];
  const fetchFn = fakeDaemon(27555, SECRET, {
    "POST /v2/update/activate": async (req) => {
      activations.push(await req.json());
      return Response.json({ version: "0.9.1", state: "waiting", reason: "recording abc" }, { status: 202 });
    },
  });
  const c = cliDeps(env, home);
  const code = await makeUpdateCommand(seams({ fetch: fetchFn })).run(parseArgs(["update"], ["check", "now"]), c.deps);
  expect(code).toBe(0);
  expect(activations).toEqual([{ version: "0.9.1", now: false }]);
  expect(readlinkSync(root.paths.currentLink)).toBe("versions/0.9.0");
  expect(c.out.join("\n")).toContain("as soon as no call is recorded (recording abc)");
  expect(readUpdateState(root.paths.stateDir).pending?.version).toBe("0.9.1");
});

test("a service that is installed but not running keeps the prepared version pending", async () => {
  const { home, root, env } = setup("systemd");
  const c = cliDeps(env, home);
  expect(await makeUpdateCommand(seams()).run(parseArgs(["update"], ["check", "now"]), c.deps)).toBe(0);
  expect(c.out.join("\n")).toContain("the service does not answer");
  expect(readlinkSync(root.paths.currentLink)).toBe("versions/0.9.0");
  expect(readUpdateState(root.paths.stateDir).pending?.version).toBe("0.9.1");
});

test("rollback hands over to the installed launcher", async () => {
  const { home, root, env } = setup();
  const run = spyRun((cmd) => (cmd[1] === root.paths.bootJs ? { code: 0, stdout: "Rolled back from 0.9.1 to 0.9.0.\n" } : null));
  const c = cliDeps(env, home);
  expect(await makeRollbackCommand(seams({ run })).run(parseArgs(["rollback", "--to", "0.9.0"]), c.deps)).toBe(0);
  expect(run.calls).toEqual([[root.paths.runtimeBun, root.paths.bootJs, "rollback", "--to", "0.9.0"]]);
  expect(c.out).toEqual(["Rolled back from 0.9.1 to 0.9.0."]);
  rmSync(root.paths.bootJs);
  await expect(makeRollbackCommand(seams({ run })).run(parseArgs(["rollback"]), c.deps)).rejects.toThrow("not installed here");
});

test("without a service but with the daemon running, update prepares and says to stop it first (it cannot restart itself)", async () => {
  const { home, root, env } = setup("none");
  const fetchFn = fakeDaemon(27555, SECRET, {});
  const run = spyRun(launcher);
  const c = cliDeps(env, home);
  const code = await makeUpdateCommand(seams({ fetch: fetchFn, run })).run(parseArgs(["update"], ["check", "now"]), c.deps);
  expect(c.err).toEqual([]);
  expect(code).toBe(0);
  expect(existsSync(join(root.paths.versionsDir, "0.9.1", "meet-assistant.js"))).toBe(true);
  expect(readlinkSync(root.paths.currentLink)).toBe("versions/0.9.0");
  expect(fetchFn.calls).not.toContain("POST /v2/update/activate");
  expect(run.calls.find((cmd) => cmd[1] === root.paths.bootJs)).toBeUndefined();
  expect(c.out.join("\n")).toContain("stop `meet-assistant daemon`, run `meet-assistant update` again to switch");
  expect(readUpdateState(root.paths.stateDir).pending?.version).toBe("0.9.1");
});

test("--allow-blocked reaches the daemon's activation, which refuses a blocked version otherwise", async () => {
  const { home, root, env } = setup("launchd");
  patchUpdateState(root.paths.stateDir, { blocked: ["0.9.1"] });
  const activations: unknown[] = [];
  const fetchFn = fakeDaemon(27555, SECRET, {
    "POST /v2/update/activate": async (req) => {
      activations.push(await req.json());
      return Response.json({ version: "0.9.1", state: "activating", reason: null }, { status: 202 });
    },
  });
  const c = cliDeps(env, home);
  const code = await makeUpdateCommand(seams({ fetch: fetchFn })).run(parseArgs(["update", "--allow-blocked"], ["check", "now", "allow-blocked", "yes"]), c.deps);
  expect(code).toBe(0);
  expect(activations).toEqual([{ version: "0.9.1", now: false, allowBlocked: true }]);
});
