import { afterAll, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTemplate } from "../scripts/build-extension";
import { CURRENT_SCHEMA_VERSION } from "../src/db";
import { INDEX_SCHEME } from "../src/core/vectors";
import {
  NO_HOOKS, StandbyAborted, daemonBuildId, guardProcess, pipelineChildEnv, proxyEnv, recorderConfig, startDaemon, statusExtras, type Daemon, type DaemonContext,
} from "../src/daemon/main";
import { buildIdFor, fillExtension, installedBuildId } from "../src/install/extension-fill";
import type { ServiceStatus } from "../extension/src/shared";
import { linkSecret, serviceProof } from "../src/recorder/secret";
import { BUILD_HEADER } from "../src/recorder/wire-contract";
import { VERSION } from "../src/version";
import { REPO_ROOT, testConfig } from "./helpers";

const root = mkdtempSync(join(tmpdir(), "meet-assistant-daemon-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const NONCE = "0123456789abcdef0123";

/**
 * A private machine: its own home, data root and config dir, nothing inherited from the real environment. No AI, no
 * embeddings and no automatic updates are configured (the daemon starts its AI worker and updater by default: nothing
 * may reach a real provider or a remote), and the proxies lead nowhere. `writeConfig` keeps that while a test sets its own keys.
 */
function machine(name: string, secret: string | null) {
  const base = join(root, name);
  const env = {
    HOME: join(base, "home"),
    MEET_ASSISTANT_HOME: join(base, "data"),
    MEET_ASSISTANT_CONFIG_DIR: join(base, "config"),
    MEET_ASSISTANT_EXTENSION_DIR: join(base, "extension"),
    HTTPS_PROXY: "http://127.0.0.1:9",
    HTTP_PROXY: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1,localhost",
  };
  mkdirSync(env.MEET_ASSISTANT_CONFIG_DIR, { recursive: true });
  if (secret !== null) writeFileSync(join(env.MEET_ASSISTANT_CONFIG_DIR, "secret"), `${secret}\n`);
  const configFile = join(env.MEET_ASSISTANT_CONFIG_DIR, "config.json");
  const writeConfig = (values: Record<string, unknown> = {}) => writeFileSync(configFile, JSON.stringify({ llm_provider: "none", embed_provider: "none", auto_update: false, ...values }));
  writeConfig();
  return { env, configFile, writeConfig };
}

async function freePort(): Promise<number> {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("") });
  const port = probe.port!;
  await probe.stop(true);
  return port;
}

const base = (ctx: DaemonContext) => `http://127.0.0.1:${ctx.recorder.port()}`;
const AUTH = { authorization: "Bearer s3cret" };

test("recorderConfig takes the name, the call language, the rejoin window, the STT provider and only that provider's key", () => {
  expect(recorderConfig(testConfig())).toEqual({ selfName: "", language: "ru", apiKey: null, stt: { provider: "deepinfra", model: "openai/whisper-large-v3", baseUrl: null }, mergeGapMinutes: 20 });
  expect(recorderConfig(testConfig({ mergeGapMinutes: 0 })).mergeGapMinutes).toBe(0);
  expect(recorderConfig(testConfig({ selfName: "Vadim Test", language: "en", deepinfraApiKey: "di" }))).toMatchObject({ selfName: "Vadim Test", language: "en", apiKey: "di" });
  expect(recorderConfig(testConfig({ sttProvider: "openai", deepinfraApiKey: "di", sttApiKey: null })).apiKey).toBeNull();
  expect(recorderConfig(testConfig({ sttProvider: "openai", deepinfraApiKey: "di", sttApiKey: "oa", sttModel: "whisper-1", sttBaseUrl: "http://127.0.0.1:9/v1" })))
    .toMatchObject({ apiKey: "oa", stt: { provider: "openai", model: "whisper-1", baseUrl: "http://127.0.0.1:9/v1" } });
  expect(statusExtras(testConfig({ deepinfraApiKey: "di" }), "rejected").stt).toEqual({ provider: "deepinfra", key: "rejected" });
  expect(statusExtras(testConfig(), "rejected").stt).toEqual({ provider: "deepinfra", key: "missing" });
});

test("without a secret the recorder runs but refuses the extension, and never creates one", async () => {
  const { env } = machine("no-secret", null);
  const logs: string[] = [];
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: (l) => logs.push(l) });
  try {
    expect((await fetch(`${base(daemon.ctx)}/v2/hello?nonce=${NONCE}`)).status).toBe(503);
    expect((await fetch(`${base(daemon.ctx)}/v2/status`, { headers: { authorization: "Bearer " } })).status).toBe(401);
    expect(logs.some((l) => l.startsWith("no secret at ") && l.includes("install --repair"))).toBe(true);
    expect(await Bun.file(join(env.MEET_ASSISTANT_CONFIG_DIR, "secret")).exists()).toBe(false);
    expect(daemon.ctx.recorderPaths.callsDir).toBe(join(env.MEET_ASSISTANT_HOME, "recordings"));
  } finally {
    await daemon.stop();
  }
});

test("with a secret: the proof, the running daemon's build (pinned at start), a key set while running is used at once", async () => {
  const { env, writeConfig } = machine("with-secret", "s3cret");
  mkdirSync(env.MEET_ASSISTANT_EXTENSION_DIR, { recursive: true });
  writeFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "build.json"), JSON.stringify({ build: "b-1" }));
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {} });
  try {
    const url = base(daemon.ctx);
    expect(await (await fetch(`${url}/v2/hello?nonce=${NONCE}`)).json()).toEqual({ proof: serviceProof("s3cret", NONCE) });
    const worker = { ...AUTH, [BUILD_HEADER]: "b-1" };
    expect(await (await fetch(`${url}/v2/build`, { headers: worker })).json()).toEqual({ build: "b-1" });
    // A newer extension written into the directory while this daemon runs is the NEXT daemon's build.
    writeFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "build.json"), JSON.stringify({ build: "b-2" }));
    expect(await (await fetch(`${url}/v2/build`, { headers: worker })).json()).toEqual({ build: "b-1" });
    // A worker from before x-ma-build is told what its directory holds: it must never reload into itself forever.
    expect(await (await fetch(`${url}/v2/build`, { headers: AUTH })).json()).toEqual({ build: "b-2" });
    expect(daemon.ctx.build).toBe("b-1");
    const status = async () => (await (await fetch(`${url}/v2/status`, { headers: AUTH })).json()) as ServiceStatus;
    // The store opens on the next turn of the event loop, after every hook has started.
    for (let i = 0; i < 100 && daemon.ctx.store.state().state !== "ok"; i++) await Bun.sleep(5);
    expect(await status()).toMatchObject({ apiKey: false, version: VERSION, language: "ru", stt: { provider: "deepinfra", key: "missing" }, store: { state: "ok" } });
    writeConfig({ deepinfra_api_key: "di-later", self_name: "Vadim Test", language: "en" });
    expect(await status()).toMatchObject({ apiKey: true, language: "en", stt: { provider: "deepinfra", key: "ok" } });
    expect(daemon.ctx.config().selfName).toBe("Vadim Test");
    // The store opened the database at db_path (the data root's calls.db) and migrated it.
    expect(daemon.ctx.store.state()).toEqual({ state: "ok" });
    expect(existsSync(join(env.MEET_ASSISTANT_HOME, "calls.db"))).toBe(true);
    // A web page that points a name of its own at 127.0.0.1 is refused.
    const rebinding = await fetch(`${url}/v2/hello?nonce=${NONCE}`, { headers: { host: `evil.example:${daemon.ctx.recorder.port()}` } });
    expect(rebinding.status).toBe(403);
  } finally {
    await daemon.stop();
  }
  expect(daemon.ctx.store.db()).toBeNull(); // closed on stop
});

test("a release daemon answers its own build id, the one a fill bakes into the extension; only the bearer makes it current", async () => {
  const { env, writeConfig } = machine("release-build", "ab".repeat(32));
  writeConfig({ port: 27190 }); // the configured port names the build; the test binds port 0
  const releaseDir = join(root, "release-build", "release");
  mkdirSync(releaseDir, { recursive: true });
  writeFileSync(join(releaseDir, "release.json"), JSON.stringify({ version: VERSION, schemaVersion: CURRENT_SCHEMA_VERSION, indexScheme: INDEX_SCHEME, bun: "1.3.14" }));
  // What reconcile, install and `extension rebuild` do: the template filled for this secret and port.
  const template = join(root, "release-build", "template");
  await buildTemplate(template);
  const secret = "ab".repeat(32);
  const id = buildIdFor(VERSION, secret, 27190);
  fillExtension({ templateDir: template, outDir: env.MEET_ASSISTANT_EXTENSION_DIR, token: secret, linkSecret: linkSecret(secret), origin: "http://127.0.0.1:27190", buildId: id, includeKey: false, version: VERSION });
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {}, hooks: NO_HOOKS, releaseDir });
  try {
    const url = base(daemon.ctx);
    const bearer = { authorization: `Bearer ${secret}` };
    const worker = { ...bearer, [BUILD_HEADER]: id, origin: "chrome-extension://abc" };
    expect(daemon.ctx.build).toBe(id);
    expect(installedBuildId(env.MEET_ASSISTANT_EXTENSION_DIR)).toBe(id);
    expect(readFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "worker.js"), "utf8")).toContain(JSON.stringify(id));
    const status = async () => ((await (await fetch(`${url}/v2/status`, { headers: bearer })).json()) as ServiceStatus).extension;
    // The worker's hello names its build, but anyone could send that: seen, not connected.
    await fetch(`${url}/v2/hello?nonce=${NONCE}`, { headers: { [BUILD_HEADER]: id, origin: "chrome-extension://abc" } });
    expect(await status()).toEqual({ unverified: { build: id, origin: "chrome-extension://abc", lastSeen: expect.any(Number) } });
    expect(await (await fetch(`${url}/v2/build`, { headers: worker })).json()).toEqual({ build: id });
    expect(await status()).toMatchObject({ build: id, current: true });
    // The files of the NEXT build written while this daemon runs change nothing it answers.
    writeFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "build.json"), JSON.stringify({ build: "0.9.9-00000000" }));
    expect(await (await fetch(`${url}/v2/build`, { headers: worker })).json()).toEqual({ build: id });
  } finally {
    await daemon.stop();
  }
}, 60_000);

test("a release daemon started before its extension dir is filled answers the dir's build until reconcile writes its own", async () => {
  // Found in the migration rehearsal 2026-09-26: the recorder listened 15-50 ms before reconcile filled extension_dir;
  // a worker asking then would reload into the old files (a legacy one, forever).
  const secret = "cd".repeat(32);
  const { env, writeConfig } = machine("release-unfilled", secret);
  writeConfig({ port: 27190 });
  const releaseDir = join(root, "release-unfilled", "release");
  mkdirSync(releaseDir, { recursive: true });
  writeFileSync(join(releaseDir, "release.json"), JSON.stringify({ version: VERSION, schemaVersion: CURRENT_SCHEMA_VERSION, indexScheme: INDEX_SCHEME, bun: "1.3.14" }));
  mkdirSync(env.MEET_ASSISTANT_EXTENSION_DIR, { recursive: true });
  writeFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "build.json"), JSON.stringify({ build: "0.8.0-previous" }));
  const id = buildIdFor(VERSION, secret, 27190);
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {}, hooks: NO_HOOKS, releaseDir });
  try {
    const ask = async (build: string) => (await fetch(`${base(daemon.ctx)}/v2/build`, { headers: { authorization: `Bearer ${secret}`, [BUILD_HEADER]: build } })).json();
    expect(await ask("0.8.0-previous")).toEqual({ build: "0.8.0-previous" }); // no reload into the same old files
    expect(daemon.ctx.recorder.buildAnswer.confirmed()).toBe(false);
    writeFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "build.json"), JSON.stringify({ build: id })); // reconcile, build.json last
    expect(await ask("0.8.0-previous")).toEqual({ build: id });
    expect(daemon.ctx.recorder.buildAnswer.confirmed()).toBe(true);
  } finally {
    await daemon.stop();
  }
});

test("a checkout's daemon reads the dev build's build.json once; without a secret it has no build", async () => {
  const { env } = machine("dev-build", null);
  mkdirSync(env.MEET_ASSISTANT_EXTENSION_DIR, { recursive: true });
  writeFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "build.json"), JSON.stringify({ build: "dev-1" }));
  expect(daemonBuildId({ release: false, version: VERSION, secret: "s", port: 27190, extensionDir: env.MEET_ASSISTANT_EXTENSION_DIR })).toBe("dev-1");
  expect(daemonBuildId({ release: true, version: VERSION, secret: "s", port: 27190, extensionDir: env.MEET_ASSISTANT_EXTENSION_DIR })).toBe(buildIdFor(VERSION, "s", 27190));
  expect(daemonBuildId({ release: true, version: VERSION, secret: null, port: 27190, extensionDir: env.MEET_ASSISTANT_EXTENSION_DIR })).toBeNull();
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {}, hooks: NO_HOOKS, releaseDir: join(root, "dev-build", "no-release") });
  try {
    expect(daemon.ctx.build).toBeNull();
  } finally {
    await daemon.stop();
  }
});

test("the extension a request comes from: its build and origin in status, a second origin sending audio warned about", async () => {
  const { env } = machine("extension", "s3cret");
  mkdirSync(env.MEET_ASSISTANT_EXTENSION_DIR, { recursive: true });
  writeFileSync(join(env.MEET_ASSISTANT_EXTENSION_DIR, "build.json"), JSON.stringify({ build: "b-9" }));
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {} });
  try {
    const url = base(daemon.ctx);
    const worker = (origin: string, build: string) => ({ ...AUTH, origin: `chrome-extension://${origin}`, [BUILD_HEADER]: build });
    const status = async () => (await (await fetch(`${url}/v2/status`, { headers: AUTH })).json()) as ServiceStatus & { extension?: { warning?: string; origins?: number } };
    expect((await status()).extension).toBeUndefined(); // never heard from
    const event = (headers: Record<string, string>) => fetch(`${url}/v2/pcm`, { method: "POST", headers: { ...headers, "x-gmc-meta": "{}" }, body: new Uint8Array(0) });
    await event(worker("aaa", "b-9"));
    expect((await status()).extension).toMatchObject({ build: "b-9", current: true, origins: 1 });
    expect(JSON.parse(readFileSync(join(env.MEET_ASSISTANT_HOME, "state", "extension.json"), "utf8"))).toMatchObject({ build: "b-9", origin: "chrome-extension://aaa", current: true });
    await event(worker("bbb", "b-8"));
    expect((await status()).extension).toMatchObject({ build: "b-8", current: false, origins: 2, warning: expect.stringContaining("2 extensions") });
  } finally {
    await daemon.stop();
  }
});

test("recorder.activity(): a call that stored a batch is being recorded, from memory; the finisher's work beside it", async () => {
  const { env } = machine("activity", "s3cret");
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {}, hooks: NO_HOOKS });
  try {
    expect(daemon.ctx.recorder.activity()).toEqual({ recording: [], finishing: { current: null, queued: 0 } });
    const meta = { type: "pcm", page: "abc-defg-hij", key: "self-1", kind: "self", seq: 0, sampleRate: 16000, t0: Date.now(), samples: 4, rms: [0.2] };
    const stored = await fetch(`${base(daemon.ctx)}/v2/pcm`, { method: "POST", headers: { ...AUTH, "x-gmc-meta": JSON.stringify(meta) }, body: new Uint8Array(new Int16Array([1, -1, 2, -2]).buffer) });
    expect(await stored.text()).toBe("ok");
    expect(daemon.ctx.recorder.activity().recording).toEqual(["abc-defg-hij"]);
    // /v2/status says the same (status and the installer use it instead of guessing from the files).
    const status = async () => (await fetch(`${base(daemon.ctx)}/v2/status`, { headers: AUTH })).json() as Promise<{ recording?: string[] }>;
    expect((await status()).recording).toEqual(["abc-defg-hij"]);
    // Two minutes without a batch: no longer recording.
    expect(daemon.ctx.recorder.activity(Date.now() + 2 * 60_000).recording).toEqual([]);
    // A call joined and not left stays one while its tab is quiet (up to three hours since it was last heard from).
    const joined = await fetch(`${base(daemon.ctx)}/v2/event`, { method: "POST", headers: { ...AUTH, "content-type": "application/json" }, body: JSON.stringify({ page: "joined-call", t: 1, name: "call.joined", data: {} }) });
    expect(await joined.text()).toBe("ok");
    expect(daemon.ctx.recorder.activity(Date.now() + 2 * 60_000).recording).toEqual(["joined-call"]);
    expect(daemon.ctx.recorder.activity(Date.now() + 3 * 3600_000 + 1000).recording).toEqual([]);
  } finally {
    await daemon.stop();
  }
});

test("by default the daemon starts the store, the AI worker and the updater, and logs to <data>/logs/daemon.log", async () => {
  const { env } = machine("defaults", "s3cret");
  const daemon = await startDaemon({ env, home: env.HOME, port: 0 });
  try {
    const status = async () => (await (await fetch(`${base(daemon.ctx)}/v2/status`, { headers: AUTH })).json()) as ServiceStatus & { search?: { provider: string; state: string } };
    for (let i = 0; i < 200 && daemon.ctx.store.state().state !== "ok"; i++) await Bun.sleep(5);
    const parts = await status();
    expect(parts.store).toEqual({ state: "ok" });
    // llm_provider and embed_provider none (machine()): the worker runs and says so; a checkout has no updates.
    expect(parts.ai).toMatchObject({ provider: "none", state: "off" });
    expect(parts.search).toMatchObject({ state: "off" });
    expect(parts.update).toMatchObject({ current: VERSION, state: "off", error: "running from a checkout" });
    for (const route of ["/v2/ai/resume", "/v2/update/check", "/v2/store/retry"]) {
      expect([route, (await fetch(`${base(daemon.ctx)}${route}`, { method: "POST", headers: AUTH })).status]).toEqual([route, 200]);
    }
    expect(readFileSync(join(env.MEET_ASSISTANT_HOME, "logs", "daemon.log"), "utf8")).toContain(`listening on 127.0.0.1:${daemon.ctx.recorder.port()}`);
  } finally {
    await daemon.stop();
  }
});

test("hooks: started in order without waiting for each other; a failing one is logged; parts add status, routes and cleanups", async () => {
  const { env } = machine("hooks", "s3cret");
  const order: string[] = [];
  const logs: string[] = [];
  const stops: string[] = [];
  const daemon = await startDaemon({
    env, home: env.HOME, port: 0, log: (l) => logs.push(l),
    hooks: {
      startStore: (ctx) => {
        order.push(`store:${ctx.recorder.port() !== null}`);
        ctx.onStop(() => { stops.push("store"); });
        throw new Error("database is locked");
      },
      // An async hook that never settles (a retry loop written wrongly) must not hold the next one back.
      startAiWorker: (ctx) => {
        order.push("ai");
        ctx.addStatus(() => ({ ai: { provider: "claude", state: "paused", message: "sign in" } }));
        ctx.addRoute("POST", "/v2/ai/resume", () => Response.json({ resumed: true }));
        ctx.onStop(async () => { await Bun.sleep(5); stops.push("ai"); });
        return new Promise<void>(() => {});
      },
      startUpdater: async (ctx) => {
        order.push("updater");
        ctx.onStop(() => { stops.push("updater"); throw new Error("a failing cleanup does not stop the others"); });
        throw new Error("no network");
      },
    },
  });
  try {
    expect(order).toEqual(["store:true", "ai", "updater"]);
    await Bun.sleep(5);
    expect(logs).toContain("startStore failed: database is locked; the recorder keeps running");
    expect(logs).toContain("startUpdater failed: no network; the recorder keeps running");
    const url = base(daemon.ctx);
    expect((await fetch(`${url}/v2/hello?nonce=${NONCE}`)).status).toBe(200);
    expect(await (await fetch(`${url}/v2/status`, { headers: AUTH })).json()).toMatchObject({ ai: { provider: "claude", state: "paused" }, version: VERSION });
    expect(await (await fetch(`${url}/v2/ai/resume`, { method: "POST", headers: AUTH })).json()).toEqual({ resumed: true });
    expect((await fetch(`${url}/v2/ai/resume`, { method: "POST" })).status).toBe(401);
    // No store hook ran successfully: the placeholder answers.
    expect(daemon.ctx.store.state()).toEqual({ state: "starting" });
  } finally {
    await daemon.stop();
  }
  expect(stops).toEqual(["updater", "ai", "store"]); // reverse order of registration
  expect(logs).toContain("stop: a failing cleanup does not stop the others");
  expect(Object.keys(NO_HOOKS)).toEqual(["startStore", "startAiWorker", "startUpdater"]);
});

test("a daemon starting on a config file that does not parse: install.json's port, no finish, and the store, AI, updater and retention wait", async () => {
  // Found in review 2026-09-27: a trailing comma left by `config edit` flipped llm_provider none to auto, cut audio
  // retention to 3 days, and a restart bound the default port and wrote it into install.json and the extension.
  const { env, configFile } = machine("broken-start", "s3cret");
  const port = await freePort();
  mkdirSync(env.MEET_ASSISTANT_HOME, { recursive: true });
  const record = {
    schema: 2, product: "meet-assistant", dataRoot: env.MEET_ASSISTANT_HOME, configDir: env.MEET_ASSISTANT_CONFIG_DIR, version: VERSION, previousVersion: null,
    channel: "stable", source: null, port, extensionDir: join(root, "broken-start", "installed-ext"), serviceKind: "launchd", shimPath: "/x/meet-assistant",
    bunOverride: null, installedAt: "2026-09-26T00:00:00.000Z", updatedAt: "2026-09-26T00:00:00.000Z",
  };
  writeFileSync(join(env.MEET_ASSISTANT_HOME, "install.json"), JSON.stringify(record));
  const { MEET_ASSISTANT_EXTENSION_DIR: _dir, ...rest } = env;
  const brokenEnv = { ...rest, MEET_ASSISTANT_DEEPINFRA_API_KEY: "di-env" };
  writeFileSync(configFile, JSON.stringify({ llm_provider: "none", embed_provider: "none", auto_update: false, audio_retention_days: 30, port }).replace(/\}$/u, ",}"));
  const started: string[] = [];
  const logs: string[] = [];
  const hooks = {
    startStore: () => { started.push("store"); },
    startAiWorker: () => { started.push("ai"); },
    startUpdater: () => { started.push("updater"); },
  };
  const daemon = await startDaemon({ env: brokenEnv, home: env.HOME, log: (l) => logs.push(l), hooks, configPollMs: 20, timing: { retentionFirstMs: 10 } });
  try {
    expect(await daemon.ctx.recorder.listening).toBe(port); // install.json's port, not the default 27190
    expect(daemon.ctx.recorderPaths).toMatchObject({ port, extensionDir: record.extensionDir });
    expect(logs.some((l) => l.startsWith("config: Config file at") && l.includes("nothing runs on default settings"))).toBe(true);
    await Bun.sleep(80);
    expect(started).toEqual([]);
    expect(logs).toContain("retention paused: the configuration does not load, and no audio is deleted until it does");
    const url = `http://127.0.0.1:${port}`;
    const status = async () => (await (await fetch(`${url}/v2/status`, { headers: AUTH })).json()) as ServiceStatus & { config?: { error: string; lastGood: boolean } };
    const broken = await status();
    expect(broken.config).toEqual({ error: expect.stringContaining("is not valid JSON"), lastGood: false });
    expect(broken.apiKey).toBe(false); // no call is finished on defaults, even with a key in the environment
    // Fixed: everything starts, on the file's values.
    writeFileSync(configFile, JSON.stringify({ llm_provider: "none", embed_provider: "none", auto_update: false, audio_retention_days: 30, port }));
    expect(await (await fetch(`${url}/v2/config/reload`, { method: "POST", headers: AUTH })).json()).toEqual({ ok: true, error: null, warnings: [] });
    expect(started).toEqual(["store", "ai", "updater"]);
    expect(logs).toContain("config: it loads now; starting the database, AI notes, the search index and updates");
    const fixed = await status();
    expect(fixed.config).toBeUndefined();
    expect(fixed.apiKey).toBe(true);
    expect(daemon.ctx.config()).toMatchObject({ llmProvider: "none", audioRetentionDays: 30 });
  } finally {
    await daemon.stop();
  }
});

test("a config file that stops parsing while the daemon runs leaves the last good configuration in force, and status says why", async () => {
  const { env, configFile, writeConfig } = machine("broken-later", "s3cret");
  writeConfig({ audio_retention_days: 30, language: "en", self_name: "Vadim Test" });
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {}, hooks: NO_HOOKS });
  try {
    const url = base(daemon.ctx);
    writeFileSync(configFile, "{ \"llm_provider\": \"none\", }");
    const reload = await (await fetch(`${url}/v2/config/reload`, { method: "POST", headers: AUTH })).json();
    expect(reload).toMatchObject({ ok: false, error: expect.stringContaining("not valid JSON") });
    expect(daemon.ctx.config()).toMatchObject({ llmProvider: "none", embedProvider: "none", autoUpdate: false, audioRetentionDays: 30, language: "en", selfName: "Vadim Test" });
    const status = (await (await fetch(`${url}/v2/status`, { headers: AUTH })).json()) as ServiceStatus & { config?: unknown };
    expect(status.config).toEqual({ error: expect.stringContaining("not valid JSON"), lastGood: true });
    expect(status.language).toBe("en");
  } finally {
    await daemon.stop();
  }
});

test("ai_env's proxies reach the daemon's own requests (every spelling, loopback never proxied) and the pipeline child with the CA files", async () => {
  // Found in review 2026-09-27: the installer captured the login shell's proxy into ai_env, but only claude/codex/git
  // got it; the service's own STT and embeddings went direct and failed on a proxy-only network.
  const started = { HTTP_PROXY: "http://127.0.0.1:9", NO_PROXY: "", no_proxy: "internal.example" };
  expect(proxyEnv({ HTTPS_PROXY: "http://proxy.example:3128", NO_PROXY: "corp.example, localhost" }, started)).toEqual({
    HTTP_PROXY: "http://127.0.0.1:9", http_proxy: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://proxy.example:3128", https_proxy: "http://proxy.example:3128",
    NO_PROXY: "corp.example,localhost,127.0.0.1,::1", no_proxy: "corp.example,localhost,127.0.0.1,::1",
  });
  expect(proxyEnv({}, {})).toEqual({ HTTP_PROXY: undefined, http_proxy: undefined, HTTPS_PROXY: undefined, https_proxy: undefined, NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1" });
  expect(pipelineChildEnv({ aiEnv: { https_proxy: "http://p:1", NODE_EXTRA_CA_CERTS: "/ca.pem", SSL_CERT_FILE: "/certs.pem", PATH: "/nix/bin" } }, {})).toEqual({
    HTTPS_PROXY: "http://p:1", https_proxy: "http://p:1", NO_PROXY: "127.0.0.1,localhost,::1", no_proxy: "127.0.0.1,localhost,::1",
    NODE_EXTRA_CA_CERTS: "/ca.pem", SSL_CERT_FILE: "/certs.pem",
  });

  const { env, writeConfig } = machine("proxies", "s3cret");
  writeConfig({ ai_env: { HTTPS_PROXY: "http://proxy.example:3128", NO_PROXY: "corp.example", NODE_EXTRA_CA_CERTS: "/ca.pem" } });
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {}, hooks: NO_HOOKS });
  try {
    // The daemon's environment (process.env when it runs as the service), what Bun's fetch reads for every request.
    expect(env).toMatchObject({ HTTPS_PROXY: "http://proxy.example:3128", https_proxy: "http://proxy.example:3128", NO_PROXY: "corp.example,127.0.0.1,localhost,::1", no_proxy: "corp.example,127.0.0.1,localhost,::1", HTTP_PROXY: "http://127.0.0.1:9" });
    // The daemon's own loopback still answers with those proxies set.
    expect((await fetch(`${base(daemon.ctx)}/v2/hello?nonce=${NONCE}`)).status).toBe(200);
    // The configuration changes: applied on the next read, what the process started with comes back.
    writeConfig({ ai_env: {} });
    await fetch(`${base(daemon.ctx)}/v2/config/reload`, { method: "POST", headers: AUTH });
    expect(env).toMatchObject({ HTTPS_PROXY: "http://127.0.0.1:9", https_proxy: "http://127.0.0.1:9", NO_PROXY: "127.0.0.1,localhost,::1" });
  } finally {
    await daemon.stop();
  }
});

test("a daemon whose instance lock was taken over stops everything and exits, leaving the new holder's lock alone", async () => {
  // Found in review 2026-09-27: after a sleep a standby took the lock of a live daemon, which only logged it and went on:
  // two daemons finished the same calls (STT paid twice) and shared the compressor's work directory.
  const { env } = machine("lost-lock", "s3cret");
  const logs: string[] = [];
  const exits: number[] = [];
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: (l) => logs.push(l), hooks: NO_HOOKS, instance: { heartbeatMs: 20 }, exit: (code) => exits.push(code) });
  expect(await daemon.ctx.recorder.listening).not.toBeNull();
  const ownerFile = join(env.MEET_ASSISTANT_HOME, "locks", "daemon.lock", "owner.json");
  const usurper = { pid: process.pid, token: "the-standby", version: VERSION, startedAt: new Date().toISOString() };
  writeFileSync(ownerFile, JSON.stringify(usurper)); // what a standby's take-over leaves
  for (let i = 0; i < 100 && exits.length === 0; i++) await Bun.sleep(10);
  expect(exits).toEqual([1]);
  expect(logs.some((l) => l.includes("was taken over by pid") && l.includes("this daemon stops"))).toBe(true);
  expect(daemon.ctx.recorder.server).not.toBeNull();
  expect(await fetch(`${base(daemon.ctx)}/v2/hello?nonce=${NONCE}`).then(() => "answered", () => "closed")).toBe("closed");
  expect(JSON.parse(readFileSync(ownerFile, "utf8")).token).toBe("the-standby"); // not released: not its lock
});

test("POST /v2/config/reload re-reads the file at once; POST /v2/stt/retry releases calls held back by a refused key", async () => {
  const { env, configFile, writeConfig } = machine("routes", "s3cret");
  const callsDir = join(env.MEET_ASSISTANT_HOME, "recordings");
  mkdirSync(join(callsDir, "page-1"), { recursive: true });
  writeFileSync(join(callsDir, "page-1", "attempts.json"), JSON.stringify({ n: 7, nextAt: Date.now() + 3600_000, error: "Error: 1 STT request(s) failed: HTTP 402", stt: true, account: true }));
  writeConfig({ deepinfra_api_key: "di-1" });
  const probes: string[] = [];
  const daemon = await startDaemon({ env, home: env.HOME, port: 0, log: () => {}, sttProbe: async (_stt, key) => (probes.push(key), "rejected") });
  try {
    const url = base(daemon.ctx);
    const status = async () => (await (await fetch(`${url}/v2/status`, { headers: AUTH })).json()) as ServiceStatus;
    expect((await status()).stt).toEqual({ provider: "deepinfra", key: "rejected" }); // calls wait on a refused key
    const reload = await fetch(`${url}/v2/config/reload`, { method: "POST", headers: AUTH });
    expect(await reload.json()).toEqual({ ok: true, error: null, warnings: [] });
    expect(await (await fetch(`${url}/v2/stt/retry`, { method: "POST", headers: AUTH })).json()).toEqual({ released: 1 });
    expect(JSON.parse(readFileSync(join(callsDir, "page-1", "attempts.json"), "utf8")).nextAt).toBeUndefined();
    expect((await status()).stt).toEqual({ provider: "deepinfra", key: "ok" });
    writeFileSync(configFile, "{ not json");
    expect(await (await fetch(`${url}/v2/config/reload`, { method: "POST", headers: AUTH })).json()).toMatchObject({ ok: false, error: expect.stringContaining("not valid JSON") });
    expect((await fetch(`${url}/v2/config/reload`)).status).toBe(401);
  } finally {
    await daemon.stop();
  }
  expect(probes).toEqual([]); // the first probe is a minute after start
});

test("a port another program holds is retried until it is free, and the daemon says why meanwhile", async () => {
  const { env } = machine("busy-port", "s3cret");
  const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("someone else") });
  const port = holder.port!;
  const logs: string[] = [];
  const daemon = await startDaemon({ env, home: env.HOME, port, log: (l) => logs.push(l), timing: { bindRetryMs: [20] } });
  try {
    expect(daemon.ctx.recorder.port()).toBeNull();
    expect(daemon.ctx.recorder.server).toBeNull();
    expect(daemon.ctx.recorder.http()).toMatchObject({ state: "retrying", port, error: `port ${port} is in use by another program (see: lsof -nP -iTCP:${port} -sTCP:LISTEN)` });
    const state = () => JSON.parse(readFileSync(join(env.MEET_ASSISTANT_HOME, "state", "daemon.json"), "utf8"));
    expect(state()).toMatchObject({ pid: process.pid, version: VERSION, http: { state: "retrying", port } });
    expect(logs.filter((l) => l.startsWith(`port ${port} is in use`))).toHaveLength(1); // not once per attempt
    await Bun.sleep(80);
    expect(daemon.ctx.recorder.http().state).toBe("retrying");
    await holder.stop(true);
    expect(await daemon.ctx.recorder.listening).toBe(port);
    expect((await fetch(`http://127.0.0.1:${port}/v2/hello?nonce=${NONCE}`)).status).toBe(200);
    expect(state()).toMatchObject({ http: { state: "listening", port } });
  } finally {
    await daemon.stop();
    await holder.stop(true);
  }
});

test("one daemon per data root: a second one stands by without touching anything, and takes over when the first stops", async () => {
  const { env } = machine("two-daemons", "s3cret");
  const stateFile = join(env.MEET_ASSISTANT_HOME, "state", "daemon.json");
  const state = () => JSON.parse(readFileSync(stateFile, "utf8"));
  const firstLogs: string[] = [];
  const secondLogs: string[] = [];
  const first = await startDaemon({ env, home: env.HOME, port: 0, log: (l) => firstLogs.push(l) });
  let second: Daemon | null = null;
  const pending = startDaemon({ env, home: env.HOME, port: 0, log: (l) => secondLogs.push(l), standbyPollMs: [20] }).then((d) => (second = d));
  try {
    await Bun.sleep(120);
    expect(second).toBeNull();
    expect(secondLogs.filter((l) => l.includes("this one stands by and takes over when it stops"))).toHaveLength(1);
    expect(secondLogs.some((l) => l.startsWith("listening on"))).toBe(false); // no port, no finisher, no store
    // daemon.json stays the first daemon's; the second one adds itself as its standby.
    expect(state()).toMatchObject({ pid: process.pid, http: { state: "listening", port: first.ctx.recorder.port() }, standby: { pid: process.pid, holder: { pid: process.pid, version: VERSION } } });
    expect((await fetch(`${base(first.ctx)}/v2/status`, { headers: AUTH })).status).toBe(200);

    // A standby stopped by a signal gives up at once and takes its entry out of daemon.json.
    const signal = new AbortController();
    const third = startDaemon({ env, home: env.HOME, port: 0, log: () => {}, standbyPollMs: [20], signal: signal.signal });
    await Bun.sleep(40);
    signal.abort();
    expect(await third.catch((error: unknown) => error)).toBeInstanceOf(StandbyAborted);

    await first.stop();
    const took = await pending;
    expect(secondLogs).toContain(`took over ${env.MEET_ASSISTANT_HOME}: the other daemon stopped`);
    expect(await took.ctx.recorder.listening).toBe(took.ctx.recorder.port());
    expect((await fetch(`${base(took.ctx)}/v2/hello?nonce=${NONCE}`)).status).toBe(200);
    for (let i = 0; i < 100 && took.ctx.store.state().state !== "ok"; i++) await Bun.sleep(10);
    expect(took.ctx.store.state()).toEqual({ state: "ok" });
    expect(state()).toEqual({ pid: process.pid, version: VERSION, startedAt: expect.any(String), http: { state: "listening", port: took.ctx.recorder.port() } });
  } finally {
    await first.stop();
    await (second as Daemon | null)?.stop();
  }
  expect(existsSync(join(env.MEET_ASSISTANT_HOME, "locks", "daemon.lock"))).toBe(false); // released on stop
});

test("the process guard: accidents are logged and survived; SIGTERM runs the cleanups and exits 0; a second signal exits at once", async () => {
  const proc = new EventEmitter();
  const logs: string[] = [];
  const exits: number[] = [];
  let release: () => void = () => {};
  const stopped = new Promise<void>((resolve) => (release = resolve));
  guardProcess({ proc, log: (l) => logs.push(l), stop: () => stopped, exit: (code) => exits.push(code), graceMs: 5_000 });
  proc.emit("uncaughtException", new Error("boom"));
  proc.emit("unhandledRejection", "nope");
  expect(logs[0]).toStartWith("uncaught exception (the daemon keeps running): Error: boom");
  expect(logs[1]).toBe("unhandled rejection (the daemon keeps running): nope");
  proc.emit("SIGTERM");
  await Bun.sleep(5);
  expect(exits).toEqual([]); // waits for the cleanups
  release();
  await Bun.sleep(5);
  expect(exits).toEqual([0]);
  proc.emit("SIGINT");
  expect(exits).toEqual([0, 0]);
  expect(logs).toContain("SIGTERM: stopping");
  // Cleanups that hang do not keep the process from exiting.
  const stuck = new EventEmitter();
  const stuckExits: number[] = [];
  guardProcess({ proc: stuck, log: () => {}, stop: () => new Promise<void>(() => {}), exit: (code) => stuckExits.push(code), graceMs: 10 });
  stuck.emit("SIGINT");
  await Bun.sleep(40);
  expect(stuckExits).toEqual([0]);
});

test("`bun src/cli/main.ts daemon` starts the recorder on the configured port and on SIGTERM closes the database, releases the lock, exits 0", async () => {
  const { env, writeConfig } = machine("entry", "s3cret");
  const port = await freePort();
  writeConfig({ port });
  const spawn = () => Bun.spawn([process.execPath, join(REPO_ROOT, "src", "cli", "main.ts"), "daemon"], {
    env: { PATH: process.env.PATH ?? "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const child = spawn();
  let proof: unknown = null;
  let store: unknown = null;
  try {
    for (let i = 0; i < 100 && proof === null; i++) {
      try {
        proof = await (await fetch(`http://127.0.0.1:${port}/v2/hello?nonce=${NONCE}`)).json();
      } catch {
        await Bun.sleep(100);
      }
    }
    expect(proof).toEqual({ proof: serviceProof("s3cret", NONCE) });
    for (let i = 0; i < 100 && (store as { state?: string } | null)?.state !== "ok"; i++) {
      store = ((await (await fetch(`http://127.0.0.1:${port}/v2/status`, { headers: AUTH })).json()) as ServiceStatus).store ?? null;
      if ((store as { state?: string } | null)?.state !== "ok") await Bun.sleep(50);
    }
    expect(store).toEqual({ state: "ok" });
    expect(existsSync(join(env.MEET_ASSISTANT_HOME, "locks", "daemon.lock"))).toBe(true);

    // A second `daemon` on the same data root (a manual run next to the service) stands by, and SIGTERM ends it at once.
    const second = spawn();
    const stateFile = join(env.MEET_ASSISTANT_HOME, "state", "daemon.json");
    const standby = () => (existsSync(stateFile) ? (JSON.parse(readFileSync(stateFile, "utf8")) as { standby?: { pid: number } }).standby : undefined);
    for (let i = 0; i < 100 && standby()?.pid !== second.pid; i++) await Bun.sleep(50);
    expect(standby()).toMatchObject({ pid: second.pid, holder: { pid: child.pid } });
    second.kill("SIGTERM");
    expect(await second.exited).toBe(0);
    expect(standby()).toBeUndefined();
    const secondOut = await new Response(second.stdout).text();
    expect(secondOut).toContain("this one stands by and takes over when it stops");
    expect(secondOut).not.toContain("listening on");
  } finally {
    child.kill("SIGTERM");
  }
  expect(await child.exited).toBe(0);
  const out = await new Response(child.stdout).text();
  expect(out).toContain(`listening on 127.0.0.1:${port}`);
  expect(out).toContain("SIGTERM: stopping");
  // The same lines, with the signal's, in the rotating log (stdout here is a pipe, so it is echoed too).
  const logged = readFileSync(join(env.MEET_ASSISTANT_HOME, "logs", "daemon.log"), "utf8");
  expect(logged).toContain(`listening on 127.0.0.1:${port}`);
  expect(logged).toContain("SIGTERM: stopping");
  // The store's cleanup ran and closed the database, and the instance lock is free for the next daemon.
  expect(out.indexOf("database closed")).toBeGreaterThan(out.indexOf("SIGTERM: stopping"));
  expect(existsSync(join(env.MEET_ASSISTANT_HOME, "calls.db"))).toBe(true);
  expect(existsSync(join(env.MEET_ASSISTANT_HOME, "locks", "daemon.lock"))).toBe(false);
}, 30_000);
