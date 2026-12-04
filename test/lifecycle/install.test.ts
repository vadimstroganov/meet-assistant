import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CURRENT_SCHEMA_VERSION } from "../../src/db";
import { buildIdFor, installedBuildId } from "../../src/install/extension-fill";
import { readInstallRecord } from "../../src/install/record";
import { expectedUnit } from "../../src/install/reconcile";
import { readSourceInfo } from "../../src/install/release-info";
import { launchdPlistPath, LAUNCHD_LABEL } from "../../src/platform/service";
import { REPO_ROOT } from "../helpers";
import { fakeDaemon } from "./cli-helpers";
import { writeRelease } from "./fixtures";
import { box as makeBox, install, installRun, releaseDir, SHELL_ENV, UNATTENDED } from "./install-helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const box = (version?: string) => makeBox(dirs, version);

test("an unattended install in a fresh home lays out everything, offline, with a fake Bun", async () => {
  const b = await box();
  const result = await install(b, [...UNATTENDED, b.upstream.dir]);
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  const { paths } = b;

  const config = JSON.parse(readFileSync(paths.configFile, "utf8"));
  expect(config).toMatchObject({ port: 27190, language: "ru", output_language: "ru", llm_provider: "none" });
  expect(config.ai_env).toEqual({ PATH: "/login/shell/bin:/usr/bin:/bin", HTTPS_PROXY: "http://proxy.corp:3128" });
  // The default extension directory is saved too: a later run never moves it (a Chromium that appears since).
  expect(config.extension_dir).toBe(paths.defaultExtensionDir);
  expect(statSync(paths.configFile).mode & 0o777).toBe(0o600);
  const secret = readFileSync(paths.secretFile, "utf8").trim();
  expect(secret).toMatch(/^[0-9a-f]{64}$/);
  expect(statSync(paths.secretFile).mode & 0o777).toBe(0o600);
  expect(statSync(paths.dataRoot).mode & 0o777).toBe(0o700);

  expect(readFileSync(paths.bootJs, "utf8")).toBe(readFileSync(join(REPO_ROOT, "boot", "boot.js"), "utf8"));
  expect(readlinkSync(paths.runtimeBun)).toBe(b.fakeBun);
  expect(readlinkSync(paths.currentLink)).toBe("versions/0.9.1");
  expect(readSourceInfo(join(paths.versionsDir, "0.9.1"))).toMatchObject({ channel: "stable", ref: "v0.9.1" });
  const shim = readFileSync(paths.shimPath, "utf8");
  expect(shim).toContain(`exec '${paths.runtimeBun}' '${paths.bootJs}' "$@"`);
  expect(statSync(paths.shimPath).mode & 0o111).not.toBe(0);

  const db = new Database(paths.dbPath, { readonly: true });
  expect((db.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(CURRENT_SCHEMA_VERSION);
  db.close();
  expect(installedBuildId(paths.defaultExtensionDir)).toBe(buildIdFor("0.9.1", secret, 27190));
  expect(readFileSync(join(paths.defaultExtensionDir, "worker.js"), "utf8")).toContain(secret);

  const record = readInstallRecord(paths.installJson);
  expect(record.kind).toBe("ok");
  if (record.kind === "ok") {
    expect(record.record).toMatchObject({
      version: "0.9.1", channel: "stable", serviceKind: "none", port: 27190, source: b.upstream.dir,
      dataRoot: paths.dataRoot, configDir: paths.configDir, extensionDir: paths.defaultExtensionDir, bunOverride: b.fakeBun,
    });
  }
  const tags = Bun.spawnSync(["git", "--git-dir", paths.repoGit, "tag", "--list"], { env: b.env }).stdout.toString().trim();
  expect(tags).toBe("v0.9.1");
  const origin = Bun.spawnSync(["git", "--git-dir", paths.repoGit, "config", "remote.origin.url"], { env: b.env }).stdout.toString().trim();
  expect(origin).toBe(b.upstream.dir);
  expect(result.out).toContain("you may delete the clone");
  expect(result.out).toContain("No service installed");
});

test("a re-run repairs and keeps every answer; the secret, port and extension directory never change", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir, "--language", "en", "--port", "27300", "--extension-dir", join(b.home, "ext"), "--no-extension-key"])).code).toBe(0);
  const secret = readFileSync(b.paths.secretFile, "utf8");
  rmSync(b.paths.bootJs);
  rmSync(b.paths.shimPath);
  rmSync(join(b.home, "ext", "worker.js"));
  const again = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"]);
  expect(again.code).toBe(0);
  const config = JSON.parse(readFileSync(b.paths.configFile, "utf8"));
  expect(config).toMatchObject({ language: "en", port: 27300, extension_dir: join(b.home, "ext"), extension_key: false });
  expect(readFileSync(b.paths.secretFile, "utf8")).toBe(secret);
  expect(existsSync(b.paths.bootJs)).toBe(true);
  expect(existsSync(b.paths.shimPath)).toBe(true);
  expect(existsSync(join(b.home, "ext", "worker.js"))).toBe(true);
  expect(JSON.parse(readFileSync(join(b.home, "ext", "manifest.json"), "utf8")).key).toBeUndefined();
});

test("keys come from flags or the environment and are checked; a rejected key stops an unattended install", async () => {
  const b = await box();
  const verified: string[] = [];
  const providers = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("http://127.0.0.1")) throw new TypeError("connection refused");
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    verified.push(`${new URL(url).host} ${auth}`);
    return auth.endsWith("good") ? Response.json({ text: "", data: [] }) : new Response("{}", { status: 401 });
  }) as typeof fetch;
  const ok = await install(b, [...UNATTENDED, b.upstream.dir, "--deepinfra-key", "di-good", "--voyage-key", "vo-good"], { fetch: providers });
  expect(ok.code).toBe(0);
  expect(verified).toEqual(["api.deepinfra.com Bearer di-good", "api.voyageai.com Bearer vo-good"]);
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8"))).toMatchObject({ deepinfra_api_key: "di-good", voyage_api_key: "vo-good" });

  const b2 = await box();
  const rejected = await install(b2, [...UNATTENDED, b2.upstream.dir, "--deepinfra-key", "di-bad"], { fetch: providers });
  expect(rejected.code).toBe(1);
  expect(rejected.err).toContain("the DeepInfra key was rejected");

  const b3 = await box();
  b3.env.MEET_ASSISTANT_DEEPINFRA_API_KEY = "di-from-env";
  expect((await install(b3, [...UNATTENDED, b3.upstream.dir, "--no-verify"], { fetch: providers })).code).toBe(0);
  expect(JSON.parse(readFileSync(b3.paths.configFile, "utf8")).deepinfra_api_key).toBe("di-from-env");
});

test("the AI CLI is detected with the login shell's PATH; plan picks the model", async () => {
  const b = await box();
  const bin = join(b.home, "login-bin");
  mkdirSync(bin, { recursive: true });
  for (const name of ["claude", "codex"]) {
    writeFileSync(join(bin, name), "#!/bin/sh\n");
    chmodSync(join(bin, name), 0o755);
  }
  const shellEnv = SHELL_ENV.replace("/login/shell/bin", bin);
  const run = installRun((cmd) => {
    if (cmd[0] === "/bin/zsh") return { code: 0, stdout: shellEnv };
    if (cmd[0] === join(bin, "claude") && cmd[1] === "auth") return { code: 0, stdout: JSON.stringify({ loggedIn: true, email: "u@example.invalid", subscriptionType: "max", authMethod: "claude.ai" }) };
    if (cmd[0] === join(bin, "codex") && cmd[1] === "login") return { code: 0, stderr: "Logged in using ChatGPT" };
    return null;
  });
  const result = await install(b, [...UNATTENDED, b.upstream.dir], { run });
  expect(result.code).toBe(0);
  expect(result.out).toContain("claude (");
  expect(result.out).toContain("signed in as u@example.invalid, max plan");
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8"))).toMatchObject({
    llm_provider: "claude", claude_path: join(bin, "claude"), codex_path: join(bin, "codex"), claude_model: "opus", claude_effort: "medium",
  });
  const b2 = await box();
  expect((await install(b2, [...UNATTENDED, b2.upstream.dir, "--ai", "claude", "--claude-model", "opus[1m]"], { run })).err).toContain("billed beyond a subscription");
});

test("an existing secret is adopted with --secret-file, and a different one is never overwritten", async () => {
  const b = await box();
  const file = join(b.home, "old-secret");
  writeFileSync(file, `${"a1".repeat(32)}\n`);
  expect((await install(b, [...UNATTENDED, b.upstream.dir, "--secret-file", file])).code).toBe(0);
  expect(readFileSync(b.paths.secretFile, "utf8").trim()).toBe("a1".repeat(32));
  writeFileSync(file, `${"b2".repeat(32)}\n`);
  const conflict = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp", "--secret-file", file]);
  expect(conflict.code).toBe(1);
  expect(conflict.err).toContain("a different secret already exists");
});

test("a port held by another program: the default moves on, an explicit port is refused", async () => {
  const b = await box();
  const foreign = (async (input: string | URL | Request) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (url.port === "27190") return Response.json({ proof: "not-yours" });
    throw new TypeError("connection refused");
  }) as typeof fetch;
  const moved = await install(b, [...UNATTENDED, b.upstream.dir], { fetch: foreign });
  expect(moved.code).toBe(0);
  expect(moved.out).toContain("Port 27190 is taken by another program: using 27191.");
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8")).port).toBe(27191);
  const b2 = await box();
  const refused = await install(b2, [...UNATTENDED, b2.upstream.dir, "--port", "27190"], { fetch: foreign });
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("port 27190 is used by another program");
});

test("an old meet-assistant install.json is set aside; a newer installed version is never downgraded", async () => {
  const b = await box();
  mkdirSync(b.paths.dataRoot, { recursive: true });
  writeFileSync(b.paths.installJson, JSON.stringify({ schema: 1, install_root: "/old/app" }));
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  expect(JSON.parse(readFileSync(`${b.paths.installJson}.legacy`, "utf8")).install_root).toBe("/old/app");

  writeRelease(join(b.paths.versionsDir, "0.9.5"), { version: "0.9.5" });
  rmSync(b.paths.currentLink);
  Bun.spawnSync(["ln", "-s", "versions/0.9.5", b.paths.currentLink]);
  rmSync(b.paths.runtimeBun);
  symlinkSync("bun-1.3.15/bin/bun", b.paths.runtimeBun);
  const older = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"]);
  expect(older.code).toBe(1);
  expect(older.err).toContain("Meet Assistant 0.9.5 is installed, newer than this 0.9.1");
  // The newer release keeps the Bun it runs on.
  expect(readlinkSync(b.paths.runtimeBun)).toBe("bun-1.3.15/bin/bun");
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.5");
});

test("refusals: root, an unsupported OS, a macOS privacy-protected data folder, a Linux session without systemd", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir], { uid: 0 })).err).toContain("do not install as root");
  expect((await install(b, [...UNATTENDED, b.upstream.dir], { platform: "win32" })).err).toContain("macOS and Linux");
  b.env.MEET_ASSISTANT_HOME = join(b.home, "Documents", "meet-assistant");
  expect((await install(b, [...UNATTENDED, b.upstream.dir], { platform: "darwin" })).err).toContain("macOS protects");
  delete b.env.MEET_ASSISTANT_HOME;
  const noSystemd = await install(b, ["--yes", "--skip-chrome", "--no-mcp"], { platform: "linux" });
  expect(noSystemd.err).toContain("systemctl --user");
  expect(noSystemd.err).toContain("--no-service");
});

test("with a service (launchd): the agent is written and loaded, MCP registered, the extension waited for, updates checked", async () => {
  const b = await box();
  const bin = join(b.home, "login-bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "claude"), "#!/bin/sh\n");
  chmodSync(join(bin, "claude"), 0o755);
  const mcp: string[] = [];
  const run = installRun((cmd) => {
    if (cmd[0] === "/bin/zsh") return { code: 0, stdout: SHELL_ENV.replace("/login/shell/bin", bin) };
    if (cmd[0] === "launchctl") return { code: 0 };
    if (cmd[0] === "pbcopy") return { code: 0 };
    if (cmd[0] === join(bin, "claude")) {
      if (cmd[1] === "auth") return { code: 0, stdout: JSON.stringify({ loggedIn: true, subscriptionType: "pro" }) };
      if (cmd[1] === "mcp") {
        mcp.push(cmd.slice(1).join(" "));
        return cmd[2] === "get" ? { code: 0, stdout: "meet-assistant:\n  Command: /old/checkout/bun\n" } : { code: 0 };
      }
    }
    return null;
  });
  let polls = 0;
  let secret = "";
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    secret ||= readFileSync(b.paths.secretFile, "utf8").trim();
    return fakeDaemon(27190, secret, {
      // As the real daemon says it: the build it last heard from with the bearer, and when (ExtensionTracker.status).
      "GET /v2/status": () => Response.json({
        disk: null, apiKey: false, finishing: { current: null, queued: 0 },
        extension: ++polls >= 2 ? { build: buildIdFor("0.9.1", secret, 27190), current: true, lastSeen: Date.now() } : undefined,
      }),
      "POST /v2/update/check": () => Response.json({ current: "0.9.1", state: "up_to_date", available: null, error: null, failure: null }),
    })(input, init);
  }) as typeof fetch;
  const result = await install(b, ["--source", b.upstream.dir], {
    run, fetch: fetchFn, platform: "darwin", interactive: true,
    prompt: async (_question, opts) => opts?.default ?? "",
  });
  expect(result.err).toBe("");
  expect(result.code).toBe(0);
  const plist = readFileSync(launchdPlistPath(b.home), "utf8");
  expect(plist).toContain(`<string>${b.paths.bootJs}</string>`);
  expect(run.calls.filter((cmd) => cmd[0] === "launchctl").map((cmd) => cmd.join(" "))).toEqual([
    `launchctl bootout gui/501/${LAUNCHD_LABEL}`,
    `launchctl bootstrap gui/501 ${launchdPlistPath(b.home)}`,
  ]);
  expect(mcp).toEqual([
    "mcp get meet-assistant",
    "mcp remove meet-assistant --scope user",
    `mcp add --scope user meet-assistant -- ${b.paths.shimPath} mcp`,
  ]);
  expect(result.out).toContain("claude: replaced an entry that ran another copy");
  expect(result.out).toContain("Cmd+Shift+G");
  expect(result.out).toContain("(copied to the clipboard)");
  expect(result.out).toContain("Extension connected.");
  expect(result.out).toContain("The service reaches the release repository (up_to_date)");
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8"))).toMatchObject({ llm_provider: "claude", claude_model: "sonnet" });
});

test("a service that does not come up is reported with the service log, and the install still finishes", async () => {
  const b = await box();
  mkdirSync(b.paths.logsDir, { recursive: true });
  writeFileSync(join(b.paths.logsDir, "service.out"), "error: Could not resolve: \"./broken\"\n");
  const run = installRun((cmd) => (cmd[0] === "systemctl" ? { code: 0 } : null));
  const result = await install(b, ["--yes", "--skip-chrome", "--no-mcp", "--source", b.upstream.dir], { run, platform: "linux" });
  expect(result.code).toBe(0);
  expect(result.out).toContain("The service did not answer within 30 s");
  expect(result.out).toContain("Could not resolve");
  expect(readFileSync(join(b.home, ".config", "systemd", "user", "meet-assistant.service"), "utf8")).toContain("Restart=always");
});

test("PATH: offered (y/N) when ~/.local/bin is missing, written once with a marker", async () => {
  const b = await box();
  const answers: string[] = [];
  const prompt = async (question: string, opts?: { default?: string }) => {
    answers.push(question);
    return question.includes("PATH") ? "y" : opts?.default ?? "";
  };
  expect((await install(b, ["--source", b.upstream.dir, "--no-service", "--skip-chrome", "--no-mcp"], { interactive: true, prompt })).code).toBe(0);
  const rc = readFileSync(join(b.home, ".zshrc"), "utf8");
  expect(rc).toBe('# added by meet-assistant install\nexport PATH="$HOME/.local/bin:$PATH"\n');
  expect((await install(b, ["--no-service", "--skip-chrome", "--no-mcp", "--add-to-path", "--yes"])).code).toBe(0);
  expect(readFileSync(join(b.home, ".zshrc"), "utf8")).toBe(rc);
  expect(answers.some((q) => q.includes("Language most of your calls"))).toBe(true);
});

/** A recording that is still being written (the idle gate says "recording"). */
function recording(b: Awaited<ReturnType<typeof box>>): void {
  const call = join(b.paths.recordingsDir, "abc-defg-hij");
  mkdirSync(call, { recursive: true });
  writeFileSync(join(call, "events.jsonl"), "{}\n");
}

/** Makes an older complete release current, with runtime/bun pointing at `bun`. */
function olderCurrent(b: Awaited<ReturnType<typeof box>>, version: string, bun: string): void {
  writeRelease(join(b.paths.versionsDir, version), { version });
  rmSync(b.paths.currentLink);
  symlinkSync(`versions/${version}`, b.paths.currentLink);
  rmSync(b.paths.runtimeBun);
  symlinkSync(bun, b.paths.runtimeBun);
}

test("a switch the user declines during a call changes neither runtime/bun nor current", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  olderCurrent(b, "0.9.0", "bun-1.3.13/bin/bun");
  recording(b);
  const questions: string[] = [];
  const result = await install(b, ["--skip-chrome", "--no-mcp"], {
    platform: "darwin", interactive: true,
    prompt: async (question, opts) => {
      questions.push(question);
      return question.startsWith("Restart it now") ? "n" : opts?.default ?? "";
    },
  });
  expect(result.code).toBe(1);
  expect(questions.some((q) => q.startsWith("Restart it now"))).toBe(true);
  expect(result.out).toContain("Nothing was changed");
  expect(readlinkSync(b.paths.runtimeBun)).toBe("bun-1.3.13/bin/bun");
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.0");
});

test("the switch asks the running daemon what it records; the files are read only when it does not say", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  const secret = readFileSync(b.paths.secretFile, "utf8").trim();
  // A call directory whose files just changed: a finished call waiting on its STT key rewrites attempts.json.
  recording(b);
  const daemonSaying = (recordingNow: string[] | undefined) => fakeDaemon(27190, secret, {
    "GET /v2/status": () => Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, ...(recordingNow ? { recording: recordingNow } : {}) }),
  });
  const attempt = async (fetchFn: typeof fetch) => {
    olderCurrent(b, "0.9.0", "bun-1.3.13/bin/bun");
    const questions: string[] = [];
    const result = await install(b, ["--skip-chrome", "--no-mcp"], {
      platform: "darwin", interactive: true, fetch: fetchFn, run: installRun((cmd) => (cmd[0] === "launchctl" ? { code: 0 } : null)),
      prompt: async (question, opts) => {
        questions.push(question);
        return question.startsWith("Restart it now") ? "n" : opts?.default ?? "";
      },
    });
    return { result, asked: questions.some((q) => q.startsWith("Restart it now")) };
  };
  // The daemon records nothing: no question, whatever the files look like.
  const idle = await attempt(daemonSaying([]));
  expect(idle.asked).toBe(false);
  expect(idle.result.code).toBe(0);
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.1");
  // It records a call: asked, and declined.
  const busy = await attempt(daemonSaying(["live-page"]));
  expect(busy.asked).toBe(true);
  expect(busy.result.out).toContain("A call is in progress (recording live-page)");
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.0");
  // An older daemon that does not say: the files.
  const older = await attempt(daemonSaying(undefined));
  expect(older.asked).toBe(true);
  expect(older.result.out).toContain("A call is in progress (recording abc-defg-hij)");
});

test("main-channel builds are not ordered against releases: they install over a stable one and over each other", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  for (const version of ["0.9.1-main.abc1234", "0.9.1-main.0000000"]) {
    const release = await releaseDir(b.home, version);
    const result = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp", "--channel", "main"], { releaseDir: release });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(readlinkSync(b.paths.currentLink)).toBe(`versions/${version}`);
  }
});

test("a switch that grows the schema snapshots the database first, and is refused without room for it", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  const release = await releaseDir(b.home, "0.9.2");
  writeFileSync(join(release, "release.json"), JSON.stringify({ version: "0.9.2", schemaVersion: CURRENT_SCHEMA_VERSION + 1, indexScheme: "v2", bun: "1.3.14" }));
  const flags = ["--yes", "--no-service", "--skip-chrome", "--no-mcp"];
  const refused = await install(b, flags, { releaseDir: release, freeBytes: () => 1_000_000 });
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("not enough free disk for a snapshot");
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.1");
  const done = await install(b, flags, { releaseDir: release });
  expect(done.err).toBe("");
  expect(done.code).toBe(0);
  const snapshots = readdirSync(b.paths.backupsDir);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]).toStartWith("calls-0.9.1-to-0.9.2-");
  expect(done.out).toContain("snapshot    ");
});

test("--no-service over an install that had a service unloads and removes it", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  const plist = launchdPlistPath(b.home);
  mkdirSync(join(b.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plist, "<plist/>");
  writeFileSync(b.paths.installJson, readFileSync(b.paths.installJson, "utf8").replace('"serviceKind": "none"', '"serviceKind": "launchd"'));
  const run = installRun((cmd) => (cmd[0] === "launchctl" ? { code: 0 } : null));
  const result = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"], { run, platform: "darwin" });
  expect(result.code).toBe(0);
  expect(run.calls.filter((cmd) => cmd[0] === "launchctl").map((cmd) => cmd.join(" "))).toEqual([`launchctl bootout gui/501/${LAUNCHD_LABEL}`]);
  expect(existsSync(plist)).toBe(false);
  const record = readInstallRecord(b.paths.installJson);
  expect(record.kind === "ok" && record.record.serviceKind).toBe("none");
});

const asRoot = typeof process.getuid === "function" && process.getuid() === 0;

test("PATH: a symlinked rc file stays a symlink with its mode; one that cannot be written gets the line printed", async () => {
  const b = await box();
  mkdirSync(join(b.home, "dotfiles"), { recursive: true });
  const target = join(b.home, "dotfiles", "zshrc");
  writeFileSync(target, "# mine\n", { mode: 0o600 });
  chmodSync(target, 0o600);
  symlinkSync(target, join(b.home, ".zshrc"));
  expect((await install(b, [...UNATTENDED, b.upstream.dir, "--add-to-path"])).code).toBe(0);
  expect(lstatSync(join(b.home, ".zshrc")).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe('# mine\n# added by meet-assistant install\nexport PATH="$HOME/.local/bin:$PATH"\n');
  expect(statSync(target).mode & 0o777).toBe(0o600);

  if (asRoot) return; // root writes through any mode
  const b2 = await box();
  mkdirSync(join(b2.home, "store"), { recursive: true });
  const readOnly = join(b2.home, "store", "zshrc");
  writeFileSync(readOnly, "# managed\n");
  chmodSync(readOnly, 0o444);
  symlinkSync(readOnly, join(b2.home, ".zshrc"));
  const result = await install(b2, [...UNATTENDED, b2.upstream.dir, "--add-to-path"]);
  expect(result.code).toBe(0);
  expect(readFileSync(readOnly, "utf8")).toBe("# managed\n");
  expect(result.out).toContain("Could not add");
  expect(result.out).toContain('  export PATH="$HOME/.local/bin:$PATH"');
});

test("a release the user rolled back from is switched to only with --allow-blocked, which unblocks it", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  // `meet-assistant rollback` from 0.9.1 to 0.9.0: 0.9.1 is blocked and the rollback noted.
  olderCurrent(b, "0.9.0", "bun-1.3.13/bin/bun");
  mkdirSync(b.paths.stateDir, { recursive: true });
  writeFileSync(join(b.paths.stateDir, "update.json"), JSON.stringify({ blocked: ["0.9.1"], lastRollback: { from: "0.9.1", to: "0.9.0", at: new Date().toISOString() } }));
  const buildBefore = installedBuildId(b.paths.defaultExtensionDir);
  const refused = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"]);
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("Meet Assistant 0.9.1 is blocked on this machine (you rolled back from it to 0.9.0)");
  expect(refused.err).toContain("--allow-blocked");
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.0");
  expect(readlinkSync(b.paths.runtimeBun)).toBe("bun-1.3.13/bin/bun");
  expect(installedBuildId(b.paths.defaultExtensionDir)).toBe(buildBefore);

  const allowed = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp", "--allow-blocked"]);
  expect(allowed.err).toBe("");
  expect(allowed.code).toBe(0);
  expect(allowed.out).toContain("0.9.1 is no longer blocked from updates");
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.1");
  const state = JSON.parse(readFileSync(join(b.paths.stateDir, "update.json"), "utf8"));
  expect(state).toMatchObject({ blocked: [], lastRollback: null });

  // A blocked version that already runs (installed before this check existed) is repaired without asking.
  writeFileSync(join(b.paths.stateDir, "update.json"), JSON.stringify({ blocked: ["0.9.1"] }));
  const repair = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"]);
  expect(repair.code).toBe(0);
  expect(JSON.parse(readFileSync(join(b.paths.stateDir, "update.json"), "utf8")).blocked).toEqual([]);
});

test("--no-service never switches versions under a daemon the user runs by hand", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  const secret = readFileSync(b.paths.secretFile, "utf8").trim();
  olderCurrent(b, "0.9.0", "bun-1.3.13/bin/bun");
  const buildBefore = installedBuildId(b.paths.defaultExtensionDir);
  const running = fakeDaemon(27190, secret, {});
  const refused = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"], { fetch: running });
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("Meet Assistant 0.9.0 is running (`meet-assistant daemon`, no service), so it cannot switch to 0.9.1 now");
  expect(refused.err).toContain("stop that daemon");
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.0");
  expect(readlinkSync(b.paths.runtimeBun)).toBe("bun-1.3.13/bin/bun");
  expect(installedBuildId(b.paths.defaultExtensionDir)).toBe(buildBefore);
  // Stopped: the switch goes through. And a repair (no switch) is fine while it runs.
  expect((await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"])).code).toBe(0);
  expect(readlinkSync(b.paths.currentLink)).toBe("versions/0.9.1");
  expect((await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"], { fetch: running })).code).toBe(0);
});

test("word search only is saved as embed_provider none: --no-voyage, or skipping the Voyage question", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir, "--no-voyage"])).code).toBe(0);
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8")).embed_provider).toBe("none");
  // A re-run keeps the answer without asking again.
  const asked: string[] = [];
  const rerun = await install(b, ["--no-service", "--skip-chrome", "--no-mcp"], {
    interactive: true, prompt: async (question, opts) => (asked.push(question), opts?.default ?? ""),
  });
  expect(rerun.code).toBe(0);
  expect(asked.some((q) => q.startsWith("Voyage"))).toBe(false);
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8")).embed_provider).toBe("none");

  const b2 = await box();
  const skipped = await install(b2, ["--source", b2.upstream.dir, "--no-service", "--skip-chrome", "--no-mcp"], {
    interactive: true, prompt: async (_question, opts) => opts?.default ?? "",
  });
  expect(skipped.code).toBe(0);
  expect(skipped.out).toContain("Search: word search only");
  expect(JSON.parse(readFileSync(b2.paths.configFile, "utf8")).embed_provider).toBe("none");
  // A Voyage key given later turns search by meaning on.
  expect((await install(b2, ["--yes", "--no-service", "--skip-chrome", "--no-mcp", "--voyage-key", "vo-key", "--no-verify"])).code).toBe(0);
  expect(JSON.parse(readFileSync(b2.paths.configFile, "utf8"))).toMatchObject({ embed_provider: "voyage", voyage_api_key: "vo-key" });
});

/** `launchctl print` of the agent running `args`. */
function runningJob(args: string[]): string {
  return [`gui/501/${LAUNCHD_LABEL} = {`, "\tstate = running", "\tpid = 4242", "\targuments = {", ...args.map((arg) => `\t\t${arg}`), "\t}", "}", ""].join("\n");
}

test("a repair of the running version leaves the service alone when nothing it runs changed, and asks during a call otherwise", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  const secret = readFileSync(b.paths.secretFile, "utf8").trim();
  const plist = launchdPlistPath(b.home);
  mkdirSync(join(b.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(plist, expectedUnit("launchd", b.paths)!);
  const daemonOn = (version: string, recordingNow: string[] = []) => fakeDaemon(27190, secret, {
    "GET /v2/status": () => Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, version, recording: recordingNow }),
    "POST /v2/update/check": () => Response.json({ current: version, state: "up_to_date", available: null, error: null, failure: null }),
  });
  const launchctl = (loaded: string[]) => installRun((cmd) => (cmd[0] === "launchctl" ? (cmd[1] === "print" ? { code: 0, stdout: runningJob(loaded) } : { code: 0 }) : null));
  const wanted = [b.paths.runtimeBun, b.paths.bootJs, "daemon"];
  const reloads = (run: ReturnType<typeof installRun>) => run.calls.filter((cmd) => cmd[0] === "launchctl" && cmd[1] !== "print").map((cmd) => cmd[1]);
  const flags = ["--skip-chrome", "--no-mcp"];

  // The service runs this version with this plist loaded: nothing to restart, even during a call.
  const same = launchctl(wanted);
  const kept = await install(b, flags, {
    platform: "darwin", fetch: daemonOn("0.9.1", ["live-page"]), run: same, interactive: true,
    prompt: async (question, opts) => (question.startsWith("Restart it now") ? "n" : opts?.default ?? ""),
  });
  expect(kept.err).toBe("");
  expect(kept.code).toBe(0);
  expect(reloads(same)).toEqual([]);
  expect(kept.out).toContain("(unchanged; the running service was not restarted)");
  expect(kept.out).not.toContain("A call is in progress");

  // The plist changed on disk: a restart is needed, and during a call the user is asked first.
  writeFileSync(plist, "<plist/>\n");
  const questions: string[] = [];
  const busy = launchctl(wanted);
  const declined = await install(b, flags, {
    platform: "darwin", fetch: daemonOn("0.9.1", ["live-page"]), run: busy, interactive: true,
    prompt: async (question, opts) => (questions.push(question), question.startsWith("Restart it now") ? "n" : opts?.default ?? ""),
  });
  expect(declined.code).toBe(1);
  expect(declined.out).toContain("A call is in progress (recording live-page). Repairing restarts the service for a few seconds.");
  expect(declined.out).toContain("Nothing was changed");
  expect(reloads(busy)).toEqual([]);
  expect(readFileSync(plist, "utf8")).toBe("<plist/>\n");

  // The loaded job runs an older definition, or another version answers: reloaded (no call: no question).
  writeFileSync(plist, expectedUnit("launchd", b.paths)!);
  const stale = launchctl(["/old/bun", b.paths.bootJs, "daemon"]);
  expect((await install(b, flags, { platform: "darwin", fetch: daemonOn("0.9.1"), run: stale })).code).toBe(0);
  expect(reloads(stale)).toEqual(["bootout", "bootstrap"]);
  const older = launchctl(wanted);
  expect((await install(b, [...flags, "--yes"], { platform: "darwin", fetch: daemonOn("0.9.0"), run: older })).code).toBe(0);
  expect(reloads(older)).toEqual(["bootout", "bootstrap"]);
});

test("a repair that keeps the service: an extension last heard from before the wait is connected only once it is heard again", async () => {
  // Found in review (2026-09-29): the daemon's last extension was this build, heard from hours ago (removed from Chrome,
  // or loaded in another profile), and the installer said "Extension connected." at its first poll.
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  const secret = readFileSync(b.paths.secretFile, "utf8").trim();
  mkdirSync(join(b.home, "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(launchdPlistPath(b.home), expectedUnit("launchd", b.paths)!);
  const build = buildIdFor("0.9.1", secret, 27190);
  /** A repair with the service kept; the extension is heard from again at the `heardAt`-th poll of the wait. */
  const repair = async (heardAt: number, skipAt = Infinity) => {
    let waiting = false;
    let polls = 0;
    let enter = () => {};
    const pressed = new Promise<void>((resolve) => { enter = resolve; });
    const fetchFn = fakeDaemon(27190, secret, {
      "GET /v2/status": () => {
        if (waiting) polls += 1;
        if (polls === skipAt) enter();
        const lastSeen = waiting && polls >= heardAt ? Date.now() : Date.now() - 3 * 3600_000;
        return Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, version: "0.9.1", extension: { build, current: true, lastSeen } });
      },
      "POST /v2/update/check": () => Response.json({ current: "0.9.1", state: "up_to_date", available: null, error: null, failure: null }),
    });
    const run = installRun((cmd) => (cmd[0] === "launchctl" ? (cmd[1] === "print" ? { code: 0, stdout: runningJob([b.paths.runtimeBun, b.paths.bootJs, "daemon"]) } : { code: 0 }) : null));
    const result = await install(b, ["--no-mcp"], {
      platform: "darwin", fetch: fetchFn, run, interactive: true, prompt: async (_question, opts) => opts?.default ?? "",
      waitForEnter: () => { waiting = true; return pressed; },
    });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("(unchanged; the running service was not restarted)");
    return { out: result.out, polls };
  };

  // Heard from again at the third poll: connected then, not at the first.
  const late = await repair(3);
  expect(late.out).toContain("Extension connected.");
  expect(late.polls).toBe(3);
  // Never heard from again, and the user presses Enter: not connected.
  const stale = await repair(Infinity, 3);
  expect(stale.out).not.toContain("Extension connected.");
  expect(stale.out).toContain("Skipped: `meet-assistant status` shows when the extension connects.");
  expect(stale.polls).toBe(3);
});

test("the extension directory is kept on re-runs: saved at the first install, taken from install.json for older ones", async () => {
  const b = await box();
  const flatpak = installRun((cmd) => (cmd[0] === "flatpak" ? { code: 0, stdout: "org.chromium.Chromium\n" } : null));
  expect((await install(b, [...UNATTENDED, b.upstream.dir], { platform: "linux" })).code).toBe(0);
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8")).extension_dir).toBe(b.paths.defaultExtensionDir);
  // A Chromium from Flatpak installed since: the directory Chrome already loads stays.
  const again = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"], { platform: "linux", run: flatpak });
  expect(again.code).toBe(0);
  expect(again.out).not.toContain("cannot read hidden folders");
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8")).extension_dir).toBe(b.paths.defaultExtensionDir);
  // An install from before the directory was saved: install.json's, then saved.
  const config = JSON.parse(readFileSync(b.paths.configFile, "utf8"));
  delete config.extension_dir;
  writeFileSync(b.paths.configFile, JSON.stringify(config));
  const older = await install(b, ["--yes", "--no-service", "--skip-chrome", "--no-mcp"], { platform: "linux", run: flatpak });
  expect(older.code).toBe(0);
  expect(JSON.parse(readFileSync(b.paths.configFile, "utf8")).extension_dir).toBe(b.paths.defaultExtensionDir);
  const record = readInstallRecord(b.paths.installJson);
  expect(record.kind === "ok" && record.record.extensionDir).toBe(b.paths.defaultExtensionDir);
  // A first install next to a confined Chromium still picks the visible folder.
  const fresh = await box();
  const confined = await install(fresh, [...UNATTENDED, fresh.upstream.dir], { platform: "linux", run: flatpak });
  expect(confined.out).toContain("cannot read hidden folders");
  expect(JSON.parse(readFileSync(fresh.paths.configFile, "utf8")).extension_dir).toBe(join(fresh.home, "meet-assistant-extension"));
});

test("a service that cannot read the release repository is told to use a personal access token", async () => {
  const b = await box();
  expect((await install(b, [...UNATTENDED, b.upstream.dir])).code).toBe(0);
  const secret = readFileSync(b.paths.secretFile, "utf8").trim();
  const denied = fakeDaemon(27190, secret, {
    "GET /v2/status": () => Response.json({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, version: "0.9.0" }),
    "POST /v2/update/check": () => Response.json({ current: "0.9.1", state: "error", error: "git ls-remote: Permission denied (publickey)", failure: "auth" }),
  });
  const run = installRun((cmd) => (cmd[0] === "launchctl" ? { code: 0 } : null));
  const result = await install(b, ["--yes", "--skip-chrome", "--no-mcp"], { platform: "darwin", fetch: denied, run });
  expect(result.code).toBe(0);
  expect(result.out).toContain("The service cannot read the release repository: git ls-remote: Permission denied (publickey)");
  expect(result.out).toContain("create an access token that can read the repository and run");
  expect(result.out).toContain(`  ${b.paths.shimPath} config set update_token <token>`);
  expect(result.out).toContain("config set update_token <username>:<token>");
  expect(result.out).not.toContain("add a GitLab deploy token");
});
