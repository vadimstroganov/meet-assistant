// `meet-assistant install` (docs/design-v2.md §4): run by ./install.sh from the release it extracted (so the installer
// is always the code it installs), and by the user later as `install --repair`. Idempotent: a re-run repairs and keeps
// every earlier answer; the secret, the port and the extension directory are never regenerated (the loaded extension
// depends on them).
//
//   1  preflight   not root; macOS or Linux; systemd --user reachable (Linux, unless --no-service); no
//                  privacy-protected macOS folders
//   2  repo.git    a bare mirror of the clone, origin = the clone's origin: updates come from there
//   3  settings    DeepInfra key (checked), AI CLI (claude/codex, detected with the login shell's environment),
//                  Voyage key (optional, checked), call and summary language, the captured environment (ai_env)
//   4  secret      created once, or adopted with --secret-file; port (27190, persisted); extension directory
//   5  files       versions/<v>, boot.js, runtime/bun, current, the shim, the database migrated (a snapshot first when
//                  the schema grows), the extension filled, install.json. runtime/bun and current change only once the
//                  installer has decided to switch: never for a refused downgrade or a declined restart
//   6  service     launchd agent / systemd user unit written and loaded; wait for the daemon's hello proof. A repair
//                  of the version that runs leaves a service alone that already runs it with this unit; any other
//                  restart asks first during a call, like a version switch. With --no-service, a unit an earlier
//                  install left is unloaded and removed
//   7  MCP         claude mcp add / codex mcp add (replacing only entries that run something else)
//   8  Chrome      the extension path on the clipboard, the steps, a wait (≤ 10 min, Enter skips) for the extension
//                  to talk to the daemon
//   9  updates     the daemon's own check of the release repository; the PATH offer; a summary

import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type { ServiceStatusExtras } from "../../extension/src/shared";
import type { Output } from "../cli/output";
import { loadConfig, saveConfig, type Config } from "../config";
import { migrate, openDb } from "../db";
import { resolvePaths, type Env, type Paths } from "../paths";
import { copyToClipboard } from "../platform/clipboard";
import { confinedChromium, protectedMacPath, visibleExtensionDir } from "../platform/detect";
import { failure } from "../platform/process";
import {
  defaultServiceKind, describeServiceState, launchdLoad, launchdUnload, loadedDefinitionDiffers, renderUnit, serviceState,
  systemdLoad, systemdUnload, systemdUserAvailable, unitPath, type ServiceKind,
} from "../platform/service";
import { captureLoginEnv, whichOn } from "../platform/shell-env";
import { serviceOrigin } from "../recorder/paths";
import { createSecretIfMissing, linkSecret, loadSecret } from "../recorder/secret";
import { ROUTES } from "../recorder/wire-contract";
import { callDaemon, hello, type DaemonAddress } from "./daemon-client";
import { buildIdFor, fillExtension, foreignDirectoryProblem } from "./extension-fill";
import { errorText, readJsonFile, readLink, readTextFile, symlinkAtomic, writeFileAtomic, writeJsonAtomic } from "./fsutil";
import { idleVerdict, recordingNow } from "./idle";
import { withLock } from "./locks";
import { expectedShim, expectedUnit } from "./reconcile";
import { describeMcp, registerMcp, type McpClient } from "./mcp";
import { readInstallRecord, setAsideLegacyRecord, writeInstallRecord, type Channel, type InstallRecord } from "./record";
import { BOOT_FILE, compareVersions, isCompleteRelease, readReleaseInfo, SOURCE_FILE, type ReleaseInfo } from "./release-info";
import { bunOverride, bunForRelease, linkRuntimeBun, privateBunTarget } from "./runtime";
import type { LifecycleSeams } from "./seams";
import { snapshotIfSchemaGrows } from "./snapshot";
import { maskCredentials } from "./git";
import {
  blockedVersions, patchUpdateState, readUpdateState, settledNotes, unblockVersions, updateView, type UpdateStateFile,
} from "./update-state";
import {
  claudeDefaultsForPlan, describeClaude, describeCodex, detectClaude, detectCodex, isPaidOnlyModel, verifyDeepinfraKey,
  verifyVoyageKey, type ClaudeIdentity, type CodexIdentity,
} from "./wizard";

export const EXTENSION_WAIT_MS = 10 * 60_000;
export const SERVICE_WAIT_MS = 30_000;
/**
 * A loaded extension's worker sends the bearer at least every half minute (its build-check alarm), so a request heard
 * this long before the wait began still counts. An older one is only the daemon's memory of an extension since removed,
 * or left in another Chrome profile: a service the repair did not restart keeps it for as long as it runs.
 */
export const EXTENSION_FRESH_MS = 45_000;
const PORT_CANDIDATES = 10;

export interface InstallOptions {
  source?: string;
  channel: Channel;
  repair: boolean;
  yes: boolean;
  noService: boolean;
  noMcp: boolean;
  skipChrome: boolean;
  noVerify: boolean;
  secretFile?: string;
  port?: number;
  extensionDir?: string;
  noExtensionKey: boolean;
  deepinfraKey?: string;
  ai?: "claude" | "codex" | "none";
  claudeModel?: string;
  codexModel?: string;
  voyageKey?: string;
  noVoyage: boolean;
  language?: string;
  summaryLanguage?: string;
  selfName?: string;
  updateToken?: string;
  /** true: add ~/.local/bin to PATH in the shell rc without asking; false: never; undefined: ask (interactive). */
  addToPath?: boolean;
  /** Install this release even though update.json blocks it (the user rolled back from it, or it did not start). */
  allowBlocked?: boolean;
}

export interface InstallDeps {
  io: Output;
  env: Env;
  home: string;
  now: () => Date;
  seams: LifecycleSeams;
}

class InstallError extends Error {}

/** Why `path` holds nothing but lowercase language codes we speak, or null. */
function languageProblem(value: string): string | null {
  return /^(ru|en)$/.test(value) ? null : `language must be ru or en, got "${value}"`;
}

function rawConfigFile(path: string): Record<string, unknown> {
  const value = readJsonFile<Record<string, unknown>>(path);
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : {};
}

const has = (raw: Record<string, unknown>, key: string) => raw[key] !== undefined && raw[key] !== null && raw[key] !== "";

/** A `--channel main` build (`X.Y.Z-main.<sha>`): ordered by nothing meaningful against a release or another main build. */
const isMainBuild = (version: string) => /-main\./.test(version);

/** Why update.json blocks `version`, in words. */
function blockedReason(state: UpdateStateFile, version: string): string {
  const view = updateView(state);
  if (view.rollback?.from === version) return `you rolled back from it to ${view.rollback.to}`;
  if (view.revert?.version === version) return `${view.revert.reason}; it was reverted to ${view.revert.from}`;
  return "you rolled back from it, or it did not start after an update";
}

export async function runInstall(opts: InstallOptions, deps: InstallDeps): Promise<number> {
  try {
    return await install(opts, deps);
  } catch (error) {
    deps.io.err(`error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

async function install(opts: InstallOptions, deps: InstallDeps): Promise<number> {
  const { io, env, home, seams } = deps;
  const ask = seams.interactive && !opts.yes;
  const say = (line = "") => io.out(line);
  const step = (title: string) => say(`\n== ${title}`);

  // 1. preflight ------------------------------------------------------------------------------------------------
  if (seams.uid === 0) throw new InstallError("do not install as root: run ./install.sh as yourself (it installs into your home)");
  if (seams.platform !== "darwin" && seams.platform !== "linux") throw new InstallError(`Meet Assistant runs on macOS and Linux, not ${seams.platform}`);
  const release = readReleaseInfo(seams.releaseDir);
  if (release === null) throw new InstallError(`${seams.releaseDir} is not a release: run ./install.sh from your clone (or ./install.sh --channel main for the source)`);
  const paths = resolvePaths(env, home);
  if (seams.platform === "darwin") {
    for (const path of [paths.dataRoot, paths.configDir]) {
      const problem = protectedMacPath(path, home);
      if (problem !== null) throw new InstallError(problem);
    }
  }
  const serviceKind: ServiceKind = opts.noService ? "none" : defaultServiceKind(seams.platform);
  if (serviceKind === "systemd" && !(await systemdUserAvailable(seams.run))) {
    throw new InstallError("`systemctl --user` does not answer in this session (a container, WSL without systemd, or a su/sudo shell). "
      + "Run the installer in your desktop session, or pass --no-service and run `meet-assistant daemon` yourself.");
  }
  mkdirSync(paths.dataRoot, { recursive: true, mode: 0o700 });
  chmodSync(paths.dataRoot, 0o700);

  return withLock(paths.locksDir, "install", "install", async () => {
    say(`Meet Assistant ${release.version} → ${paths.dataRoot}`);

    let previous = readInstallRecord(paths.installJson);
    if (previous.kind === "legacy") {
      const aside = setAsideLegacyRecord(paths.installJson);
      say(`An older meet-assistant install manifest was moved to ${aside}.`);
      previous = { kind: "none" };
    }
    const record = previous.kind === "ok" ? previous.record : null;
    const active = readLink(paths.currentLink);
    const activeVersion = active === null ? null : active.split("/").pop()!;
    // Never a silent downgrade of a release; a main-channel build on either side is an explicit developer choice.
    if (activeVersion !== null && isCompleteRelease(join(paths.versionsDir, activeVersion)) && !isMainBuild(activeVersion)
      && !isMainBuild(release.version) && compareVersions(activeVersion, release.version) > 0) {
      throw new InstallError(`Meet Assistant ${activeVersion} is installed, newer than this ${release.version}: `
        + "run `meet-assistant install --repair`, or update your clone (git pull) and run ./install.sh again");
    }
    // A version the user rolled back from, or one that did not start after an update, is switched to only on request
    // (./install.sh skips it by itself; this covers the bundle run directly). Repairing it while it runs is fine.
    const updates = readUpdateState(paths.stateDir);
    if (activeVersion !== release.version && blockedVersions(updates).includes(release.version) && !opts.allowBlocked) {
      throw new InstallError(`Meet Assistant ${release.version} is blocked on this machine (${blockedReason(updates, release.version)}): `
        + "./install.sh --allow-blocked (or install --allow-blocked) installs it anyway");
    }

    // 2. the release repository -------------------------------------------------------------------------------
    let origin = record?.source ?? null;
    if (opts.source !== undefined) {
      step("Release repository");
      origin = await mirrorRepository(opts.source, paths, deps);
      say(`updates come from ${maskCredentials(origin)} (mirror: ${paths.repoGit})`);
    }

    // 3. settings ----------------------------------------------------------------------------------------------
    step("Settings");
    const configured = loadConfig({ env, home });
    if (configured.error !== null) throw new InstallError(`${configured.error} Fix or remove it, then run the installer again.`);
    const raw = rawConfigFile(configured.configPath);
    const patch: Record<string, unknown> = {};
    const captured = await captureLoginEnv(seams.run, env);
    patch.ai_env = captured.values;
    if (!captured.fromShell) say(`Could not read your login shell's environment (${env.SHELL ?? "no $SHELL"}); using this terminal's.`);
    const aiEnv: Env = { ...env, ...captured.values };
    if (captured.values.CLAUDE_CONFIG_DIR) patch.claude_config_dir = captured.values.CLAUDE_CONFIG_DIR;
    if (captured.values.CODEX_HOME) patch.codex_home = captured.values.CODEX_HOME;

    await askDeepinfra(opts, deps, ask, configured, raw, patch);
    await askAi(opts, deps, ask, configured, raw, patch, aiEnv);
    await askVoyage(opts, deps, ask, configured, raw, patch);
    for (const [flag, key, question] of [
      [opts.language, "language", "Language most of your calls are in (ru/en)"],
      [opts.summaryLanguage, "output_language", "Language for AI notes (ru/en)"],
    ] as const) {
      if (flag !== undefined) {
        const problem = languageProblem(flag);
        if (problem !== null) throw new InstallError(problem);
        patch[key] = flag;
      } else if (!has(raw, key)) {
        const answer = ask ? (await seams.prompt(question, { default: "ru" })).trim().toLowerCase() : "ru";
        patch[key] = languageProblem(answer) === null ? answer : "ru";
      }
    }
    if (opts.selfName !== undefined) patch.self_name = opts.selfName;
    if (opts.updateToken !== undefined) patch.update_token = opts.updateToken;
    if (opts.noExtensionKey) patch.extension_key = false;

    // 4. secret, port, extension directory ------------------------------------------------------------------------
    const secret = adoptOrCreateSecret(opts, paths);
    const port = await choosePort(opts, raw, configured, secret, deps);
    patch.port = port;
    const extensionDir = await chooseExtensionDir(opts, raw, configured, paths, deps, record);
    // Saved even when it is the default: a later run (or a Chromium that appears since) must never move it.
    patch.extension_dir = extensionDir;
    if (seams.platform === "darwin") {
      const problem = protectedMacPath(extensionDir, home);
      if (problem !== null) throw new InstallError(problem);
    }
    const foreign = foreignDirectoryProblem(extensionDir);
    if (foreign !== null) throw new InstallError(foreign);
    saveConfig(configured.configPath, patch);
    const cfg = loadConfig({ env, home });
    say(`settings saved in ${cfg.configPath}`);

    // 5. files -------------------------------------------------------------------------------------------------
    step("Files");
    const versionDir = placeRelease(release, paths, deps, opts.channel, origin);
    const bootSource = existsSync(join(seams.releaseDir, BOOT_FILE)) ? join(seams.releaseDir, BOOT_FILE) : join(seams.releaseDir, "boot", "boot.js");
    const boot = readFileSync(bootSource, "utf8");
    if (readTextFile(paths.bootJs) !== boot) writeFileAtomic(paths.bootJs, boot, 0o644);
    const override = bunOverride(env);
    const bunFor = bunForRelease({
      runtimeDir: paths.runtimeDir, fetch: seams.fetch, run: seams.run, log: say, override,
      platform: seams.platform, arch: seams.arch, readFile: seams.readFile, exists: seams.exists,
    });
    await bunFor(release.bun);
    const switching = activeVersion !== null && activeVersion !== release.version;
    if (switching && serviceKind !== "none" && !(await confirmSwitch(deps, ask, paths, cfg, secret))) return 1;
    if (switching && serviceKind === "none" && await hello({ port, secret, fetch: seams.fetch }) === "ours") {
      // Nothing restarts a daemon the user runs by hand: it would keep serving the old version while the extension is
      // refilled for the new one (the extension reloads into a build the daemon does not answer, again and again).
      // One started by a service this install removes (--no-service over a service) stops with it.
      if (record?.serviceKind !== "launchd" && record?.serviceKind !== "systemd") {
        throw new InstallError(`Meet Assistant ${activeVersion} is running (\`meet-assistant daemon\`, no service), so it cannot switch to ${release.version} now: `
          + "stop that daemon (Ctrl+C in its terminal), run the installer again, then start `meet-assistant daemon`");
      }
      if (!(await confirmSwitch(deps, ask, paths, cfg, secret))) return 1;
    }
    // A repair of the version already active: the service is reloaded only when something it runs changed (its unit
    // file, the definition it has loaded, the version it runs); and a reload interrupts a call just like a switch.
    let reloadService = true;
    if (!switching && serviceKind !== "none") {
      const plan = await repairPlan(serviceKind, deps, paths, cfg, secret, release.version);
      if (plan === "keep") reloadService = false;
      else if (plan === "ask" && !(await confirmSwitch(deps, ask, paths, cfg, secret, "Repairing restarts the service for a few seconds."))) return 1;
    }
    // The same rule as an update's activation: a snapshot before the real database moves to a newer schema, or no
    // switch at all (nothing below has changed yet when it is refused).
    const snapped = snapshotIfSchemaGrows({
      dbPath: cfg.dbPath, backupsDir: paths.backupsDir, targetSchema: release.schemaVersion,
      label: `${activeVersion ?? "install"}-to-${release.version}`, freeBytes: seams.freeBytes(dirname(cfg.dbPath)), now: deps.now(), log: say,
    });
    if (!snapped.ok) throw new InstallError(`${snapped.error}: free some space and run the installer again`);
    if (snapped.snapshot !== null) say(`snapshot    ${snapped.snapshot} (the database before its schema upgrade)`);
    // Only now: runtime/bun and current always name a pair that was meant to run together.
    linkRuntimeBun(paths.runtimeDir, override ?? privateBunTarget(release.bun));
    say(`runtime     ${paths.runtimeBun} → ${readLink(paths.runtimeBun)}`);
    symlinkAtomic(join("versions", release.version), paths.currentLink);
    say(`release     ${versionDir}`);
    const shim = expectedShim(paths);
    if (readTextFile(paths.shimPath) !== shim) writeFileAtomic(paths.shimPath, shim, 0o755);
    say(`command     ${paths.shimPath}`);
    migrateDatabase(cfg);
    say(`database    ${cfg.dbPath}`);
    const buildId = buildIdFor(release.version, secret, port);
    fillExtension({
      templateDir: join(versionDir, "extension"), outDir: extensionDir, token: secret, linkSecret: linkSecret(secret),
      origin: serviceOrigin(port), buildId, includeKey: cfg.extensionKey, version: release.version,
    });
    say(`extension   ${extensionDir} (${buildId})`);
    const stamp = deps.now().toISOString();
    const next: InstallRecord = {
      schema: 2, product: "meet-assistant", dataRoot: paths.dataRoot, configDir: paths.configDir, version: release.version,
      previousVersion: switching ? activeVersion : record?.previousVersion ?? null, channel: opts.channel,
      source: origin === null ? null : maskCredentials(origin), port, extensionDir, serviceKind, shimPath: paths.shimPath,
      bunOverride: override, installedAt: record?.installedAt ?? stamp, updatedAt: stamp,
    };
    writeInstallRecord(paths.installJson, next);
    // The version installed is the user's choice now: it is not blocked, and a rollback or revert it moved past is
    // settled (the same as a confirmed update).
    const unblocked = unblockVersions(paths.stateDir, [release.version]);
    if (unblocked.length > 0) say(`${release.version} is no longer blocked from updates`);
    const settled = settledNotes(readUpdateState(paths.stateDir), release.version);
    if (Object.keys(settled).length > 0) patchUpdateState(paths.stateDir, settled);

    // 6. service -----------------------------------------------------------------------------------------------
    const address: DaemonAddress = { port, secret, fetch: seams.fetch };
    let running = false;
    if (serviceKind !== "none") {
      step("Service");
      running = await installService(serviceKind, paths, deps, address, reloadService);
    } else {
      await removeService(deps, record);
      say("\nNo service installed (--no-service): run `meet-assistant daemon` in a terminal while you want calls recorded.");
    }

    // 7. MCP ---------------------------------------------------------------------------------------------------
    if (!opts.noMcp) {
      step("Claude Code / Codex");
      const clients: McpClient[] = [];
      const claudePath = cfg.claudePath.startsWith("/") ? cfg.claudePath : whichOn(cfg.claudePath, aiEnv.PATH);
      const codexPath = cfg.codexPath.startsWith("/") ? cfg.codexPath : whichOn(cfg.codexPath, aiEnv.PATH);
      if (claudePath !== null && existsSync(claudePath)) clients.push({ name: "claude", path: claudePath });
      if (codexPath !== null && existsSync(codexPath)) clients.push({ name: "codex", path: codexPath });
      if (clients.length === 0) say("Neither claude nor codex was found: add the MCP server later with `meet-assistant install --repair`.");
      for (const client of clients) say(describeMcp(client, await registerMcp(seams.run, aiEnv, client, paths.shimPath)));
    }

    // 8. Chrome ------------------------------------------------------------------------------------------------
    if (!opts.skipChrome) {
      step("Chrome extension");
      await chromeStep(deps, ask, extensionDir, buildId, running ? address : null);
    }

    // 9. updates, PATH, summary --------------------------------------------------------------------------------
    if (running) {
      step("Updates");
      const check = await callDaemon<{ state?: string; available?: string | null; error?: string | null; failure?: string | null }>(address, "POST", ROUTES.updateCheck, {}, 120_000);
      if (check.ok && check.status === 200) {
        const body = check.body;
        if (body.failure === "auth" || body.failure === "error" || body.state === "error") {
          say(`The service cannot read the release repository: ${body.error}`);
          say("Automatic updates need access without a prompt: create an access token that can read the repository and run");
          say(`  ${paths.shimPath} config set update_token <token>`);
          say(`A deploy token from the project's maintainer works too: ${paths.shimPath} config set update_token <username>:<token>`);
        } else if (body.state === "offline") say(`The release repository is not reachable right now (${body.error}); the service tries again every 6 hours.`);
        else say(`The service reaches the release repository (${body.state}${body.available ? `, ${body.available} available` : ""}).`);
      } else say(`Update check: ${check.ok ? `HTTP ${check.status}` : check.error}`);
    }
    await offerPath(opts, deps, ask, paths);
    summary(deps, next, cfg, running, opts.source);
    return 0;
  });
}

// ---- steps ----------------------------------------------------------------------------------------------------------

async function mirrorRepository(source: string, paths: Paths, deps: InstallDeps): Promise<string> {
  const { run } = deps.seams;
  const env = { ...deps.env, GIT_TERMINAL_PROMPT: "0" };
  const clone = resolve(source);
  const isRepo = await run(["git", "-C", clone, "rev-parse", "--git-dir"], { env, timeoutMs: 30_000 });
  if (isRepo.code !== 0) throw new InstallError(`--source ${clone} is not a git clone`);
  const originUrl = await run(["git", "-C", clone, "remote", "get-url", "origin"], { env, timeoutMs: 30_000 });
  const origin = originUrl.code === 0 && originUrl.stdout.trim() !== "" ? originUrl.stdout.trim() : clone;
  if (!existsSync(paths.repoGit)) {
    const cloned = await run(["git", "clone", "--bare", "--quiet", clone, paths.repoGit], { env, timeoutMs: 300_000 });
    if (cloned.code !== 0) throw new InstallError(failure(cloned, "git clone --bare"));
  }
  const gitDir = ["git", "--git-dir", paths.repoGit];
  const tracking = await run(["git", "-C", clone, "rev-parse", "--verify", "-q", "refs/remotes/origin/master"], { env, timeoutMs: 30_000 });
  const branch = tracking.code === 0 ? "refs/remotes/origin/master" : "refs/heads/master";
  const fetched = await run([...gitDir, "fetch", "--quiet", "--force", "--tags", "--no-write-fetch-head", clone, `+${branch}:refs/remotes/origin/master`], { env, timeoutMs: 300_000 });
  if (fetched.code !== 0) throw new InstallError(failure(fetched, "git fetch (from your clone)"));
  const set = await run([...gitDir, "config", "remote.origin.url", origin], { env, timeoutMs: 30_000 });
  if (set.code !== 0) throw new InstallError(failure(set, "git config remote.origin.url"));
  return origin;
}

async function askDeepinfra(opts: InstallOptions, deps: InstallDeps, ask: boolean, cfg: Config, raw: Record<string, unknown>, patch: Record<string, unknown>): Promise<void> {
  const { io, seams } = deps;
  if (opts.deepinfraKey === undefined && has(raw, "deepinfra_api_key")) {
    io.out("DeepInfra key: kept");
    return;
  }
  // A flag, else MEET_ASSISTANT_DEEPINFRA_API_KEY from the environment (saved to the file: the service does not see this terminal).
  let key = opts.deepinfraKey?.trim() || cfg.deepinfraApiKey;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (key === null && ask) {
      io.out("Speech to text uses your own DeepInfra key (https://deepinfra.com/dash/api_keys).");
      key = (await seams.prompt("DeepInfra API key", { secret: true })).trim() || null;
    }
    if (key === null) {
      io.out("DeepInfra key: not set. Calls are recorded and wait for it: meet-assistant config set deepinfra_api_key <key>");
      return;
    }
    if (opts.noVerify) break;
    const check = await verifyDeepinfraKey(key, seams.fetch);
    if (check.ok) {
      io.out("DeepInfra key: works");
      break;
    }
    io.out(`DeepInfra key: ${check.message}`);
    if (check.kind !== "rejected") break;
    if (!ask) throw new InstallError("the DeepInfra key was rejected");
    key = null;
  }
  if (key !== null) patch.deepinfra_api_key = key;
}

async function askAi(opts: InstallOptions, deps: InstallDeps, ask: boolean, cfg: Config, raw: Record<string, unknown>, patch: Record<string, unknown>, aiEnv: Env): Promise<void> {
  const { io, seams } = deps;
  const claude: ClaudeIdentity | null = await detectClaude(seams.run, aiEnv, has(raw, "claude_path") ? cfg.claudePath : null);
  const codex: CodexIdentity | null = await detectCodex(seams.run, aiEnv, has(raw, "codex_path") ? cfg.codexPath : null);
  io.out(claude === null ? "claude: not found" : describeClaude(claude));
  io.out(codex === null ? "codex: not found" : describeCodex(codex));
  if (claude !== null) patch.claude_path = claude.path;
  if (codex !== null) patch.codex_path = codex.path;

  let choice = opts.ai ?? null;
  if (choice === null && has(raw, "llm_provider")) {
    io.out(`AI notes: ${String(raw.llm_provider)} (kept)`);
  } else {
    const detected = claude?.loggedIn ? "claude" : codex?.loggedIn ? "codex" : claude !== null ? "claude" : codex !== null ? "codex" : "none";
    if (choice === null && ask) {
      const answer = (await seams.prompt("AI notes with claude, codex or none", { default: detected })).trim().toLowerCase();
      choice = answer === "claude" || answer === "codex" || answer === "none" ? answer : detected;
    }
    choice ??= detected;
    patch.llm_provider = choice;
    io.out(`AI notes: ${choice}`);
  }
  if (opts.claudeModel !== undefined) {
    if (isPaidOnlyModel(opts.claudeModel) && !cfg.allowPaidModels) throw new InstallError(`${opts.claudeModel} is billed beyond a subscription; set allow_paid_models to use it`);
    patch.claude_model = opts.claudeModel;
  } else if (!has(raw, "claude_model") && (choice === "claude" || (choice === null && raw.llm_provider === "claude"))) {
    const defaults = claudeDefaultsForPlan(claude?.plan ?? null);
    patch.claude_model = defaults.model;
    patch.claude_effort = defaults.effort;
    io.out(`Claude model: ${defaults.model}, effort ${defaults.effort} (${claude?.plan ?? "unknown"} plan)`);
  }
  if (opts.codexModel !== undefined) patch.codex_model = opts.codexModel;
  if (choice === "codex" && codex?.method === "api-key") io.out("Note: codex is signed in with an API key: summaries are billed per use.");
}

async function askVoyage(opts: InstallOptions, deps: InstallDeps, ask: boolean, cfg: Config, raw: Record<string, unknown>, patch: Record<string, unknown>): Promise<void> {
  const { io, seams } = deps;
  // Word search only is a choice, saved as embed_provider none (the voyage default without a key is a problem doctor
  // and status report). Another provider configured by hand (openai) is not this question's to change.
  const otherProvider = has(raw, "embed_provider") && raw.embed_provider !== "voyage" && raw.embed_provider !== "none";
  const wordSearchOnly = (): void => {
    if (!otherProvider) patch.embed_provider = "none";
  };
  if (opts.noVoyage) {
    wordSearchOnly();
    io.out("Search: word search only (no Voyage key)");
    return;
  }
  if (opts.voyageKey === undefined && has(raw, "voyage_api_key")) {
    io.out("Voyage key: kept");
    return;
  }
  if (opts.voyageKey === undefined && raw.embed_provider === "none" && cfg.voyageApiKey === null) {
    io.out("Search: word search only (kept; --voyage-key adds search by meaning)");
    return;
  }
  let key = opts.voyageKey?.trim() || cfg.voyageApiKey;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (key === null && ask) {
      io.out("Search by meaning sends transcripts, notes and search queries to Voyage AI with your own key (https://dashboard.voyageai.com; Enter skips: word search only, nothing goes to Voyage).");
      key = (await seams.prompt("Voyage API key", { secret: true, default: "" })).trim() || null;
    }
    if (key === null) {
      wordSearchOnly();
      io.out("Search: word search only (add a Voyage key later: meet-assistant config set voyage_api_key <key>, then meet-assistant config set embed_provider voyage)");
      return;
    }
    if (opts.noVerify) break;
    const check = await verifyVoyageKey(key, cfg.embedModel, cfg.embedDim, cfg.embedBaseUrl, seams.fetch);
    io.out(check.ok ? "Voyage key: works" : `Voyage key: ${check.message}`);
    if (check.ok || check.kind !== "rejected") break;
    if (!ask) throw new InstallError("the Voyage key was rejected");
    key = null;
  }
  if (key === null) {
    wordSearchOnly(); // three keys refused
    return;
  }
  patch.voyage_api_key = key;
  if (!otherProvider || opts.voyageKey !== undefined) patch.embed_provider = "voyage";
}

function adoptOrCreateSecret(opts: InstallOptions, paths: Paths): string {
  if (opts.secretFile !== undefined) {
    const adopted = readFileSync(resolve(opts.secretFile), "utf8").trim();
    if (!/^[0-9a-f]{32,256}$/i.test(adopted)) throw new InstallError(`${opts.secretFile} does not hold a hex secret`);
    const existing = loadSecret(paths.secretFile);
    if (existing !== null && existing !== adopted) {
      throw new InstallError(`a different secret already exists at ${paths.secretFile}; remove it first, or drop --secret-file`);
    }
    if (existing === null) writeFileAtomic(paths.secretFile, `${adopted}\n`, 0o600);
    return adopted;
  }
  return createSecretIfMissing(paths.secretFile).secret;
}

async function choosePort(opts: InstallOptions, raw: Record<string, unknown>, cfg: Config, secret: string, deps: InstallDeps): Promise<number> {
  const explicit = opts.port !== undefined || has(raw, "port");
  const first = opts.port ?? cfg.port;
  if (!Number.isInteger(first) || first < 1 || first > 65535) throw new InstallError(`bad port ${first}`);
  const candidates = explicit ? [first] : Array.from({ length: PORT_CANDIDATES }, (_, i) => first + i);
  for (const port of candidates) {
    const who = await hello({ port, secret, fetch: deps.seams.fetch });
    if (who === "down" || who === "ours" || who === "no-secret") {
      if (port !== first) deps.io.out(`Port ${first} is taken by another program: using ${port}.`);
      return port;
    }
  }
  throw new InstallError(explicit
    ? `port ${first} is used by another program; pick another one with --port`
    : `ports ${first}-${first + PORT_CANDIDATES - 1} are all taken; pick one with --port`);
}

/**
 * The directory Chrome loads the extension from, chosen once: the flag, else the configuration, else what install.json
 * recorded (an install from before the choice was saved in the configuration), and only on a first install the
 * platform's default (a visible folder for a confined Chromium on Linux).
 */
async function chooseExtensionDir(opts: InstallOptions, raw: Record<string, unknown>, cfg: Config, paths: Paths, deps: InstallDeps, record: InstallRecord | null): Promise<string> {
  if (opts.extensionDir !== undefined) {
    const dir = resolve(opts.extensionDir);
    if (!isAbsolute(dir)) throw new InstallError("--extension-dir must be a path");
    return dir;
  }
  if (has(raw, "extension_dir") || cfg.extensionDir !== null) return cfg.extensionDir ?? paths.defaultExtensionDir;
  if (record !== null) return record.extensionDir;
  if (deps.seams.platform === "linux") {
    const confined = await confinedChromium({ run: deps.seams.run, exists: deps.seams.exists });
    if (confined !== null) {
      const dir = visibleExtensionDir(deps.home);
      deps.io.out(`Chromium from ${confined} cannot read hidden folders: the extension goes to ${dir}.`);
      return dir;
    }
  }
  return paths.defaultExtensionDir;
}

/** versions/<v> holds this release (copied when the installer runs from elsewhere), with its source.json. */
function placeRelease(release: ReleaseInfo, paths: Paths, deps: InstallDeps, channel: Channel, origin: string | null): string {
  const dir = join(paths.versionsDir, release.version);
  const from = resolve(deps.seams.releaseDir);
  if (from !== resolve(dir) && !(existsSync(dir) && isCompleteRelease(dir) && readReleaseInfo(dir)?.version === release.version)) {
    const partial = `${dir}.partial`;
    rmSync(partial, { recursive: true, force: true });
    mkdirSync(paths.versionsDir, { recursive: true, mode: 0o700 });
    cpSync(from, partial, { recursive: true });
    rmSync(dir, { recursive: true, force: true });
    renameSync(partial, dir);
  }
  if (!existsSync(join(dir, SOURCE_FILE))) {
    writeJsonAtomic(join(dir, SOURCE_FILE), { channel, ref: channel === "main" ? "master" : `v${release.version}`, commit: release.commit ?? null, origin: origin === null ? null : maskCredentials(origin) }, 0o644);
  }
  return dir;
}

async function confirmSwitch(deps: InstallDeps, ask: boolean, paths: Paths, cfg: Config, secret: string, what = "Switching versions restarts the service for a few seconds."): Promise<boolean> {
  const address = { port: cfg.port, secret, fetch: deps.seams.fetch };
  const status = await callDaemon<{ finishing?: { current: string | null; queued: number }; recording?: string[] }>(address, "GET", ROUTES.status);
  const body = status.ok && status.status === 200 && typeof status.body === "object" && status.body !== null ? status.body : null;
  const finishing = body?.finishing ?? { current: null, queued: 0 };
  const verdict = idleVerdict({ recording: recordingNow(body, paths.recordingsDir, deps.now().getTime()) }, finishing);
  if (verdict.idle) return true;
  deps.io.out(`A call is in progress (${verdict.reason}). ${what}`);
  if (!ask) return true;
  const answer = await deps.seams.prompt("Restart it now? (y/N)", { default: "n" });
  if (/^y(es)?$/i.test(answer.trim())) return true;
  deps.io.out("Nothing was changed. Run the installer again after the call.");
  return false;
}

function migrateDatabase(cfg: Config): void {
  if (cfg.dbPath === ":memory:") return;
  mkdirSync(dirname(cfg.dbPath), { recursive: true, mode: 0o700 });
  const db = openDb(cfg.dbPath);
  try {
    migrate(db, { log: () => {} });
  } finally {
    db.close();
  }
  try {
    if ((statSync(cfg.dbPath).mode & 0o077) !== 0) chmodSync(cfg.dbPath, 0o600);
  } catch {
    // a database elsewhere (db_path) that we may not own: leave its mode alone
  }
}

/**
 * What a run over the active version does to a running service: `keep` it (it proves the secret, runs this version,
 * with this unit file loaded as it is), `reload` it (nothing of ours answers: nothing to interrupt), or `ask` first
 * (anything else restarts a daemon that may be recording).
 */
async function repairPlan(kind: ServiceKind, deps: InstallDeps, paths: Paths, cfg: Config, secret: string, version: string): Promise<"keep" | "reload" | "ask"> {
  const address = { port: cfg.port, secret, fetch: deps.seams.fetch };
  if (await hello(address) !== "ours") return "reload";
  const unit = expectedUnit(kind, paths);
  const path = unitPath(kind, deps.home);
  if (unit === null || path === null || readTextFile(path) !== unit) return "ask";
  const manager = { run: deps.seams.run, uid: deps.seams.uid, readFile: () => unit };
  if ((await serviceState(kind, manager, true)).state !== "running") return "ask";
  if (await loadedDefinitionDiffers(kind, manager, deps.home) === true) return "ask";
  const status = await callDaemon<{ version?: string }>(address, "GET", ROUTES.status);
  const runs = status.ok && status.status === 200 && typeof status.body === "object" && status.body !== null ? status.body.version : undefined;
  return runs === version ? "keep" : "ask";
}

async function installService(kind: ServiceKind, paths: Paths, deps: InstallDeps, address: DaemonAddress, reload: boolean): Promise<boolean> {
  const { io, seams, home } = deps;
  const path = unitPath(kind, home)!;
  if (!reload) {
    io.out(`service     ${path} (unchanged; the running service was not restarted)`);
    return true;
  }
  const unit = renderUnit(kind, { dataRoot: paths.dataRoot, bun: paths.runtimeBun, bootJs: paths.bootJs, serviceLog: join(paths.logsDir, "service.out") })!;
  mkdirSync(paths.logsDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(path, unit, 0o644);
  const service = { run: seams.run, uid: seams.uid, sleep: seams.sleep };
  if (kind === "launchd") {
    io.out("macOS may show \"Background Items Added: bun\": that is Meet Assistant's service. Keep it on in System Settings > General > Login Items.");
    await launchdLoad(service, path);
  } else {
    await systemdLoad(service);
  }
  io.out(`service     ${path}`);
  let waited = 0;
  for (;;) {
    const who = await hello(address);
    if (who === "ours") {
      io.out(`The service answers on ${serviceOrigin(address.port)}.`);
      return true;
    }
    if (waited >= SERVICE_WAIT_MS) break;
    waited += 500;
    await seams.sleep(500);
  }
  const state = await serviceState(kind, service, true);
  const out = readTextFile(join(paths.logsDir, "service.out"));
  io.out(`The service did not answer within ${SERVICE_WAIT_MS / 1000} s (${describeServiceState(state)}).`);
  if (out !== null) io.out(`Last lines of ${join(paths.logsDir, "service.out")}:\n${out.trim().split("\n").slice(-10).join("\n")}`);
  io.out("See `meet-assistant logs` and `meet-assistant doctor`.");
  return false;
}

/** --no-service over an install that had one: unload and remove the unit, or it keeps running an unmanaged daemon. */
async function removeService(deps: InstallDeps, record: InstallRecord | null): Promise<void> {
  const service = { run: deps.seams.run, uid: deps.seams.uid, sleep: deps.seams.sleep };
  for (const kind of ["launchd", "systemd"] as const) {
    const path = unitPath(kind, deps.home)!;
    if (!existsSync(path) && record?.serviceKind !== kind) continue;
    try {
      if (kind === "launchd") await launchdUnload(service);
      else await systemdUnload(service);
      rmSync(path, { force: true });
      if (kind === "systemd") await deps.seams.run(["systemctl", "--user", "daemon-reload"], { timeoutMs: 30_000 });
      deps.io.out(`service     removed ${path} (--no-service)`);
    } catch (error) {
      deps.io.out(`The earlier ${kind} service could not be removed (${errorText(error)}): run \`meet-assistant stop\`, or remove ${path}.`);
    }
  }
}

/** What /v2/status says about the extension the daemon last heard from with the bearer. */
export type SeenExtension = NonNullable<ServiceStatusExtras["extension"]>;

/**
 * The installer's "Extension connected": the daemon's last extension is this build (or the daemon's own) and was heard
 * from since the wait began, give or take the worker's half-minute beat. `lastSeen` is optional in the status contract:
 * without it the build alone decides.
 */
export function extensionConnected(extension: SeenExtension | undefined, buildId: string, since: number): boolean {
  if (extension === undefined || (extension.build !== buildId && extension.current !== true)) return false;
  return extension.lastSeen === undefined || extension.lastSeen >= since - EXTENSION_FRESH_MS;
}

async function chromeStep(deps: InstallDeps, ask: boolean, extensionDir: string, buildId: string, address: DaemonAddress | null): Promise<void> {
  const { io, seams, env } = deps;
  const copied = await copyToClipboard(seams.run, seams.platform, env, extensionDir);
  const mac = seams.platform === "darwin";
  io.out("Load the extension into Chrome once (use the Chrome profile you use for Meet):");
  io.out("  1. Open chrome://extensions and turn on Developer mode (top right).");
  io.out("  2. Click \"Load unpacked\".");
  io.out(mac
    ? "  3. In the folder dialog press Cmd+Shift+G, paste the path below, press Enter, then Select."
    : "  3. In the folder dialog press Ctrl+L, paste the path below, press Enter, then Select/Open.");
  io.out(`     ${extensionDir}${copied === null ? "" : "   (copied to the clipboard)"}`);
  io.out("Later updates reload the extension by themselves.");
  if (address === null || !ask) return;
  io.out("Waiting for the extension to connect (up to 10 minutes; press Enter to skip)...");
  let skipped = false;
  const skip = seams.waitForEnter().then(() => {
    skipped = true;
  });
  const since = deps.now().getTime();
  for (let waited = 0; !skipped && waited < EXTENSION_WAIT_MS; waited += 2_000) {
    const status = await callDaemon<{ extension?: SeenExtension }>(address, "GET", ROUTES.status);
    if (status.ok && status.status === 200 && extensionConnected(status.body.extension, buildId, since)) {
      io.out("Extension connected.");
      return;
    }
    await Promise.race([seams.sleep(2_000), skip]);
  }
  io.out(skipped ? "Skipped: `meet-assistant status` shows when the extension connects." : "The extension has not connected yet: `meet-assistant status` shows when it does.");
}

function rcFileFor(shell: string | undefined, home: string, platform: string): { file: string; line: string } {
  const name = (shell ?? "").split("/").pop() ?? "";
  if (name === "fish") return { file: join(home, ".config", "fish", "conf.d", "meet-assistant.fish"), line: "fish_add_path -g $HOME/.local/bin" };
  if (name === "zsh") return { file: join(home, ".zshrc"), line: 'export PATH="$HOME/.local/bin:$PATH"' };
  if (name === "bash") return { file: join(home, platform === "darwin" ? ".bash_profile" : ".bashrc"), line: 'export PATH="$HOME/.local/bin:$PATH"' };
  return { file: join(home, ".profile"), line: 'export PATH="$HOME/.local/bin:$PATH"' };
}

const PATH_MARKER = "# added by meet-assistant install";

async function offerPath(opts: InstallOptions, deps: InstallDeps, ask: boolean, paths: Paths): Promise<void> {
  const bin = dirname(paths.shimPath);
  const onPath = (deps.env.PATH ?? "").split(":").some((dir) => resolve(dir || ".") === bin);
  if (onPath || opts.addToPath === false) return;
  const rc = rcFileFor(deps.env.SHELL, deps.home, deps.seams.platform);
  let yes = opts.addToPath === true;
  if (!yes && ask) {
    const answer = await deps.seams.prompt(`\n${bin} is not on your PATH. Add it in ${rc.file}? (y/N)`, { default: "n" });
    yes = /^y(es)?$/i.test(answer.trim());
  }
  if (!yes) return;
  const current = readTextFile(rc.file) ?? "";
  if (current.includes(PATH_MARKER)) return;
  const separator = current === "" || current.endsWith("\n") ? "" : "\n";
  // Appended in place: a symlinked rc file (home-manager, stow, chezmoi) stays a symlink and keeps its mode. One that
  // cannot be written (a read-only store) is left alone and the line is printed instead.
  try {
    mkdirSync(dirname(rc.file), { recursive: true });
    appendFileSync(rc.file, `${separator}${PATH_MARKER}\n${rc.line}\n`, { mode: 0o644 });
  } catch (error) {
    deps.io.out(`Could not add ${bin} to PATH in ${rc.file} (${errorText(error)}). Add this line to your shell's startup file:`);
    deps.io.out(`  ${rc.line}`);
    return;
  }
  deps.io.out(`Added ${bin} to PATH in ${rc.file} (open a new terminal).`);
}

function summary(deps: InstallDeps, record: InstallRecord, cfg: Config, running: boolean, source: string | undefined): void {
  const { io } = deps;
  const onPath = (deps.env.PATH ?? "").split(":").some((dir) => resolve(dir || ".") === dirname(record.shimPath));
  const command = onPath ? "meet-assistant" : record.shimPath;
  io.out("\n== Done");
  io.out(`Meet Assistant ${record.version} is installed${running ? " and running" : ""}.`);
  io.out(`  data        ${record.dataRoot}`);
  io.out(`  settings    ${cfg.configPath}   (${command} config get|set)`);
  io.out(`  extension   ${record.extensionDir}`);
  io.out(`  service     ${record.serviceKind === "none" ? "none" : record.serviceKind}`);
  io.out(`Check it any time with: ${command} status`);
  if (source !== undefined) io.out(`Updates come from ${record.dataRoot}/repo.git: you may delete the clone ${resolve(source)} if you do not need it.`);
}
