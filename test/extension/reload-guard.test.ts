// How often the worker reloads itself towards the service's build before it asks the user (extension/src/reload-guard.ts).
import { expect, test } from "bun:test";
import {
  EXTENSION_NAME, MAX_RELOADS, RELOAD_SPACING_MS, isReloadGuard, manifestMismatch, manifestVersionOf, planManifestReload, planReload, reloadStuck,
  type ReloadGuard,
} from "../../extension/src/reload-guard";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildIdFor, numericManifestVersion } from "../../src/install/extension-fill";
import { REPO_ROOT } from "../helpers";

const T = 1_790_000_000_000;

test("the service runs this build: nothing to do, and a kept guard is cleared", () => {
  expect(planReload(undefined, "b1", "b1", T)).toEqual({ action: "none", guard: null, notify: false });
  expect(planReload({ target: "b1", attempts: 3, notified: true }, "b1", "b1", T).guard).toBeNull();
});

test("three reloads towards a build, at least 30 s apart, then the worker stops and says so once", () => {
  expect(MAX_RELOADS).toBe(3);
  expect(RELOAD_SPACING_MS).toBe(30_000);
  let stored: ReloadGuard | null = null;
  const actions: string[] = [];
  const notices: boolean[] = [];
  // A check as each reloaded worker starts (a second after its reload), then the 30 s alarm's.
  for (const at of [0, 1_000, 31_000, 32_000, 62_000, 63_000, 93_000, 123_000]) {
    const plan = planReload(stored, "b1", "b2", T + at);
    actions.push(plan.action);
    notices.push(plan.notify);
    stored = plan.guard;
  }
  expect(actions).toEqual(["reload", "wait", "reload", "wait", "reload", "stuck", "stuck", "stuck"]);
  expect(notices).toEqual([false, false, false, false, false, true, false, false]);
  expect(stored).toEqual({ target: "b2", attempts: 3, lastAttemptAt: T + 62_000, notified: true });
  expect(reloadStuck(stored, "b1")).toBe(true);
});

test("waiting leaves the guard as it was; a clock set back does not hold the next attempt off", () => {
  const given: ReloadGuard = { target: "b2", attempts: 1, lastAttemptAt: T };
  expect(planReload(given, "b1", "b2", T + RELOAD_SPACING_MS - 1)).toEqual({ action: "wait", guard: given, notify: false });
  expect(planReload(given, "b1", "b2", T + RELOAD_SPACING_MS)).toEqual({ action: "reload", guard: { target: "b2", attempts: 2, lastAttemptAt: T + RELOAD_SPACING_MS }, notify: false });
  expect(planReload(given, "b1", "b2", T - 3_600_000).action).toBe("reload");
  // A guard from before the spacing (no time kept) reloads right away.
  expect(planReload({ target: "b2", attempts: 1 }, "b1", "b2", T).action).toBe("reload");
});

test("a newer build gets its own attempts; landing on the target is never stuck", () => {
  const given: ReloadGuard = { target: "b2", attempts: 3, lastAttemptAt: T, notified: true };
  expect(planReload(given, "b1", "b3", T + 1)).toEqual({ action: "reload", guard: { target: "b3", attempts: 1, lastAttemptAt: T + 1 }, notify: false });
  expect(reloadStuck(given, "b2")).toBe(false); // the user reloaded by hand and the extension runs b2 now
  expect(reloadStuck({ target: "b2", attempts: 2 }, "b1")).toBe(false); // still trying
});

test("a stored value of another shape counts as no attempt", () => {
  for (const junk of [null, "b2", 3, { target: "b2" }, { target: "b2", attempts: -1 }, { target: "b2", attempts: 1.5 }, { attempts: 2 }, { target: "b2", attempts: 1, lastAttemptAt: "soon" }]) {
    expect(isReloadGuard(junk)).toBe(false);
    expect(planReload(junk, "b1", "b2", T)).toEqual({ action: "reload", guard: { target: "b2", attempts: 1, lastAttemptAt: T }, notify: false });
    expect(reloadStuck(junk, "b1")).toBe(false);
  }
});

test("the manifest version a build id was made for: release ids only, the numbers a fill writes", () => {
  const secret = "ab".repeat(32);
  for (const version of ["0.9.0", "1.2.3", "0.9.1-main.abc1234"]) {
    expect(manifestVersionOf(buildIdFor(version, secret, 27190))).toBe(numericManifestVersion(version));
  }
  // A development build's id (a time stamp and a random tail) and a template placeholder name no version.
  expect(manifestVersionOf("2026-09-27T10:00:00.000Z-k3j9x2")).toBeNull();
  expect(manifestVersionOf("__GMC_BUILD__")).toBeNull();
  expect(manifestVersionOf("b")).toBeNull();
  // Every build's manifest carries the name the worker checks.
  expect(JSON.parse(readFileSync(join(REPO_ROOT, "extension", "manifest.json"), "utf8")).name).toBe(EXTENSION_NAME);
});

test("a worker under the old recorder's manifest reloads once per build, then leaves it to the user", () => {
  const build = "0.9.0-c0993560";
  // The rehearsal's mixed state: the new worker.js running under the cached "Meet Catcher" 0.1.0 manifest.
  const mismatch = manifestMismatch({ name: "Meet Catcher", version: "0.1.0" }, build);
  expect(mismatch).toBe('the manifest is "Meet Catcher"');
  expect(manifestMismatch({ name: "Meet Assistant", version: "0.1.0" }, build)).toBe("the manifest is 0.1.0, the worker 0.9.0");
  expect(manifestMismatch({ name: "Meet Assistant", version: "0.9.0" }, build)).toBeNull();
  expect(manifestMismatch({ name: "Meet Assistant", version: "0.1.0" }, "2026-09-27T10:00:00.000Z-k3j9x2")).toBeNull(); // a dev build
  expect(manifestMismatch(null, build)).toBeNull();

  const first = planManifestReload(undefined, build, mismatch, T);
  expect(first).toEqual({ action: "reload", guard: { target: build, attempts: 1, lastAttemptAt: T } });
  // The reload did not heal it: no second one for this build (no loop, whatever Chrome keeps cached).
  expect(planManifestReload(first.guard, build, mismatch, T + 60_000)).toEqual({ action: "gave_up", guard: { target: build, attempts: 1, lastAttemptAt: T } });
  // A newer build gets its own attempt; a manifest that matches forgets the attempt.
  expect(planManifestReload(first.guard, "0.9.1-c0993560", mismatch, T).action).toBe("reload");
  expect(planManifestReload(first.guard, build, null, T)).toEqual({ action: "none", guard: null });
});
