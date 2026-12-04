import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServiceStatusExtras, UpdateProgress } from "../../extension/src/shared";
import type { Config } from "../../src/config";
import { createRegistry, PENDING_STORE, type DaemonContext, type StoreHandle } from "../../src/daemon/main";
import { readyWithoutService, startUpdater, type UpdaterOptions } from "../../src/daemon/updater";
import { buildIdFor, EXTENSION_MARKER, installedBuildId } from "../../src/install/extension-fill";
import { readInstallRecord, writeInstallRecord, type InstallRecord } from "../../src/install/record";
import { patchUpdateState, readActivation, readUpdateState, writeActivation } from "../../src/install/update-state";
import { runProcess, type Run } from "../../src/platform/process";
import { recorderPaths } from "../../src/recorder/paths";
import type { Recorder, RecorderActivity } from "../../src/recorder/service";
import { ROUTES } from "../../src/recorder/wire-contract";
import { buildTemplate } from "../../scripts/build-extension";
import { dataRoot, scratchDir, Upstream, writeRelease, type DataRoot } from "./fixtures";

const dirs: string[] = [];
const registries: ReturnType<typeof createRegistry>[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) for (const stop of registry.stops) stop();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const SECRET = "cd".repeat(32);
let template: string | null = null;
async function extensionTemplate(): Promise<string> {
  if (template === null || !existsSync(template)) {
    template = join(scratchDir("ma-updater-template-", dirs), "extension");
    await buildTemplate(template);
  }
  return template;
}

interface Harness {
  ctx: DaemonContext;
  root: DataRoot;
  registry: ReturnType<typeof createRegistry>;
  logs: string[];
  exits: number[];
  status(): Partial<ServiceStatusExtras>;
  route(method: "POST" | "GET", path: string, body?: unknown): Promise<Response>;
  /** What the fake recorder reports (Recorder.activity()): calls being recorded, the finisher's work. */
  activity: RecorderActivity;
  /** The fake recorder's port: null while it is not bound. */
  http: { port: number | null };
}

async function harness(opts: {
  version: string; current?: string; install?: Partial<InstallRecord> | null; store?: StoreHandle; config?: Partial<Config>;
  /** Release tags in a local upstream the data root's repo.git mirrors. */
  releases?: (upstream: Upstream) => void;
}): Promise<Harness> {
  const home = scratchDir("ma-updater-", dirs);
  let upstream: Upstream | undefined;
  if (opts.releases) {
    upstream = new Upstream(home);
    opts.releases(upstream);
  }
  const root = dataRoot(home, { version: opts.current ?? opts.version }, upstream, opts.config);
  // The running release is versions/<version>, with the real extension template.
  const releaseDir = join(root.paths.versionsDir, opts.version);
  writeRelease(releaseDir, { version: opts.version });
  rmSync(join(releaseDir, "extension"), { recursive: true, force: true });
  cpSync(await extensionTemplate(), join(releaseDir, "extension"), { recursive: true });
  mkdirSync(root.paths.configDir, { recursive: true });
  writeFileSync(root.paths.secretFile, `${SECRET}\n`);
  if (opts.install !== null) {
    writeInstallRecord(root.paths.installJson, {
      schema: 2, product: "meet-assistant", dataRoot: root.paths.dataRoot, configDir: root.paths.configDir,
      version: opts.current ?? opts.version, previousVersion: null, channel: "stable", source: null, port: 27190,
      // A service restarts the daemon after an activation (the tests without one say so).
      extensionDir: root.paths.defaultExtensionDir, serviceKind: "launchd", shimPath: join(home, ".local", "bin", "meet-assistant"),
      bunOverride: null, installedAt: "2026-09-01T00:00:00.000Z", updatedAt: "2026-09-01T00:00:00.000Z",
      ...opts.install,
    });
  }
  const registry = createRegistry();
  registries.push(registry);
  const logs: string[] = [];
  const activity: RecorderActivity = { recording: [], finishing: { current: null, queued: 0 } };
  const http = { port: 27190 as number | null };
  const config = () => root.config;
  const ctx: DaemonContext = {
    env: root.env,
    home,
    paths: root.paths,
    config,
    recorderPaths: recorderPaths(root.paths, root.config),
    recorder: {
      activity: () => structuredClone(activity),
      port: () => http.port,
      http: () => (http.port === null ? { state: "retrying", port: 27190, error: "port 27190 is in use by another program", since: 0, attempts: 3 } : { state: "listening", port: http.port }),
    } as unknown as Recorder,
    log: (line) => logs.push(line),
    build: null,
    store: opts.store ?? PENDING_STORE,
    addStatus: (part) => { registry.statusParts.push(part); },
    addRoute: (method, path, handler) => { registry.routes.set(`${method} ${path}`, handler); },
    onStop: (cleanup) => { registry.stops.push(cleanup); },
  };
  return {
    ctx, root, registry, logs, exits: [], activity, http,
    status: () => Object.assign({}, ...registry.statusParts.map((part) => part())),
    route: async (method, path, body) => {
      const handler = registry.routes.get(`${method} ${path}`);
      if (handler === undefined) throw new Error(`no route ${method} ${path}`);
      const url = new URL(`http://127.0.0.1:27190${path}`);
      return handler(new Request(url, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), url);
    },
  };
}

function options(h: Harness, version: string, over: Partial<UpdaterOptions> = {}): UpdaterOptions {
  return {
    version,
    releaseDir: join(h.root.paths.versionsDir, version),
    timers: false,
    exit: (code) => { h.exits.push(code); },
    now: () => new Date(),
    confirmPollMs: 5,
    idlePollMs: 5,
    ...over,
  };
}

const INSTALL_NOW = new Date("2026-10-08T12:00:00.000Z");
const selftestOk = { code: 0, stdout: "", stderr: "" };
const fixtureRun: Run = async (cmd, opts) => cmd.includes("__selftest") ? selftestOk : runProcess(cmd, opts);

function installOptions(h: Harness, over: Partial<UpdaterOptions> = {}): UpdaterOptions {
  return options(h, "0.9.0", {
    now: () => INSTALL_NOW,
    run: fixtureRun,
    fetch: Object.assign(async () => { throw new Error("unexpected runtime download"); }, { preconnect: () => {} }),
    bunFor: async () => "fixture-bun",
    aiBusy: () => false,
    ...over,
  });
}

function gate(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

async function until(predicate: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !predicate(); i++) await Bun.sleep(25);
  expect(predicate()).toBe(true);
}

test("POST /v2/update/install refuses a checkout or a daemon without a service", async () => {
  for (const mode of ["checkout", "none", "missing"] as const) {
    const h = await harness({ version: "0.9.0", install: mode === "missing" ? null : { serviceKind: "none" } });
    let runs = 0;
    const updater = await startUpdater(h.ctx, installOptions(h, {
      ...(mode === "checkout" ? { releaseDir: join(h.ctx.home, "checkout") } : {}),
      run: async () => { runs++; throw new Error("refused installs must not run git"); },
    }));
    const reply = await h.route("POST", ROUTES.updateInstall, {});
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ state: "refused", error: mode === "checkout"
      ? "Meet Assistant runs from a checkout and doesn't update itself"
      : "No service restarts this daemon, so stop `meet-assistant daemon`, run `meet-assistant update`, then start the daemon again" });
    expect(h.status().update?.selfUpdate).toBe(false);
    expect(h.status().update?.installing).toBeUndefined();
    expect(h.exits).toEqual([]);
    expect(runs).toBe(0);
    updater.stop();
  }
});

test("install reports each step, skips the delay with auto_update off, and never forces activation", async () => {
  const h = await harness({
    version: "0.9.0", config: { autoUpdate: false, autoUpdateDelayHours: 12 },
    releases: (u) => u.release({ version: "0.9.1" }, { taggedAt: new Date(INSTALL_NOW.getTime() - 3600_000) }),
  });
  const check = gate();
  const prepare = gate();
  let checks = 0;
  let selftests = 0;
  let summarizing = false;
  let activationStatus: UpdateProgress | undefined;
  let activationReply: Promise<Response> | undefined;
  const log = h.ctx.log;
  h.ctx.log = (line) => {
    log(line);
    if (line.startsWith("update: current is now")) {
      activationStatus = h.status().update?.installing;
      activationReply = h.route("POST", ROUTES.updateInstall, {});
    }
  };
  const updater = await startUpdater(h.ctx, installOptions(h, {
    aiBusy: () => summarizing,
    exit: (code) => {
      activationStatus = h.status().update?.installing;
      h.exits.push(code);
    },
    run: async (cmd, opts) => {
      if (cmd.includes("ls-remote")) { checks++; await check.promise; }
      if (cmd.includes("__selftest")) { selftests++; await prepare.promise; }
      return fixtureRun(cmd, opts);
    },
  }));
  try {
    const started = await h.route("POST", ROUTES.updateInstall, { now: true });
    expect(h.status().update?.selfUpdate).toBe(true);
    expect(started.status).toBe(202);
    expect(await started.json()).toEqual({ state: "started", step: "checking" });
    await until(() => checks === 1);
    expect(h.status().update?.installing).toEqual({ step: "checking" });
    expect(await (await h.route("POST", ROUTES.updateInstall, {})).json()).toEqual({ state: "started", step: "checking" });
    expect(await updater.tick()).toBeNull();

    check.release();
    await until(() => selftests === 1);
    expect(h.status().update?.installing).toEqual({ step: "preparing", version: "0.9.1" });
    expect(await (await h.route("POST", ROUTES.updateInstall, {})).json()).toEqual({ state: "started", step: "preparing", version: "0.9.1" });
    // A call starts during preparation; even a body asking for --now must wait for it.
    h.activity.recording = ["abc-defg-hij"];
    prepare.release();
    await until(() => h.status().update?.installing?.step === "waiting");
    expect(h.status().update?.installing).toEqual({ step: "waiting", version: "0.9.1", reason: "recording abc-defg-hij" });
    expect(await (await h.route("POST", ROUTES.updateInstall, {})).json()).toEqual({ state: "started", step: "waiting", version: "0.9.1" });
    expect(readUpdateState(h.root.paths.stateDir).pending?.now).toBe(false);
    expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.0");
    expect(h.exits).toEqual([]);

    summarizing = true;
    h.activity.recording = [];
    await until(() => h.status().update?.installing?.reason === "AI notes or the search index are being written");
    expect(h.exits).toEqual([]);
    summarizing = false;
    await until(() => h.exits.length === 1);
    expect(activationStatus).toEqual({ step: "activating", version: "0.9.1" });
    expect(activationReply).toBeDefined();
    const reply = await activationReply!;
    expect(reply.status).toBe(202);
    expect(await reply.json()).toEqual({ state: "started", step: "activating", version: "0.9.1" });
    expect(h.exits).toEqual([0]);
    expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
    expect(readActivation(h.root.paths.stateDir)).toMatchObject({ from: "0.9.0", to: "0.9.1" });
    expect(readUpdateState(h.root.paths.stateDir)).toMatchObject({ checkedAt: INSTALL_NOW.toISOString(), available: "0.9.1" });
    expect(checks).toBe(1);
    expect(selftests).toBe(1);
  } finally {
    updater.stop();
    check.release();
    prepare.release();
  }
}, 30_000);

test.each(["manual", "automatic"])("a %s install shows deferred preparation and its current idle reason", async (mode) => {
  const automatic = mode === "automatic";
  const h = await harness({
    version: "0.9.0", config: { autoUpdate: automatic },
    releases: (u) => u.release({ version: "0.9.1" }, { taggedAt: new Date(INSTALL_NOW.getTime() - 24 * 3600_000) }),
  });
  h.activity.recording = ["abc-defg-hij"];
  let checks = 0;
  let selftests = 0;
  const updater = await startUpdater(h.ctx, installOptions(h, {
    run: async (cmd, opts) => {
      if (cmd.includes("ls-remote")) checks++;
      if (cmd.includes("__selftest")) selftests++;
      return fixtureRun(cmd, opts);
    },
  }));
  if (automatic) await updater.tick();
  else await h.route("POST", ROUTES.updateInstall, {});
  await until(() => h.status().update?.installing?.step === "waiting");
  expect(h.status().update?.installing).toEqual({ step: "waiting", version: "0.9.1", reason: "recording abc-defg-hij" });
  expect(existsSync(join(h.root.paths.versionsDir, "0.9.1.partial"))).toBe(false);
  expect(selftests).toBe(0);
  expect(await (await h.route("POST", ROUTES.updateInstall, {})).json()).toEqual({ state: "started", step: "waiting", version: "0.9.1" });
  h.activity.finishing.current = "abc-defg-hij";
  h.activity.recording = [];
  await until(() => h.status().update?.installing?.reason === "transcribing abc-defg-hij");
  expect(h.exits).toEqual([]);
  h.activity.finishing.current = null;
  await until(() => h.exits.length === 1);
  expect(h.exits).toEqual([0]);
  expect(checks).toBe(1);
  expect(selftests).toBe(1);
  updater.stop();
}, 30_000);

test("install reuses a complete release and waits for idle without preparing it again", async () => {
  const h = await harness({ version: "0.9.0", releases: (u) => u.release({ version: "0.9.1" }) });
  writeRelease(join(h.root.paths.versionsDir, "0.9.1"), { version: "0.9.1" });
  h.activity.recording = ["abc-defg-hij"];
  let archives = 0;
  const updater = await startUpdater(h.ctx, installOptions(h, {
    run: async (cmd, opts) => {
      if (cmd.includes("archive")) archives++;
      return fixtureRun(cmd, opts);
    },
    bunFor: async () => { throw new Error("a complete release needs no Bun download or selftest"); },
  }));
  await h.route("POST", ROUTES.updateInstall, {});
  await until(() => readUpdateState(h.root.paths.stateDir).pending?.version === "0.9.1");
  expect(h.status().update?.installing).toEqual({ step: "waiting", version: "0.9.1", reason: "recording abc-defg-hij" });
  expect(h.exits).toEqual([]);
  h.activity.recording = [];
  await until(() => h.exits.length === 1);
  expect(h.exits).toEqual([0]);
  expect(archives).toBe(0);
  updater.stop();
}, 30_000);

test("install refuses a release that rebuilds the search index and remembers the failure across checks", async () => {
  const h = await harness({ version: "0.9.0", releases: (u) => u.release({ version: "0.9.1", indexScheme: "v3" }) });
  const updater = await startUpdater(h.ctx, installOptions(h));
  await h.route("POST", ROUTES.updateCheck);
  expect(readUpdateState(h.root.paths.stateDir).state).toBe("needs_manual");
  await h.route("POST", ROUTES.updateInstall, {});
  await until(() => h.status().update?.installing?.step === "failed");
  const failed: UpdateProgress = { step: "failed", version: "0.9.1", error: "0.9.1 rebuilds the search index (every call is embedded again): run meet-assistant update" };
  expect(h.status().update?.installing).toEqual(failed);
  expect(readUpdateState(h.root.paths.stateDir)).toMatchObject({ state: "needs_manual", available: "0.9.1", error: "0.9.1 rebuilds the search index (every call is embedded again): run `meet-assistant update`" });
  await h.route("POST", ROUTES.updateCheck);
  expect(h.status().update?.installing).toEqual(failed);
  expect(readdirSync(h.root.paths.versionsDir)).toEqual(["0.9.0"]);
  expect(readUpdateState(h.root.paths.stateDir).pending).toBeUndefined();
  expect(h.exits).toEqual([]);
  updater.stop();
}, 30_000);

test.each([1, 20])("install skips the index-changing newest release and installs the plain release tagged %s hours ago", async (hours) => {
  const h = await harness({
    version: "0.9.0",
    releases: (u) => {
      u.release({ version: "0.9.1" }, { taggedAt: new Date(INSTALL_NOW.getTime() - hours * 3600_000) });
      u.release({ version: "0.9.2", indexScheme: "v3" });
    },
  });
  const updater = await startUpdater(h.ctx, installOptions(h));
  await h.route("POST", ROUTES.updateInstall, {});
  await until(() => h.exits.length > 0);
  expect(h.exits).toEqual([0]);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
  expect(existsSync(join(h.root.paths.versionsDir, "0.9.2"))).toBe(false);
  updater.stop();
}, 30_000);

test.each(["install", "timer"])("%s waits for the running activation to confirm before checking and preparing", async (mode) => {
  // Tagged relative to INSTALL_NOW, not the wall clock: the timer installs only a release older than the update delay.
  const h = await harness({ version: "0.9.1", releases: (u) => u.release({ version: "0.9.2" }, { taggedAt: new Date(INSTALL_NOW.getTime() - 48 * 3600_000) }) });
  writeActivation(h.root.paths.stateDir, pendingActivation());
  let state: "starting" | "ok" = "starting";
  h.ctx.store = { db: () => null, state: () => ({ state }), onIngested: () => {} };
  let checks = 0;
  let selftests = 0;
  const prepare = gate();
  const updater = await startUpdater(h.ctx, installOptions(h, {
    version: "0.9.1", releaseDir: join(h.root.paths.versionsDir, "0.9.1"),
    run: async (cmd, opts) => {
      if (cmd.includes("ls-remote")) checks++;
      if (cmd.includes("__selftest")) { selftests++; await prepare.promise; }
      return fixtureRun(cmd, opts);
    },
  }));
  const tick = mode === "timer" ? updater.tick() : null;
  try {
    if (mode === "install") {
      expect(await (await h.route("POST", ROUTES.updateInstall, {})).json()).toEqual({ state: "started", step: "waiting" });
      expect(h.status().update?.installing).toEqual({ step: "waiting", reason: "the running version is still starting" });
    }
    await Bun.sleep(30);
    expect(checks).toBe(0);
    expect(selftests).toBe(0);
    expect(readActivation(h.root.paths.stateDir)).toMatchObject({ to: "0.9.1" });
    expect(h.exits).toEqual([]);
    state = "ok";
    expect(await updater.confirmed).toBe(true);
    await until(() => selftests === 1);
    expect(existsSync(join(h.root.paths.versionsDir, "0.9.2.partial", "release.json"))).toBe(true);
    expect(h.status().update?.installing).toEqual({ step: "preparing", version: "0.9.2" });
    prepare.release();
    await tick;
    await until(() => h.exits.length === 1);
    expect(h.exits).toEqual([0]);
    expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.2");
    expect(checks).toBe(1);
  } finally {
    prepare.release();
    updater.stop();
  }
}, 30_000);

test.each(["install", "timer", "pending"])("%s never installs when confirmation fails", async (mode) => {
  const h = await harness({ version: "0.9.1" });
  const activation = pendingActivation();
  writeActivation(h.root.paths.stateDir, activation);
  if (mode === "pending") {
    writeRelease(join(h.root.paths.versionsDir, "0.9.2"), { version: "0.9.2" });
    patchUpdateState(h.root.paths.stateDir, { pending: { version: "0.9.2", preparedAt: INSTALL_NOW.toISOString() } });
  }
  let time = INSTALL_NOW.getTime();
  let runs = 0;
  const updater = await startUpdater(h.ctx, installOptions(h, {
    version: "0.9.1", releaseDir: join(h.root.paths.versionsDir, "0.9.1"), now: () => new Date(time), storeStartCapMs: 100,
    run: async () => { runs++; throw new Error("must not run git before confirmation"); },
  }));
  const tick = mode === "timer" ? updater.tick() : null;
  if (mode === "install") await h.route("POST", ROUTES.updateInstall, {});
  time += 101;
  expect(await updater.confirmed).toBe(false);
  if (tick !== null) expect(await tick).toBeNull();
  await until(() => h.status().update?.installing === undefined);
  expect(runs).toBe(0);
  expect(h.exits).toEqual([1]);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
  expect(readActivation(h.root.paths.stateDir)).toEqual(activation);
  updater.stop();
});

test("tryActivate refuses even a forced switch while the running activation is unconfirmed", async () => {
  const h = await harness({ version: "0.9.1" });
  const activation = pendingActivation();
  writeActivation(h.root.paths.stateDir, activation);
  writeRelease(join(h.root.paths.versionsDir, "0.9.2"), { version: "0.9.2" });
  patchUpdateState(h.root.paths.stateDir, { pending: { version: "0.9.2", preparedAt: INSTALL_NOW.toISOString() } });
  const updater = await startUpdater(h.ctx, options(h, "0.9.1"));
  for (const force of [false, true]) {
    expect(await updater.tryActivate(force)).toEqual({ ok: false, reason: "the running version is still starting" });
    expect(readActivation(h.root.paths.stateDir)).toEqual(activation);
    expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
  }
  expect(h.exits).toEqual([]);
  updater.stop();
});

test("the CLI's activate during an unconfirmed activation waits for the confirm, then switches, even with --now", async () => {
  const h = await harness({ version: "0.9.1" });
  writeActivation(h.root.paths.stateDir, pendingActivation());
  let state: "starting" | "ok" = "starting";
  h.ctx.store = { db: () => null, state: () => ({ state }), onIngested: () => {} };
  writeRelease(join(h.root.paths.versionsDir, "0.9.2"), { version: "0.9.2" });
  const updater = await startUpdater(h.ctx, installOptions(h, { version: "0.9.1", releaseDir: join(h.root.paths.versionsDir, "0.9.1") }));
  try {
    const reply = await h.route("POST", ROUTES.updateActivate, { version: "0.9.2", now: true });
    expect(reply.status).toBe(202);
    expect(await reply.json()).toEqual({ version: "0.9.2", state: "waiting", reason: "the running version is still starting" });
    await Bun.sleep(300); // past the route's own 200 ms, and many idle polls
    expect(h.exits).toEqual([]);
    expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
    expect(h.status().update?.installing).toMatchObject({ step: "waiting", version: "0.9.2", reason: "the running version is still starting" });
    state = "ok";
    expect(await updater.confirmed).toBe(true);
    // The confirm prunes old versions, never the one waiting for its activation.
    await until(() => h.exits.length === 1);
    expect(h.exits).toEqual([0]);
    expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.2");
  } finally {
    updater.stop();
  }
}, 30_000);

test("a failed prepare reports its error, and a second install request starts a new attempt", async () => {
  const h = await harness({ version: "0.9.0", releases: (u) => u.release({ version: "0.9.1" }) });
  let selftests = 0;
  const updater = await startUpdater(h.ctx, installOptions(h, {
    run: async (cmd, opts) => {
      if (cmd.includes("__selftest") && ++selftests === 1) return { code: 1, stdout: "", stderr: "migration failed on fixture data" };
      return fixtureRun(cmd, opts);
    },
  }));
  await h.route("POST", ROUTES.updateInstall, {});
  await until(() => h.status().update?.installing?.step === "failed");
  const failed: UpdateProgress = { step: "failed", version: "0.9.1", error: "selftest of 0.9.1 failed: migration failed on fixture data" };
  expect(h.status().update?.installing).toEqual(failed);
  expect(h.exits).toEqual([]);
  expect(readdirSync(h.root.paths.versionsDir)).toEqual(["0.9.0"]);
  await h.route("POST", ROUTES.updateCheck);
  expect(h.status().update?.installing).toEqual(failed);
  const retry = await h.route("POST", ROUTES.updateInstall, {});
  expect(retry.status).toBe(202);
  expect(await retry.json()).toEqual({ state: "started", step: "checking" });
  expect(h.status().update?.installing).toEqual({ step: "checking" });
  await until(() => h.exits.length === 1);
  expect(selftests).toBe(2);
  expect(h.exits).toEqual([0]);
  updater.stop();
}, 30_000);

test("install waits for a timer check already fetching and excludes blocked releases", async () => {
  const h = await harness({
    version: "0.9.0",
    releases: (u) => {
      u.release({ version: "0.9.1" }, { taggedAt: new Date(INSTALL_NOW.getTime() - 24 * 3600_000) });
      u.release({ version: "0.9.2" }, { taggedAt: new Date(INSTALL_NOW.getTime() - 24 * 3600_000) });
    },
  });
  patchUpdateState(h.root.paths.stateDir, { blocked: ["0.9.2"] });
  const fetching = gate();
  let fetches = 0;
  let checks = 0;
  let selftests = 0;
  const updater = await startUpdater(h.ctx, installOptions(h, {
    run: async (cmd, opts) => {
      if (cmd.includes("ls-remote")) checks++;
      if (cmd.includes("fetch") && ++fetches === 1) await fetching.promise;
      if (cmd.includes("__selftest")) selftests++;
      return fixtureRun(cmd, opts);
    },
  }));
  const tick = updater.tick();
  try {
    await until(() => fetches === 1);
    const reply = await h.route("POST", ROUTES.updateInstall, {});
    expect(reply.status).toBe(202);
    expect(await reply.json()).toEqual({ state: "started", step: "checking" });
    await Bun.sleep(30);
    expect(h.status().update?.installing).toEqual({ step: "checking" });
    expect(checks).toBe(1);
    expect(fetches).toBe(1);
    expect(await updater.tick()).toBeNull();
    fetching.release();
    await tick;
    await until(() => h.exits.length === 1);
    expect(checks).toBe(2);
    expect(fetches).toBe(2);
    expect(selftests).toBe(1);
    expect(h.exits).toEqual([0]);
    expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
    expect(existsSync(join(h.root.paths.versionsDir, "0.9.2"))).toBe(false);
  } finally {
    updater.stop();
    fetching.release();
    await tick;
  }
}, 30_000);

test("install reports an unavailable repository as failed", async () => {
  const h = await harness({ version: "0.9.0" });
  const updater = await startUpdater(h.ctx, installOptions(h));
  const reply = await h.route("POST", ROUTES.updateInstall, {});
  expect(reply.status).toBe(202);
  expect(await reply.json()).toEqual({ state: "started", step: "checking" });
  await until(() => h.status().update?.installing?.step === "failed");
  expect(h.status().update?.installing).toEqual({ step: "failed", error: "no release repository: install with ./install.sh from a clone" });
  expect(h.exits).toEqual([]);
  updater.stop();
});

test.each(["install", "check", "timer"])("a successful check via %s finding nothing newer clears a masked install failure", async (action) => {
  const h = await harness({ version: "0.9.0", releases: (u) => u.release({ version: "0.9.0" }) });
  let offline = true;
  const updater = await startUpdater(h.ctx, installOptions(h, {
    run: async (cmd, opts) => cmd.includes("ls-remote") && offline
      ? { code: 128, stdout: "", stderr: "Could not resolve host: https://user:secret@example.invalid/repo.git" }
      : fixtureRun(cmd, opts),
  }));
  await h.route("POST", ROUTES.updateInstall, {});
  await until(() => h.status().update?.installing?.step === "failed");
  const error = h.status().update?.installing?.error;
  expect(error).toContain("Could not resolve host");
  expect(error).not.toContain("secret");
  offline = false;
  if (action === "timer") await updater.tick();
  else await h.route("POST", action === "install" ? ROUTES.updateInstall : ROUTES.updateCheck, {});
  await until(() => h.status().update?.state === "up_to_date" && h.status().update?.installing === undefined);
  expect(h.status().update).not.toHaveProperty("installing");
  expect(h.exits).toEqual([]);
  updater.stop();
}, 30_000);

test("reconcile fills the extension for this machine, writes the shim, and records the version in install.json", async () => {
  const h = await harness({ version: "0.9.1", current: "0.9.1", install: { version: "0.9.0", serviceKind: "none" } });
  const updater = await startUpdater(h.ctx, options(h, "0.9.1"));
  const extensionDir = h.root.paths.defaultExtensionDir;
  expect(updater.reconcile).toMatchObject({ extension: "filled", shim: "written", unit: "skipped", buildId: buildIdFor("0.9.1", SECRET, 27190) });
  expect(installedBuildId(extensionDir)).toBe(buildIdFor("0.9.1", SECRET, 27190));
  expect(existsSync(join(extensionDir, EXTENSION_MARKER))).toBe(true);
  expect(readFileSync(join(extensionDir, "worker.js"), "utf8")).toContain(SECRET);
  expect(JSON.parse(readFileSync(join(extensionDir, "manifest.json"), "utf8")).version_name).toBe("0.9.1");
  const shim = readFileSync(join(h.ctx.home, ".local", "bin", "meet-assistant"), "utf8");
  expect(shim).toContain(`exec '${h.root.paths.runtimeBun}' '${h.root.paths.bootJs}' "$@"`);
  const record = readInstallRecord(h.root.paths.installJson);
  expect(record.kind === "ok" && record.record).toMatchObject({ version: "0.9.1", previousVersion: "0.9.0" });
  // A second start changes nothing but the (identical) extension files.
  const again = await startUpdater(h.ctx, options(h, "0.9.1"));
  expect(again.reconcile).toMatchObject({ shim: "unchanged" });
  updater.stop();
  again.stop();
});

test("a changed unit file is written but never reloaded from inside the service", async () => {
  const h = await harness({ version: "0.9.1", install: { serviceKind: "systemd" } });
  const updater = await startUpdater(h.ctx, { ...options(h, "0.9.1") });
  expect(updater.reconcile).toMatchObject({ unit: "written", restartRequired: true });
  const unit = readFileSync(join(h.ctx.home, ".config", "systemd", "user", "meet-assistant.service"), "utf8");
  expect(unit).toContain("Restart=always");
  expect(h.logs.join("\n")).toContain("applies after `meet-assistant restart`");
  updater.stop();
});

test("a checkout (no release.json next to the code) reconciles nothing and reports updates off", async () => {
  const h = await harness({ version: "0.9.1" });
  const updater = await startUpdater(h.ctx, { ...options(h, "0.9.1"), releaseDir: join(h.ctx.home, "checkout") });
  expect(updater.reconcile).toBeNull();
  expect(h.status().update).toEqual({ current: "0.9.1", state: "off", error: "running from a checkout", selfUpdate: false });
  updater.stop();
});

test("the new version confirms its activation once the store is up, then prunes old versions", async () => {
  const h = await harness({ version: "0.9.1", current: "0.9.1" });
  for (const old of ["0.8.0", "0.9.0"]) writeRelease(join(h.root.paths.versionsDir, old), { version: old });
  writeActivation(h.root.paths.stateDir, { from: "0.9.0", to: "0.9.1", startedAt: new Date().toISOString(), attempts: 1 });
  let state: "starting" | "ok" = "starting";
  h.ctx.store = { db: () => null, state: () => ({ state }), onIngested: () => {} };
  const updater = await startUpdater(h.ctx, options(h, "0.9.1"));
  await Bun.sleep(30);
  expect(readActivation(h.root.paths.stateDir)?.confirmedAt).toBeUndefined();
  state = "ok";
  expect(await updater.confirmed).toBe(true);
  expect(readActivation(h.root.paths.stateDir)?.confirmedAt).toBeString();
  expect(readdirSync(h.root.paths.versionsDir).sort()).toEqual(["0.9.0", "0.9.1"]);
  expect(h.exits).toEqual([]);
  updater.stop();
});

test("the new version confirms only once its recorder listens; a port never bound exits, so boot.js reverts it", async () => {
  const h = await harness({ version: "0.9.1", current: "0.9.1" });
  writeActivation(h.root.paths.stateDir, pendingActivation());
  h.ctx.store = { db: () => null, state: () => ({ state: "ok" }), onIngested: () => {} };
  h.http.port = null;
  const updater = await startUpdater(h.ctx, options(h, "0.9.1"));
  await Bun.sleep(30);
  expect(readActivation(h.root.paths.stateDir)?.confirmedAt).toBeUndefined();
  h.http.port = 27190;
  expect(await updater.confirmed).toBe(true);
  updater.stop();

  const stuck = await harness({ version: "0.9.1", current: "0.9.1" });
  writeActivation(stuck.root.paths.stateDir, pendingActivation());
  stuck.ctx.store = { db: () => null, state: () => ({ state: "ok" }), onIngested: () => {} };
  stuck.http.port = null;
  const never = await startUpdater(stuck.ctx, { ...options(stuck, "0.9.1"), storeStartCapMs: 30 });
  expect(await never.confirmed).toBe(false);
  expect(stuck.exits).toEqual([1]);
  expect(stuck.logs.join("\n")).toContain("0.9.1 cannot listen on its port (port 27190 is in use by another program); exiting");
  never.stop();
});

test("a new version whose store stays in error exits, so boot.js reverts it", async () => {
  const h = await harness({ version: "0.9.1", current: "0.9.1" });
  writeActivation(h.root.paths.stateDir, { from: "0.9.0", to: "0.9.1", startedAt: new Date().toISOString(), attempts: 1 });
  h.ctx.store = { db: () => null, state: () => ({ state: "error", error: "migration 10 failed" }), onIngested: () => {} };
  const updater = await startUpdater(h.ctx, { ...options(h, "0.9.1"), storeErrorGraceMs: 20 });
  expect(await updater.confirmed).toBe(false);
  expect(h.exits).toEqual([1]);
  expect(h.logs.join("\n")).toContain("cannot open the database (error: migration 10 failed)");
  updater.stop();
});

test("POST /v2/update/activate switches to a prepared version at once when idle, and waits during a call", async () => {
  const h = await harness({ version: "0.9.0", current: "0.9.0" });
  writeRelease(join(h.root.paths.versionsDir, "0.9.1"), { version: "0.9.1" });
  // The recorder stored a batch of this call a moment ago.
  h.activity.recording = ["abc-defg-hij"];
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));

  const busy = await h.route("POST", ROUTES.updateActivate, { version: "0.9.1" });
  expect(busy.status).toBe(202);
  expect(await busy.json()).toEqual({ version: "0.9.1", state: "waiting", reason: "recording abc-defg-hij" });
  await Bun.sleep(300);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.0");
  expect(h.exits).toEqual([]);
  expect(h.status().update).toMatchObject({ current: "0.9.0", state: "available", available: "0.9.1" });

  // The call ends (no batch for two minutes): the next idle poll activates.
  h.activity.recording = [];
  await Bun.sleep(100);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
  expect(h.exits).toEqual([0]);
  expect(readActivation(h.root.paths.stateDir)).toMatchObject({ from: "0.9.0", to: "0.9.1" });
  expect(readUpdateState(h.root.paths.stateDir).pending).toBeNull();
  updater.stop();
});

test("--now activates during a call; a transcription in progress blocks the idle gate", async () => {
  const h = await harness({ version: "0.9.0", current: "0.9.0" });
  writeRelease(join(h.root.paths.versionsDir, "0.9.1"), { version: "0.9.1" });
  h.activity.finishing.current = "abc-defg-hij";
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));
  expect(await updater.tryActivate(false)).toEqual({ ok: false, reason: "nothing prepared" });
  patchUpdateState(h.root.paths.stateDir, { pending: { version: "0.9.1", preparedAt: new Date().toISOString() } });
  expect(await updater.tryActivate(false)).toEqual({ ok: false, reason: "transcribing abc-defg-hij" });
  const forced = await h.route("POST", ROUTES.updateActivate, { now: true });
  expect(await forced.json()).toMatchObject({ version: "0.9.1", state: "activating" });
  await Bun.sleep(300);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
  expect(h.exits).toEqual([0]);
  updater.stop();
});

test("the idle gate also waits for the outbox and an AI pass", async () => {
  const h = await harness({ version: "0.9.0", current: "0.9.0" });
  writeRelease(join(h.root.paths.versionsDir, "0.9.1"), { version: "0.9.1" });
  let ingesting = true;
  let summarizing = true;
  h.ctx.store = { db: () => null, state: () => ({ state: "ok" }), onIngested: () => {}, busy: () => ingesting };
  const updater = await startUpdater(h.ctx, { ...options(h, "0.9.0"), aiBusy: () => summarizing });
  patchUpdateState(h.root.paths.stateDir, { pending: { version: "0.9.1", preparedAt: new Date().toISOString() } });
  expect(await updater.tryActivate(false)).toEqual({ ok: false, reason: "a call is being written into the database" });
  ingesting = false;
  expect(await updater.tryActivate(false)).toEqual({ ok: false, reason: "AI notes or the search index are being written" });
  summarizing = false;
  expect(await updater.tryActivate(false)).toEqual({ ok: true, reason: null });
  expect(h.exits).toEqual([0]);
  updater.stop();
});

test("activate refuses what is not prepared or already running", async () => {
  const h = await harness({ version: "0.9.0" });
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));
  expect((await h.route("POST", ROUTES.updateActivate, {})).status).toBe(409);
  expect(await (await h.route("POST", ROUTES.updateActivate, { version: "0.9.5" })).json()).toEqual({ error: "0.9.5 is not prepared" });
  expect(await (await h.route("POST", ROUTES.updateActivate, { version: "0.9.0" })).json()).toEqual({ error: "0.9.0 is already running" });
  updater.stop();
});

test("POST /v2/update/check reports what the daemon's own git sees", async () => {
  const h = await harness({ version: "0.9.0" });
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));
  const reply = await (await h.route("POST", ROUTES.updateCheck)).json();
  expect(reply).toMatchObject({ current: "0.9.0", state: "off" });
  expect(String(reply.error)).toContain("no release repository");
  updater.stop();
});

test("a version prepared before this start is activated at the first idle moment", async () => {
  const h = await harness({ version: "0.9.0", current: "0.9.0" });
  writeRelease(join(h.root.paths.versionsDir, "0.9.1"), { version: "0.9.1" });
  patchUpdateState(h.root.paths.stateDir, { pending: { version: "0.9.1", preparedAt: new Date().toISOString() } });
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));
  await Bun.sleep(100);
  expect(h.exits).toEqual([0]);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
  updater.stop();
});

test("a blocked pending version is ignored", async () => {
  const h = await harness({ version: "0.9.0", current: "0.9.0" });
  writeRelease(join(h.root.paths.versionsDir, "0.9.1"), { version: "0.9.1" });
  patchUpdateState(h.root.paths.stateDir, { pending: { version: "0.9.1", preparedAt: new Date().toISOString() }, blocked: ["0.9.1"] });
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));
  await Bun.sleep(60);
  expect(h.exits).toEqual([]);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.0");
  updater.stop();
});

test("without a secret the extension is not written and the reason is logged", async () => {
  const h = await harness({ version: "0.9.1" });
  rmSync(h.root.paths.secretFile);
  const updater = await startUpdater(h.ctx, options(h, "0.9.1"));
  expect(updater.reconcile).toMatchObject({ extension: "error", extensionError: "no secret: run meet-assistant install --repair" });
  updater.stop();
});

const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
const pendingActivation = () => ({ from: "0.9.0", to: "0.9.1", startedAt: new Date().toISOString(), attempts: 1 });

test("the placeholder store is not a healthy one: a startStore that threw never confirms, the daemon exits so boot.js reverts", async () => {
  const h = await harness({ version: "0.9.1", current: "0.9.1" });
  writeRelease(join(h.root.paths.versionsDir, "0.9.0"), { version: "0.9.0" });
  writeRelease(join(h.root.paths.versionsDir, "0.8.0"), { version: "0.8.0" });
  writeActivation(h.root.paths.stateDir, pendingActivation());
  // startStore threw before it replaced ctx.store: the context still holds the placeholder.
  expect(h.ctx.store).toBe(PENDING_STORE);
  const updater = await startUpdater(h.ctx, { ...options(h, "0.9.1"), storeStartCapMs: 30 });
  expect(await updater.confirmed).toBe(false);
  expect(h.exits).toEqual([1]);
  expect(readActivation(h.root.paths.stateDir)?.confirmedAt).toBeUndefined();
  // Nothing was pruned: the version boot.js goes back to is still there.
  expect(readdirSync(h.root.paths.versionsDir).sort()).toEqual(["0.8.0", "0.9.0", "0.9.1"]);
  expect(h.logs.join("\n")).toContain("cannot open the database (starting: the store has not started)");
  updater.stop();
});

test("a daemon without a store confirms only when it says so explicitly (storeless)", async () => {
  const h = await harness({ version: "0.9.1", current: "0.9.1" });
  writeActivation(h.root.paths.stateDir, pendingActivation());
  const updater = await startUpdater(h.ctx, { ...options(h, "0.9.1"), storeless: true });
  expect(await updater.confirmed).toBe(true);
  expect(h.exits).toEqual([]);
  updater.stop();
});

test("install.json names the new version only once it is confirmed; the confirm clears an older automatic revert", async () => {
  const h = await harness({ version: "0.9.1", current: "0.9.1", install: { version: "0.9.0", previousVersion: "0.8.0" } });
  writeRelease(join(h.root.paths.versionsDir, "0.9.0"), { version: "0.9.0" });
  writeActivation(h.root.paths.stateDir, pendingActivation());
  patchUpdateState(h.root.paths.stateDir, { lastRevert: { version: "0.9.1", from: "0.9.0", reason: "0.9.1 did not start (3 attempts)", at: hoursAgo(30).toISOString() } });
  let state: "starting" | "ok" = "starting";
  h.ctx.store = { db: () => null, state: () => ({ state }), onIngested: () => {} };
  const updater = await startUpdater(h.ctx, options(h, "0.9.1"));
  // Reconcile ran, but while the activation is pending install.json still names the version that runs if it fails.
  const before = readInstallRecord(h.root.paths.installJson);
  expect(before.kind === "ok" && before.record).toMatchObject({ version: "0.9.0", previousVersion: "0.8.0" });
  state = "ok";
  expect(await updater.confirmed).toBe(true);
  const after = readInstallRecord(h.root.paths.installJson);
  expect(after.kind === "ok" && after.record).toMatchObject({ version: "0.9.1", previousVersion: "0.9.0" });
  expect(readUpdateState(h.root.paths.stateDir).lastRevert).toBeNull();
  updater.stop();
});

test("without a service the daemon never exits to activate: a prepared version is reported with how to switch", async () => {
  const h = await harness({ version: "0.9.0", current: "0.9.0", install: { serviceKind: "none" } });
  writeRelease(join(h.root.paths.versionsDir, "0.9.1"), { version: "0.9.1" });
  patchUpdateState(h.root.paths.stateDir, { pending: { version: "0.9.1", preparedAt: new Date().toISOString() } });
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));
  await Bun.sleep(60);
  expect(h.exits).toEqual([]);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.0");
  expect(h.status().update).toEqual({ current: "0.9.0", state: "available", available: "0.9.1", error: readyWithoutService("0.9.1"), selfUpdate: false });
  expect(await (await h.route("POST", ROUTES.updateInstall, {})).json()).toEqual({ state: "refused", error: readyWithoutService("0.9.1") });
  const refused = await h.route("POST", ROUTES.updateActivate, { version: "0.9.1", now: true });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toContain("no service restarts this daemon");
  expect(await updater.tryActivate(true)).toEqual({ ok: false, reason: readyWithoutService("0.9.1") });
  await Bun.sleep(300);
  expect(h.exits).toEqual([]);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.0");
  updater.stop();
});

test("the timer prepares an automatic release only when no call is recorded, then activates it (with a service)", async () => {
  const h = await harness({
    version: "0.9.0", current: "0.9.0",
    releases: (u) => {
      u.release({ version: "0.9.0" }, { taggedAt: hoursAgo(100) });
      u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20) });
    },
  });
  h.activity.recording = ["abc-defg-hij"];
  const updater = await startUpdater(h.ctx, options(h, "0.9.0", { bunFor: async () => process.execPath }));
  expect((await updater.tick())?.kind).toBe("available");
  // A call is recorded: nothing is extracted or selftested yet.
  expect(existsSync(join(h.root.paths.versionsDir, "0.9.1"))).toBe(false);
  expect(h.logs.join("\n")).toContain("0.9.1 is prepared when no call is recorded (recording abc-defg-hij)");
  h.activity.recording = [];
  for (let i = 0; i < 200 && h.exits.length === 0; i++) await Bun.sleep(25);
  expect(existsSync(join(h.root.paths.versionsDir, "0.9.1", "meet-assistant.js"))).toBe(true);
  expect(h.exits).toEqual([0]);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.1");
  updater.stop();
}, 30_000);

test("without a service the timer prepares the release but never switches", async () => {
  const h = await harness({
    version: "0.9.0", current: "0.9.0", install: { serviceKind: "none" },
    releases: (u) => u.release({ version: "0.9.1" }, { taggedAt: hoursAgo(20) }),
  });
  const updater = await startUpdater(h.ctx, options(h, "0.9.0", { bunFor: async () => process.execPath }));
  expect((await updater.tick())?.kind).toBe("available");
  expect(existsSync(join(h.root.paths.versionsDir, "0.9.1", "meet-assistant.js"))).toBe(true);
  expect(readUpdateState(h.root.paths.stateDir).pending?.version).toBe("0.9.1");
  await Bun.sleep(60);
  expect(h.exits).toEqual([]);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.0");
  expect(h.status().update?.error).toBe(readyWithoutService("0.9.1"));
  updater.stop();
}, 30_000);

test("activate takes only a newer, unblocked release version: no paths, no downgrade, blocked only when allowed", async () => {
  const h = await harness({ version: "0.9.1", current: "0.9.1" });
  for (const v of ["0.8.0", "0.9.2"]) writeRelease(join(h.root.paths.versionsDir, v), { version: v });
  // A complete "release" outside versions/: a traversal must not reach it.
  writeRelease(join(h.root.paths.dataRoot, "x"), { version: "0.9.9" });
  const updater = await startUpdater(h.ctx, options(h, "0.9.1"));
  for (const version of ["../../x", "../x", "latest", 7]) {
    const reply = await h.route("POST", ROUTES.updateActivate, { version });
    expect(reply.status).toBe(400);
  }
  expect((await (await h.route("POST", ROUTES.updateActivate, { version: "0.8.0" })).json()).error).toContain("older than the running 0.9.1");
  patchUpdateState(h.root.paths.stateDir, { blocked: ["0.9.2"] });
  const blocked = await h.route("POST", ROUTES.updateActivate, { version: "0.9.2" });
  expect(blocked.status).toBe(409);
  expect((await blocked.json()).error).toContain("0.9.2 is blocked");
  const allowed = await h.route("POST", ROUTES.updateActivate, { version: "0.9.2", allowBlocked: true });
  expect(allowed.status).toBe(202);
  await Bun.sleep(300);
  expect(readlinkSync(h.root.paths.currentLink)).toBe("versions/0.9.2");
  expect(h.exits).toEqual([0]);
  updater.stop();
});

test("a version taken again with --allow-blocked leaves the blocked list once it confirms, so a later rollback finds it", async () => {
  // The smoke report: 0.9.0 -> 0.9.1, rolled back (0.9.1 blocked), then `update --allow-blocked` activated 0.9.1 again.
  const h = await harness({ version: "0.9.1", current: "0.9.1", install: { version: "0.9.0", previousVersion: "0.9.1" } });
  writeRelease(join(h.root.paths.versionsDir, "0.9.0"), { version: "0.9.0" });
  writeActivation(h.root.paths.stateDir, pendingActivation());
  patchUpdateState(h.root.paths.stateDir, {
    blocked: ["0.8.5", "0.9.1"], state: "up_to_date",
    lastRollback: { from: "0.9.1", to: "0.9.0", at: hoursAgo(2).toISOString() },
  });
  h.ctx.store = { db: () => null, state: () => ({ state: "ok" }), onIngested: () => {} };
  const updater = await startUpdater(h.ctx, options(h, "0.9.1"));
  expect(await updater.confirmed).toBe(true);
  const state = readUpdateState(h.root.paths.stateDir);
  expect(state.blocked).toEqual(["0.8.5"]);
  // The rollback it moved past is settled: status no longer shows it.
  expect(state.lastRollback).toBeNull();
  expect(readActivation(h.root.paths.stateDir)).toMatchObject({ to: "0.9.1", unblocked: ["0.9.1"] });
  expect(h.logs.join("\n")).toContain("update: 0.9.1 confirmed (from 0.9.0); no longer blocked: 0.9.1");
  updater.stop();
});

test("a release that simply runs (confirmed earlier) is never blocked, nor the version its confirmed update came from", async () => {
  // State an older release left: 0.9.1 was confirmed after `update --allow-blocked` without leaving the list, then
  // 0.9.1 -> 0.9.3 was confirmed. A rollback from 0.9.3 found no version to go back to.
  const h = await harness({ version: "0.9.3", current: "0.9.3", install: { version: "0.9.3", previousVersion: "0.9.1" } });
  writeRelease(join(h.root.paths.versionsDir, "0.9.1"), { version: "0.9.1" });
  writeActivation(h.root.paths.stateDir, { from: "0.9.1", to: "0.9.3", startedAt: hoursAgo(3).toISOString(), attempts: 1, confirmedAt: hoursAgo(3).toISOString() });
  patchUpdateState(h.root.paths.stateDir, { blocked: ["0.9.1", "0.9.2"] });
  const updater = await startUpdater(h.ctx, options(h, "0.9.3"));
  expect(await updater.confirmed).toBe(true);
  expect(readUpdateState(h.root.paths.stateDir).blocked).toEqual(["0.9.2"]);
  expect(h.logs.join("\n")).toContain("update: no longer blocked: 0.9.1 (0.9.3 runs, confirmed)");
  updater.stop();

  // After a rollback, the version rolled back to runs; the one left stays blocked.
  const back = await harness({ version: "0.9.1", current: "0.9.1", install: { version: "0.9.1", previousVersion: "0.9.3" } });
  writeActivation(back.root.paths.stateDir, { from: "0.9.3", to: "0.9.1", startedAt: hoursAgo(1).toISOString(), attempts: 0, confirmedAt: hoursAgo(1).toISOString(), rollback: true });
  patchUpdateState(back.root.paths.stateDir, { blocked: ["0.9.3"], lastRollback: { from: "0.9.3", to: "0.9.1", at: hoursAgo(1).toISOString() } });
  const again = await startUpdater(back.ctx, options(back, "0.9.1"));
  expect(readUpdateState(back.root.paths.stateDir)).toMatchObject({ blocked: ["0.9.3"], lastRollback: { from: "0.9.3", to: "0.9.1" } });
  // /v2/status: a rollback is not a failed check.
  expect(back.status().update).toEqual({ current: "0.9.1", state: "checking", selfUpdate: true });
  again.stop();
});

test("/v2/status reports an older boot.js's rollback note as no check failure", async () => {
  const h = await harness({ version: "0.9.0", current: "0.9.0" });
  patchUpdateState(h.root.paths.stateDir, { state: "error", error: "rolled back from 0.9.1 to 0.9.0", blocked: ["0.9.1"] });
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));
  expect(h.status().update).toEqual({ current: "0.9.0", state: "checking", selfUpdate: true });
  patchUpdateState(h.root.paths.stateDir, { state: "error", error: "git ls-remote: Permission denied (publickey)" });
  expect(h.status().update).toEqual({ current: "0.9.0", state: "error", error: "git ls-remote: Permission denied (publickey)", selfUpdate: true });
  updater.stop();
});

test("/v2/status says when the last check ran and when one last reached the repository (the popup waits a day on those)", async () => {
  const h = await harness({ version: "0.9.0", current: "0.9.0" });
  const updater = await startUpdater(h.ctx, options(h, "0.9.0"));
  const checkedAt = "2026-09-28T12:00:00.000Z";
  patchUpdateState(h.root.paths.stateDir, { state: "error", error: "git ls-remote: Permission denied (publickey)", checkedAt });
  // Never reached it: no lastSuccessAt.
  expect(h.status().update).toEqual({ current: "0.9.0", state: "error", error: "git ls-remote: Permission denied (publickey)", checkedAt: Date.parse(checkedAt), selfUpdate: true });
  patchUpdateState(h.root.paths.stateDir, { lastSuccessAt: "2026-09-28T06:00:00.000Z" });
  expect(h.status().update).toMatchObject({ state: "error", checkedAt: Date.parse(checkedAt), lastSuccessAt: Date.parse("2026-09-28T06:00:00.000Z") });
  // A stamp that does not parse is left out rather than sent as NaN.
  patchUpdateState(h.root.paths.stateDir, { lastSuccessAt: "yesterday" });
  expect(h.status().update?.lastSuccessAt).toBeUndefined();
  updater.stop();
});
