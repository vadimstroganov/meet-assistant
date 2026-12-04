import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "../../src/cli/args";
import { makeUninstallCommand } from "../../src/cli/commands/uninstall";
import { EXTENSION_MARKER } from "../../src/install/extension-fill";
import { acquireLock } from "../../src/install/lock";
import { fsLockDeps } from "../../src/install/locks";
import { audioWithoutTranscript } from "../../src/install/uninstall";
import { cliDeps, seams } from "./cli-helpers";
import { box as makeBox, install, installRun, UNATTENDED } from "./install-helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function installed(extra: string[] = []) {
  const b = await makeBox(dirs);
  const result = await install(b, [...UNATTENDED, b.upstream.dir, ...extra]);
  if (result.code !== 0) throw new Error(result.err);
  return b;
}

async function uninstall(b: Awaited<ReturnType<typeof installed>>, argv: string[], over = {}) {
  const c = cliDeps(b.env, b.home);
  const code = await makeUninstallCommand(seams({ run: installRun(), ...over })).run(parseArgs(["uninstall", ...argv], ["purge", "yes"]), c.deps);
  return { code, out: c.out.join("\n"), err: c.err.join("\n") };
}

test("uninstall removes the program and the marked extension, keeps calls and settings, and names the Chrome step first", async () => {
  const b = await installed();
  const { paths } = b;
  mkdirSync(join(paths.recordingsDir, "abc-defg-hij"), { recursive: true });
  const result = await uninstall(b, ["--yes"]);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  expect(result.out.split("\n")[0]).toContain("chrome://extensions");
  for (const gone of [paths.shimPath, paths.currentLink, paths.versionsDir, paths.runtimeDir, paths.bootJs, paths.repoGit, paths.installJson, paths.defaultExtensionDir]) {
    expect(existsSync(gone)).toBe(false);
  }
  for (const kept of [paths.dbPath, paths.configFile, paths.secretFile, join(paths.recordingsDir, "abc-defg-hij")]) expect(existsSync(kept)).toBe(true);
  expect(result.out).toContain("kept     your calls and settings");
});

test("an extension directory without our marker is never deleted; a shim that is not ours stays", async () => {
  const b = await installed(["--extension-dir", join((await makeBox(dirs)).home, "shared-ext")]);
  const record = JSON.parse(await Bun.file(b.paths.installJson).text()) as { extensionDir: string };
  rmSync(join(record.extensionDir, EXTENSION_MARKER));
  writeFileSync(b.paths.shimPath, "#!/bin/sh\necho someone else's tool\n");
  const result = await uninstall(b, ["--yes"]);
  expect(result.code).toBe(0);
  expect(existsSync(record.extensionDir)).toBe(true);
  expect(existsSync(b.paths.shimPath)).toBe(true);
  expect(result.out).toContain(`${record.extensionDir} (no ${EXTENSION_MARKER} marker: not deleted)`);
});

test("--purge needs --yes, lists what goes, and warns about audio without a transcript", async () => {
  const b = await installed();
  const call = join(b.paths.recordingsDir, "abc-defg-hij");
  mkdirSync(call, { recursive: true });
  writeFileSync(join(call, "self.pcm"), "pcm");
  expect(audioWithoutTranscript(b.paths.recordingsDir)).toEqual(["abc-defg-hij"]);
  const refused = await uninstall(b, ["--purge"]);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("1 recorded call(s) without a transcript yet: abc-defg-hij");
  expect(existsSync(b.paths.dbPath)).toBe(true);
  const purged = await uninstall(b, ["--purge", "--yes"]);
  expect(purged.code).toBe(0);
  expect(existsSync(b.paths.dataRoot)).toBe(false);
  expect(existsSync(b.paths.configDir)).toBe(false);
});

test("the service is stopped and its unit removed; MCP entries that run our shim are removed when asked", async () => {
  const b = await installed();
  const plist = join(b.home, "Library", "LaunchAgents", "com.github.vadimstroganov.meet-assistant.plist");
  mkdirSync(join(b.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plist, "<plist/>");
  writeFileSync(b.paths.installJson, (await Bun.file(b.paths.installJson).text()).replace('"serviceKind": "none"', '"serviceKind": "launchd"'));
  const claude = join(b.home, "claude");
  writeFileSync(claude, "#!/bin/sh\n");
  const config = JSON.parse(await Bun.file(b.paths.configFile).text());
  writeFileSync(b.paths.configFile, JSON.stringify({ ...config, claude_path: claude }));
  const calls: string[] = [];
  const run = installRun((cmd) => {
    if (cmd[0] === "launchctl") {
      calls.push(cmd.join(" "));
      return { code: 0 };
    }
    if (cmd[0] === claude) {
      calls.push(cmd.slice(1).join(" "));
      return cmd[2] === "get" ? { code: 0, stdout: `Command: ${b.paths.shimPath}` } : { code: 0 };
    }
    return null;
  });
  const result = await uninstall(b, ["--yes"], { run, platform: "darwin" });
  expect(result.code).toBe(0);
  expect(calls).toEqual([
    "launchctl bootout gui/501/com.github.vadimstroganov.meet-assistant",
    "mcp get meet-assistant",
    "mcp remove meet-assistant --scope user",
  ]);
  expect(existsSync(plist)).toBe(false);
  expect(result.out).toContain("claude: removed");
});

test("a unit file of ours is unloaded and removed even when install.json recorded no service", async () => {
  const b = await installed();
  const unit = join(b.home, ".config", "systemd", "user", "meet-assistant.service");
  mkdirSync(join(b.home, ".config", "systemd", "user"), { recursive: true });
  writeFileSync(unit, "[Service]\n");
  const calls: string[] = [];
  const run = installRun((cmd) => {
    if (cmd[0] !== "systemctl") return null;
    calls.push(cmd.join(" "));
    return { code: 0 };
  });
  const result = await uninstall(b, ["--yes"], { run, platform: "linux" });
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  expect(calls).toEqual([
    "systemctl --user disable --now meet-assistant.service",
    "systemctl --user reset-failed meet-assistant.service",
    "systemctl --user daemon-reload",
  ]);
  expect(existsSync(unit)).toBe(false);
});

test("while an install holds the lock, uninstall refuses and removes nothing", async () => {
  const b = await installed();
  mkdirSync(b.paths.locksDir, { recursive: true });
  const held = acquireLock(join(b.paths.locksDir, "install.lock"), "install", fsLockDeps());
  if (!held.ok) throw new Error("could not take the lock");
  try {
    const result = await uninstall(b, ["--yes"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("install is busy");
    expect(existsSync(b.paths.currentLink)).toBe(true);
    expect(existsSync(b.paths.shimPath)).toBe(true);
  } finally {
    held.handle.release();
  }
  const after = await uninstall(b, ["--yes"]);
  expect(after.code).toBe(0);
  expect(existsSync(b.paths.currentLink)).toBe(false);
  expect(existsSync(b.paths.locksDir)).toBe(false);
});
