// The installer's Chrome step waits for the extension to talk to the service (src/install/install.ts): only a request
// heard since the wait began says "Extension connected", not the daemon's memory of an extension since removed.
import { expect, test } from "bun:test";
import { EXTENSION_FRESH_MS, extensionConnected } from "../src/install/install";

const BUILD = "0.9.2-1a2b3c4d";
const SINCE = new Date(2026, 8, 29, 9, 0).getTime();

test("an extension heard from since the wait began, or within the worker's half-minute beat before it, is connected", () => {
  expect(extensionConnected({ build: BUILD, current: true, lastSeen: SINCE + 4_000 }, BUILD, SINCE)).toBe(true);
  expect(extensionConnected({ build: BUILD, current: true, lastSeen: SINCE - 30_000 }, BUILD, SINCE)).toBe(true);
  expect(extensionConnected({ build: BUILD, current: true, lastSeen: SINCE - EXTENSION_FRESH_MS }, BUILD, SINCE)).toBe(true);
  // What the daemon calls its own build counts too, whatever id this run computed.
  expect(extensionConnected({ build: "0.9.2-99999999", current: true, lastSeen: SINCE + 1 }, BUILD, SINCE)).toBe(true);
});

test("a kept service's memory of an extension removed hours ago, or left in another Chrome profile, is not", () => {
  expect(extensionConnected({ build: BUILD, current: true, lastSeen: SINCE - 3 * 3600_000 }, BUILD, SINCE)).toBe(false);
  expect(extensionConnected({ build: BUILD, current: true, lastSeen: SINCE - EXTENSION_FRESH_MS - 1 }, BUILD, SINCE)).toBe(false);
});

test("another build, or nothing heard yet, is not connected; a status without lastSeen keeps the build match", () => {
  expect(extensionConnected(undefined, BUILD, SINCE)).toBe(false);
  expect(extensionConnected({ build: "0.9.1-aaaaaaaa", current: false, lastSeen: SINCE + 1 }, BUILD, SINCE)).toBe(false);
  expect(extensionConnected({ lastSeen: SINCE + 1 }, BUILD, SINCE)).toBe(false); // an old worker that does not name its build
  expect(extensionConnected({ build: BUILD }, BUILD, SINCE)).toBe(true);
});
