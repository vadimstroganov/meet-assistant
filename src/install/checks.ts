// doctor's installation checks (docs/design-v2.md §9): everything between "the files are there" and "the extension
// talks to the daemon", plus what the running daemon says about its own view (the STT key, the AI provider, its
// settings, its store and search), a second daemon standing by, and the last automatic revert or rollback. Each check
// says what is wrong and the command that fixes it. `--deep` adds the two checks that cost a request: one tiny STT
// transcription (0.5 s of silence) and the AI provider's own tiny probe, run exactly as the summarizer would.

import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ServiceStatus } from "../../extension/src/shared";
import type { Config } from "../config";
import type { DoctorCheck } from "../doctor";
import type { Env, Paths } from "../paths";
import { defaultProviderDeps, resolveProvider, type ProviderDeps } from "../llm/select";
import { failure, firstLine, type Run } from "../platform/process";
import { describeServiceState, loadedDefinitionDiffers, renderUnit, serviceState, unitPath } from "../platform/service";
import { TRANSIENT_KINDS } from "../summarize/schema";
import { decodeFlac, encodeFlac } from "../recorder/flac";
import { liveStandby, pidAlive } from "../recorder/instance";
import { serviceOrigin } from "../recorder/paths";
import { pendingRemovalProblems } from "../recorder/remove";
import { deletionStore } from "../recorder/removal-store";
import { loadSecret } from "../recorder/secret";
import { daemonStatus, hello } from "./daemon-client";
import { buildIdFor, EXTENSION_MARKER, installedBuildId } from "./extension-fill";
import { readInstallRecord, servicePort } from "./record";
import { expectedShim } from "./reconcile";
import { BOOT_FILE, readReleaseInfo } from "./release-info";
import { resolveBunTarget, runtimeLinkTarget } from "./runtime";
import { activeVersion } from "./update";
import { readUpdateState, updateView } from "./update-state";
import { detectClaude, verifyDeepinfraKey } from "./wizard";

export interface InstallCheckDeps {
  paths: Paths;
  config: Config;
  home: string;
  env: Env;
  run: Run;
  fetch: typeof fetch;
  uid: number;
  now: () => Date;
  deep: boolean;
  db?: Database | null;
  /** Whether a pid is a live process (the standby daemon's); the real check by default. */
  alive?: (pid: number) => boolean;
  /** What `--deep` builds the AI provider with, over the defaults (tests: a fake child runner). */
  aiDeps?: Partial<ProviderDeps>;
}

const ok = (name: string, detail: string): DoctorCheck => ({ name, ok: true, fatal: false, detail });
const warn = (name: string, detail: string): DoctorCheck => ({ name, ok: false, fatal: false, detail });
const fail = (name: string, detail: string): DoctorCheck => ({ name, ok: false, fatal: true, detail });

function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

async function codecCheck(): Promise<DoctorCheck> {
  try {
    const pcm = new Int16Array(4000);
    for (let i = 0; i < pcm.length; i++) pcm[i] = Math.round(6000 * Math.sin(i / 5));
    const decoded = await decodeFlac(await encodeFlac(pcm));
    const exact = decoded.samples.length === pcm.length && decoded.samples.every((sample, i) => sample === pcm[i]);
    return exact ? ok("codec", "FLAC round trip exact") : fail("codec", "FLAC round trip is not exact: recorded audio would not be kept losslessly");
  } catch (error) {
    return fail("codec", `FLAC codec unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function runInstallChecks(d: InstallCheckDeps): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const deletionCheck = (status?: ServiceStatus | null): void => {
    const problems = status?.deletionProblems ?? pendingRemovalProblems(d.paths.recordingsDir, d.db ? deletionStore(d.db) : undefined);
    if (problems.length) checks.push(warn("deletions", problems.join("; ")));
  };
  const invalidWindow = d.config.warnings.filter(warning => warning.includes("merge_gap_minutes"));
  if (invalidWindow.length) checks.push(warn("rejoins", invalidWindow.join("; ")));
  const read = readInstallRecord(d.paths.installJson);
  if (read.kind !== "ok") {
    checks.push(warn("install", read.kind === "none"
      ? `not installed in ${d.paths.dataRoot} (run ./install.sh from a clone)`
      : read.kind === "legacy"
        ? `${d.paths.installJson} is from the old meet-assistant install: run ./install.sh`
        : `${d.paths.installJson}: ${read.error} (run meet-assistant install --repair)`));
    deletionCheck();
    checks.push(await codecCheck());
    return checks;
  }
  const record = read.record;
  const { paths } = d;
  checks.push(ok("install", `${record.version} (${record.channel}), service ${record.serviceKind}, data ${record.dataRoot}`));

  // release, launcher, runtime, shim
  const current = activeVersion(paths);
  const release = readReleaseInfo(paths.currentLink);
  checks.push(release === null || current === null
    ? fail("release", `${paths.currentLink} does not point at a complete release: run ./install.sh again`)
    : release.version !== current
      ? warn("release", `${paths.currentLink} → versions/${current} holds ${release.version}`)
      : ok("release", `current → versions/${current}`));
  const boot = readText(paths.bootJs);
  const shipped = readText(join(paths.currentLink, BOOT_FILE));
  checks.push(boot === null
    ? fail("launcher", `${paths.bootJs} is missing: run meet-assistant install --repair`)
    : shipped !== null && shipped !== boot
      ? warn("launcher", `${paths.bootJs} differs from the one ${current} ships: run meet-assistant install --repair`)
      : ok("launcher", paths.bootJs));
  const link = runtimeLinkTarget(paths.runtimeDir);
  if (link === null) checks.push(fail("bun", `${paths.runtimeBun} is missing: run ./install.sh again`));
  else {
    const bun = resolveBunTarget(paths.runtimeDir, link);
    const version = await d.run([bun, "--version"], { timeoutMs: 15_000 });
    const reported = version.code === 0 ? firstLine(version.stdout) : null;
    checks.push(reported === null
      ? fail("bun", `${paths.runtimeBun} → ${link} does not run: ${failure(version, "bun --version")}`)
      : release !== null && record.bunOverride === null && reported !== release.bun
        ? warn("bun", `Bun ${reported}, but ${release.version} is pinned to ${release.bun}: run meet-assistant install --repair`)
        : ok("bun", `Bun ${reported} (${link})`));
  }
  const shim = readText(record.shimPath);
  const onPath = (d.env.PATH ?? "").split(":").includes(join(record.shimPath, ".."));
  checks.push(shim !== expectedShim(paths)
    ? warn("command", `${record.shimPath} is ${shim === null ? "missing" : "not ours"}: run ${paths.runtimeBun} ${paths.bootJs} install --repair`)
    : ok("command", `${record.shimPath}${onPath ? "" : " (not on PATH: open a new terminal, or use the full path)"}`));

  // the service
  const unit = unitPath(record.serviceKind, d.home);
  if (unit !== null) {
    const expected = renderUnit(record.serviceKind, { dataRoot: paths.dataRoot, bun: paths.runtimeBun, bootJs: paths.bootJs, serviceLog: join(paths.logsDir, "service.out") });
    const text = readText(unit);
    const manager = { run: d.run, uid: d.uid, readFile: () => text };
    const state = await serviceState(record.serviceKind, manager, text !== null);
    // A unit file a release rewrote applies only once the service manager reloads it (meet-assistant restart does).
    const stale = text !== null && state.state !== "not_loaded" && state.state !== "disabled"
      ? await loadedDefinitionDiffers(record.serviceKind, manager, d.home)
      : null;
    const outdated = text === null ? `${unit} is missing` : text !== expected ? `${unit} is outdated` : null;
    const problems = [
      outdated,
      stale === true ? "the service still runs its previous definition" : null,
      state.state === "running" ? null : describeServiceState(state),
    ].filter((p): p is string => p !== null);
    const fix = outdated !== null ? "meet-assistant install --repair" : stale === true ? "meet-assistant restart" : state.state === "crashing" ? null : "meet-assistant install --repair, or meet-assistant start";
    const detail = `${problems.join("; ")}${fix === null ? "" : ` (${fix})`}`;
    checks.push(problems.length === 0
      ? ok("service", `${describeServiceState(state)}, ${unit}`)
      // A daemon the service manager restarts for ever records nothing: that is not a warning.
      : state.state === "crashing" ? fail("service", detail) : warn("service", detail));
  }

  // the port and the extension
  const secret = loadSecret(paths.secretFile);
  if (secret === null) checks.push(fail("secret", `${paths.secretFile} is missing: run meet-assistant install --repair, then reload the extension`));
  else if ((statSync(paths.secretFile).mode & 0o077) !== 0) checks.push(warn("secret", `${paths.secretFile} is readable by others: chmod 600 it`));
  // The same port status asks: the configuration's (what the daemon binds), install.json's only when it cannot be read.
  const port = servicePort(d.config, record);
  const address = { port, secret, fetch: d.fetch };
  const who = await hello(address);
  checks.push(who === "ours"
    ? ok("port", `127.0.0.1:${port} answers with the shared secret`)
    : who === "foreign"
      ? fail("port", `another program answers on 127.0.0.1:${port}: stop it, or choose another port (config set port N, restart, reload the extension)`)
      : who === "no-secret"
        ? fail("port", "the service runs without its secret: meet-assistant install --repair")
        : warn("port", `nothing answers on 127.0.0.1:${port}: the service is not running (meet-assistant start)`));
  const standby = standbyCheck(paths.stateDir, paths.dataRoot, d.alive ?? pidAlive);
  if (standby !== null) checks.push(standby);
  const extDir = d.config.extensionDir ?? record.extensionDir;
  const built = installedBuildId(extDir);
  const expectedBuild = secret !== null && release !== null ? buildIdFor(release.version, secret, port) : null;
  const worker = readText(join(extDir, "worker.js"));
  const manifest = readText(join(extDir, "manifest.json"));
  const extProblems = [
    built === null ? `${extDir} has no build` : null,
    expectedBuild !== null && built !== null && built !== expectedBuild ? `built as ${built}, expected ${expectedBuild}` : null,
    secret !== null && worker !== null && !worker.includes(secret) ? "its worker holds another secret (the daemon will refuse it)" : null,
    manifest !== null && !manifest.includes(`${serviceOrigin(port)}/*`) ? `its manifest does not allow ${serviceOrigin(port)}` : null,
    existsSync(join(extDir, EXTENSION_MARKER)) ? null : "no marker file (not written by the installer)",
  ].filter((p): p is string => p !== null);
  let connected = "";
  let daemon: ServiceStatus | null = null;
  if (who === "ours") {
    const status = await daemonStatus(address);
    daemon = status.ok && status.status === 200 && typeof status.body === "object" ? status.body : null;
    const seen = daemon?.extension;
    // "unverified" only while nothing verified is known: every worker says hello before its bearer requests.
    connected = seen?.build
      ? `; the daemon last heard from ${seen.build}`
      : seen?.lastSeen !== undefined
        ? "; the daemon last heard from an older build that does not name itself (it reloads itself onto this one)"
        : seen?.unverified
          ? `; an extension${seen.unverified.build ? ` (build ${seen.unverified.build}, unverified)` : ""} only says hello: it does not hold the service's secret`
          : "; the daemon has not heard from it since it started";
    if (daemon?.ai?.identity && ["claude", "auto"].includes(d.config.llmProvider)) {
      const shell = await detectClaude(d.run, { ...d.env, ...d.config.aiEnv }, d.config.claudePath);
      if (shell?.email && !daemon.ai.identity.includes(shell.email)) {
        checks.push(warn("ai identity", `claude is signed in as ${shell.email} in your shell but as ${daemon.ai.identity} for the service (check claude_config_dir / ai_env)`));
      } else if (shell !== null) checks.push(ok("ai identity", `the service and your shell agree: ${daemon.ai.identity}`));
    }
  }
  checks.push(extProblems.length === 0
    ? ok("extension", `${extDir} (${built})${connected}`)
    : warn("extension", `${extProblems.join("; ")}: meet-assistant extension rebuild, then reload it in chrome://extensions${connected}`));
  if (daemon !== null) checks.push(...daemonChecks(daemon, d.now().getTime()));
  deletionCheck(daemon);

  // updates: the last check; a rollback or a revert boot.js noted is its own line, never a failed check
  const update = updateView(readUpdateState(paths.stateDir));
  checks.push(update.state === "error" || update.state === "offline"
    ? warn("updates", `${update.state}: ${update.error ?? "unknown"}${update.checkedAt ? ` (checked ${update.checkedAt})` : ""}`)
    : ok("updates", update.state === null
      ? (update.checkedAt === null ? "not checked yet" : `checked ${update.checkedAt}`)
      : `${update.state}${update.available ? `, ${update.available} available` : ""}${update.checkedAt ? ` (checked ${update.checkedAt})` : ""}`));
  const reverted = update.revert;
  if (reverted !== null) {
    checks.push(warn("last update", `${reverted.reason} and was reverted to ${reverted.from} at ${reverted.at}; it is blocked from automatic updates. See ${join(paths.logsDir, "daemon.log")}; \`meet-assistant update --allow-blocked\` retries it`));
  }
  const rolledBack = update.rollback;
  if (rolledBack !== null) {
    checks.push(ok("rollback", `rolled back from ${rolledBack.from} to ${rolledBack.to} by you${rolledBack.at === null ? "" : ` at ${rolledBack.at}`}; ${rolledBack.from} is not installed automatically (\`meet-assistant update --allow-blocked\` takes it)`));
  }

  checks.push(await codecCheck());

  if (d.deep) {
    const key = d.config.sttProvider === "deepinfra" ? d.config.deepinfraApiKey ?? d.config.sttApiKey : d.config.sttApiKey;
    if (key === null) checks.push(warn("stt probe", "no key to test"));
    else {
      const probe = await verifyDeepinfraKey(key, d.fetch);
      checks.push(probe.ok ? ok("stt probe", "a 0.5 s transcription worked") : probe.kind === "rejected" || probe.kind === "no_balance" ? fail("stt probe", probe.message) : warn("stt probe", probe.message));
    }
    checks.push(await llmProbe(d));
  }
  return checks;
}

/**
 * A second daemon waiting for this data root (state/daemon.json `standby`, while its pid lives): usually a
 * `meet-assistant daemon` started by hand next to the service. It records nothing until the holder stops.
 */
export function standbyCheck(stateDir: string, dataRoot: string, alive: (pid: number) => boolean): DoctorCheck | null {
  const standby = liveStandby(join(stateDir, "daemon.json"), alive);
  if (standby === null) return null;
  const holder = standby.holder === null ? "a daemon that is still starting" : `pid ${standby.holder.pid} (${standby.holder.version})`;
  return warn("standby", `a second daemon (pid ${standby.pid}, ${standby.version}) has waited since ${standby.since} for ${dataRoot}, held by ${holder}: it takes over when that one stops; stop it if you started it by hand`);
}

/**
 * The settings problem the daemon reports (a `config` part of /v2/status, when the running version has one): a file
 * it cannot use is fatal, warnings are not. Read loosely: `{error}`, `{state: "error", message}` or `{warnings}`.
 */
function serviceConfigCheck(part: unknown): DoctorCheck | null {
  if (typeof part !== "object" || part === null) return null;
  const p = part as { state?: unknown; error?: unknown; message?: unknown; warnings?: unknown };
  const text = (value: unknown): string | null => (typeof value === "string" && value.trim() !== "" ? value.trim() : null);
  const error = text(p.error) ?? (p.state === "error" ? text(p.message) ?? "the settings file cannot be used" : null);
  if (error !== null) return fail("service config", `the service reports: ${error} (fix it with meet-assistant config edit)`);
  const warnings = Array.isArray(p.warnings) ? p.warnings.map(text).filter((w): w is string => w !== null) : [];
  return warnings.length > 0 ? warn("service config", `the service reports: ${warnings.join("; ")}`) : null;
}

/**
 * What the running daemon says about its own view: the speech-to-text key (a refused key or an empty balance keeps
 * every call waiting), the AI provider (signed out, out of quota), its settings, its store (ingest) and search (the
 * embedding index). The `stt` and `llm` lines replace doctor's presence-only ones from the configuration.
 */
export function daemonChecks(status: ServiceStatus, now: number): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const configCheck = serviceConfigCheck((status as { config?: unknown }).config);
  if (configCheck !== null) checks.push(configCheck);
  if (status.groupNotesActivationWarning) checks.push(warn("whole-meeting notes", status.groupNotesActivationWarning));
  const stt = status.stt;
  if (stt !== undefined) {
    const keyName = stt.provider === "deepinfra" ? "deepinfra_api_key" : "stt_api_key";
    if (stt.key === "rejected") {
      checks.push(fail("stt", `${stt.provider} refuses the service's key or the balance is empty: recorded calls wait with their audio; check the key or top up the balance, then meet-assistant retry`));
    } else if (stt.key === "missing") {
      checks.push(warn("stt", `${stt.provider}: the service has no key: recorded calls wait with their audio until it is set (meet-assistant config set ${keyName} <key>)`));
    } else {
      checks.push(ok("stt", `${stt.provider}: the service's key is accepted`));
    }
  }
  const ai = status.ai;
  if (ai !== undefined) {
    const who = ai.identity ? ` (${ai.identity})` : "";
    const retry = ai.retryAt !== undefined && ai.retryAt > now ? `; next attempt ${new Date(ai.retryAt).toISOString()}` : "";
    const message = ai.message ? ` — ${ai.message}` : "";
    if (ai.state === "ok") checks.push(ok("llm", `${ai.provider}${who}: ok (the service's view)`));
    else if (ai.state === "off" && ai.provider === "none") checks.push(ok("llm", "off (llm_provider none): calls get no AI notes"));
    else if (ai.state === "off") checks.push(warn("llm", `off${message}: calls get no AI notes`));
    else checks.push(warn("llm", `${ai.provider}${who}: ${ai.state}${message}${retry}; calls wait for notes (after the fix: meet-assistant retry)`));
  }
  const store = status.store;
  if (store !== undefined) {
    const pending = store.pending ? `, ${store.pending} call(s) waiting to be ingested` : "";
    if (store.state === "error") {
      checks.push(warn("store", `${store.error ?? "the database cannot be opened"}${pending}: recording goes on; meet-assistant logs says why`));
    } else if ((store.failed ?? 0) > 0) {
      checks.push(warn("store", `${store.failed} call(s) the database refused${store.error ? ` (${store.error})` : ""}${pending}: see meet-assistant logs, then meet-assistant retry`));
    } else if (store.error) {
      checks.push(warn("store", `${store.error}${pending}`));
    } else {
      checks.push(ok("store", `${store.state}${pending}`));
    }
  }
  const search = status.search;
  if (search !== undefined) {
    const retry = search.retryAt !== undefined && search.retryAt > now ? `; next attempt ${new Date(search.retryAt).toISOString()}` : "";
    if (search.state === "error") {
      checks.push(warn("search", `${search.provider}: ${search.message ?? "semantic search stopped"}; search matches words only until this is fixed${retry}`));
    } else {
      checks.push(ok("search", `${search.provider}: ${search.state}${search.message ? ` (${search.message})` : ""}${retry}`));
    }
  }
  return checks;
}

/**
 * The AI provider's own probe, built from the configuration the way the service builds it (resolveProvider with the
 * same child environment: `auto` picks what the service would pick, the configured model, the isolation flags, no
 * API keys and none of the terminal's CLI settings), so a green probe means notes can be written.
 */
async function llmProbe(d: InstallCheckDeps): Promise<DoctorCheck> {
  const deps = defaultProviderDeps(d.paths.llmWorkDir, { baseEnv: d.env, ...d.aiDeps });
  try {
    const resolution = await resolveProvider(d.config, deps);
    if (resolution.kind === "off") return resolution.provider === "none" ? ok("llm probe", "AI notes are off") : fail("llm probe", resolution.reason);
    if (resolution.kind === "error") return fail("llm probe", resolution.reason);
    const provider = resolution.provider;
    const result = await provider.probe();
    if (result.ok) return ok("llm probe", `${provider.name} answered`);
    const detail = `${provider.name}: ${result.message}`;
    // Busy or rate limited: nothing to fix, the service waits it out.
    return (TRANSIENT_KINDS as readonly string[]).includes(result.kind) ? warn("llm probe", detail) : fail("llm probe", detail);
  } catch (error) {
    return fail("llm probe", error instanceof Error ? error.message : String(error));
  }
}
