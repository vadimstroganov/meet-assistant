// How the popup and the meetings page write dates, durations, counts and statuses (extension/ui/shared.ts): US English,
// with day words decided by the calendar, not by comparing rendered labels.
import { expect, test } from "bun:test";
import { STATUS, capitalize, type ServiceStatus, dayLabel, daysAgo, defaultLanguageOf, durationLabel, plural, textLanguage, updateControl, versionLabel, whenLabel } from "../../extension/ui/shared";
import { speakerBlocks } from "../../extension/src/shared";

const DAY = 86_400_000;
const noon = (() => { const d = new Date(); d.setHours(12, 0, 0, 0); return d.getTime(); })();

test("days are counted on the calendar", () => {
  expect(daysAgo(noon, noon + 11 * 3600_000)).toBe(0);
  expect(daysAgo(noon - DAY, noon)).toBe(1);
  expect(daysAgo(noon + DAY, noon)).toBe(-1);
});

test("day headings and times read as US English", () => {
  expect(dayLabel(noon)).toBe("Today");
  expect(dayLabel(noon - DAY)).toBe("Yesterday");
  expect(dayLabel(noon - 400 * DAY)).toMatch(/^[A-Z][a-z]+ \d{1,2}, \d{4}$/u);
  expect(whenLabel(noon)).toMatch(/^today at 12:00\sPM$/u);
  expect(whenLabel(noon - DAY)).toMatch(/^yesterday at 12:00\sPM$/u);
  expect(whenLabel(noon + DAY)).toMatch(/^tomorrow at 12:00\sPM$/u);
  expect(capitalize(whenLabel(noon))).toStartWith("Today at ");
  // Another year's call says which year.
  expect(whenLabel(noon - 400 * DAY)).toMatch(/^[A-Z][a-z]+ \d{1,2}, \d{4} at 12:00\sPM$/u);
});

test("the service's default call language, and the language a text is written in", () => {
  expect(defaultLanguageOf({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, language: "en" })).toBe("en");
  expect(defaultLanguageOf({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, language: "de" })).toBe("ru");
  expect(defaultLanguageOf(null)).toBe("ru");
  expect(textLanguage("Выручка выросла на 12% (Q3 report)")).toBe("ru");
  expect(textLanguage("Revenue grew, спасибо")).toBe("en");
  expect(textLanguage("12% · 3.5")).toBeNull();
});

test("durations, counts and statuses", () => {
  expect([null, 20_000, 6 * 60_000, 60 * 60_000, 72 * 60_000].map((ms) => durationLabel(ms))).toEqual([null, "under 1 min", "6 min", "1 hr", "1 hr 12 min"]);
  expect([0, 1, 2].map((n) => plural(n, "match", "matches"))).toEqual(["0 matches", "1 match", "2 matches"]);
  expect(Object.values(STATUS).map((s) => s.label)).toEqual(["Recording", "Processing", "Will retry", "Ready", "Failed", "No speech"]);
});

test("the version shown is the running service's, with the extension's own while the service does not say", () => {
  const status = (extra: Record<string, unknown>) => ({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, ...extra });
  expect(versionLabel(status({ version: "0.9.5" }), "0.9.5")).toEqual({ text: "v0.9.5", title: "Meet Assistant 0.9.5." });
  // The service is down, or older than /v2/status's version: the extension's own.
  expect(versionLabel(null, "0.9.4")).toEqual({ text: "v0.9.4", title: "Meet Assistant 0.9.4." });
  expect(versionLabel(status({}), "0.9.4")?.text).toBe("v0.9.4");
  // Updated, and the extension has not reloaded onto the new build yet: the tooltip names both.
  expect(versionLabel(status({ version: "0.9.5" }), "0.9.4")).toEqual({ text: "v0.9.5", title: "Service 0.9.5, extension 0.9.4." });
  // A newer release is out (it installs between calls, or by hand).
  expect(versionLabel(status({ version: "0.9.5", update: { current: "0.9.5", state: "available", available: "0.9.6" } }), "0.9.5")?.title)
    .toBe("Meet Assistant 0.9.5. Version 0.9.6 is available.");
  expect(versionLabel(status({ version: "0.9.5", update: { current: "0.9.5", state: "up_to_date" } }), "0.9.5")?.title).toBe("Meet Assistant 0.9.5.");
  expect(versionLabel(null, null)).toBeNull();
});

test("a newer release turns the version into an update button, and the steps of its way in into quiet labels", () => {
  const at = 1_000_000;
  const status = (update: Omit<NonNullable<ServiceStatus["update"]>, "current">): ServiceStatus =>
    ({ disk: null, apiKey: true, finishing: { current: null, queued: 0 }, version: "0.9.4", update: { current: "0.9.4", selfUpdate: true, ...update } });
  expect(updateControl(status({ state: "up_to_date" }), null, at)).toBeNull();
  expect(updateControl(null, null, at)).toBeNull();
  // A release that rebuilds the search index is left to the terminal (the popup's note says so).
  expect(updateControl(status({ state: "needs_manual", available: "0.10.0" }), null, at)).toBeNull();
  // The button names no version: the service installs the newest it may take without a terminal, which the steps name.
  expect(updateControl(status({ state: "available", available: "0.9.5" }), null, at))
    .toEqual({ kind: "offer", label: "Update", title: "Meet Assistant 0.9.4 runs now. A newer version is out: it installs between calls, never during one." });
  // A service no service manager restarts says how to switch by hand; one from before the button gets nothing.
  expect(updateControl(status({ state: "available", available: "0.9.5", selfUpdate: false, error: "0.9.5 is ready: stop it, update, start it" }), null, at))
    .toEqual({ kind: "note", label: "Update in a terminal", title: "0.9.5 is ready: stop it, update, start it" });
  expect(updateControl(status({ state: "off", selfUpdate: false }), null, at)).toBeNull(); // a checkout
  expect(updateControl({ ...status({ state: "available", available: "0.9.5" }), update: { current: "0.9.4", state: "available", available: "0.9.5" } }, null, at)).toBeNull();
  // Asked for, before the service reports a step: checking, for a minute at most.
  expect(updateControl(status({ state: "available", available: "0.9.5" }), at - 1000, at)).toMatchObject({ kind: "progress", label: "Checking" });
  expect(updateControl(status({ state: "available", available: "0.9.5" }), at - 61_000, at)).toMatchObject({ kind: "offer" });
  expect(updateControl(status({ state: "available", installing: { step: "preparing", version: "0.9.5" } }), null, at))
    .toMatchObject({ kind: "progress", icon: "spinner", label: "Preparing", detail: " 0.9.5" });
  expect(updateControl(status({ state: "available", installing: { step: "waiting", version: "0.9.5", reason: "a call is recorded" } }), null, at)).toEqual({
    kind: "progress", icon: "clock", label: "Update ready",
    title: "The update to 0.9.5 installs as soon as no call is being recorded or processed (now: a call is recorded).",
  });
  expect(updateControl(status({ state: "available", installing: { step: "activating", version: "0.9.5" } }), null, at)).toMatchObject({ label: "Restarting" });
  expect(updateControl(status({ state: "error", installing: { step: "failed", version: "0.9.5", error: "selftest failed" } }), null, at))
    .toEqual({ kind: "offer", label: "Update", failed: true, title: "The last try to update to 0.9.5 failed: selftest failed. Click to try again." });
  // A Retry just clicked shows as checking, failure or not, until the service reports the new attempt.
  expect(updateControl(status({ state: "error", installing: { step: "failed", version: "0.9.5", error: "selftest failed" } }), at - 1000, at))
    .toMatchObject({ kind: "progress", label: "Checking" });
});

test("speakerBlocks: speech of one speaker groups across a pause, a chat message is a block of its own", () => {
  const t = (speakerName: string, startTime: number, endTime: number, via?: string) => ({ speakerName, startTime, endTime, ...(via ? { via } : {}) });
  const blocks = speakerBlocks([
    t("Anna Test", 0, 2, "captions"), t("Anna Test", 5, 7, "captions"),
    t("Anna Test", 8, 8, "chat"), t("Anna Test", 9, 9, "chat"),
    t("Anna Test", 10, 12, "captions"),
    t("Boris Test", 13, 13, "chat_private"),
    t("Boris Test", 14, 15), // a transcript from before: no via at all
  ]);
  expect(blocks.map((b) => [b.speakerName, b.kind, b.turns.length, b.startTime, b.endTime])).toEqual([
    ["Anna Test", null, 2, 0, 7], ["Anna Test", "chat", 1, 8, 8], ["Anna Test", "chat", 1, 9, 9], ["Anna Test", null, 1, 10, 12],
    ["Boris Test", "chat_private", 1, 13, 13], ["Boris Test", null, 1, 14, 15],
  ]);
});
