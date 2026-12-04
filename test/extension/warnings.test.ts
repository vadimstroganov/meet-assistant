// What the popup says about the service itself (extension/ui/warnings.ts): one note, the costliest first, from the
// optional parts of /v2/status that newer services send.
import { expect, test } from "bun:test";
import { MESSAGE_MAX, clampMessage, noteRows, noteText, serviceNote, type NoteInput } from "../../extension/ui/warnings";
import type { ServiceStatus } from "../../extension/src/shared";

const NOW = new Date(2026, 8, 26, 12, 0).getTime();
const base: ServiceStatus = { disk: { free: 180e9, total: 500e9, state: "ok" }, apiKey: true, finishing: { current: null, queued: 0 } };
const note = (status: Partial<ServiceStatus> | null, extra: Partial<NoteInput> = {}) =>
  serviceNote({ status: status === null ? null : { ...base, ...status }, stuckReload: false, inCall: false, now: NOW, ...extra });
const text = (...args: Parameters<typeof note>) => noteText(note(...args));

test("a service that is fine, or does not say, has nothing to add", () => {
  expect(note({})).toBeNull();
  expect(note(null)).toBeNull();
  expect(note({ stt: { provider: "deepinfra", key: "ok" }, ai: { provider: "claude", state: "ok" }, store: { state: "ok" }, update: { current: "0.9.0", state: "up_to_date" } })).toBeNull();
  // Notes turned off, a store still starting, an update that installs itself: not the user's business right now.
  expect(note({ ai: { provider: "none", state: "off" }, store: { state: "starting" }, update: { current: "0.9.0", available: "0.9.1", state: "available" } })).toBeNull();
});

test("the speech-to-text key: missing or refused, with the command that fixes it", () => {
  expect(note({ stt: { provider: "deepinfra", key: "missing" } })).toEqual({
    tone: "alert",
    parts: ["No DeepInfra API key, so calls aren't transcribed. Add one with ", { code: "meet-assistant config set deepinfra_api_key <key>" }, "."],
  });
  expect(text({ stt: { provider: "deepinfra", key: "rejected" } })).toBe(
    "DeepInfra refused the API key or the balance ran out, so calls wait to be transcribed. Top up, or set a new key with meet-assistant config set deepinfra_api_key <key>.");
  expect(text({ stt: { provider: "openai", key: "rejected" } })).toContain("meet-assistant config set stt_api_key <key>");
  // An older service says only whether a key is set.
  expect(text({ apiKey: false })).toStartWith("No DeepInfra API key");
});

test("the store, AI notes and updates, each with its fix", () => {
  expect(text({ store: { state: "error", error: "SQLITE_CORRUPT" } })).toBe(
    "Recording works, but the meeting archive can't be opened, so AI notes and search are paused. Run meet-assistant status to see why.");
  // A pause waits for the user (the marker yellow) and says until when, then the service's own fix.
  const paused = note({ ai: { provider: "claude", state: "paused", message: "Claude Code isn't signed in. Run claude and sign in", retryAt: NOW + 90 * 60_000 } });
  expect(paused?.tone).toBe("info");
  expect(noteText(paused)).toMatch(/^AI notes are paused until 1:30\sPM\. Claude Code isn't signed in\. Run claude and sign in\.$/u);
  expect(text({ ai: { provider: "claude", state: "paused", retryAt: NOW + 26 * 3600_000 } })).toMatch(/^AI notes are paused until tomorrow at 2:00\sPM\. Run meet-assistant status to see why\.$/u);
  expect(text({ ai: { provider: "claude", state: "paused", retryAt: NOW - 1000 } })).toBe("AI notes are paused. Run meet-assistant status to see why.");
  const error = note({ ai: { provider: "codex", state: "error", message: "Update Codex." } });
  expect(error).toEqual({ tone: "alert", parts: ["AI notes stopped working.", " Update Codex."], action: "ai.resume" });
  // Only a note about AI notes offers to check again now; the others are fixed elsewhere.
  expect(paused?.action).toBe("ai.resume");
  expect(note({ store: { state: "error" } })?.action).toBeUndefined();
  expect(note({ update: { current: "0.9.0", available: "0.10.0", state: "needs_manual" } })).toEqual({
    tone: "info", parts: ["Meet Assistant 0.10.0 needs a manual update. Run ", { code: "meet-assistant update" }, "."],
  });
  expect(text({ update: { current: "0.9.0", state: "needs_manual" } })).toBe("A new version of Meet Assistant needs a manual update. Run meet-assistant update.");
});

test("updates that stopped: said once they last (or never worked), never on a call card", () => {
  const H = 3600_000;
  const stuck = "Meet Assistant can't update itself. Run meet-assistant status to see why.";
  // The service never read the repository (no ssh-agent under systemd, a key with a passphrase): at once.
  expect(note({ update: { current: "0.9.2", state: "error", error: "git ls-remote: Permission denied (publickey)", checkedAt: NOW - H } })).toEqual({
    tone: "info", parts: ["Meet Assistant can't update itself. Run ", { code: "meet-assistant status" }, " to see why."],
  });
  // A check that failed within a day of a good one is left to `status`: GitLab down, a Mac's agent empty after a restart.
  expect(note({ update: { current: "0.9.2", state: "error", checkedAt: NOW - H, lastSuccessAt: NOW - 7 * H } })).toBeNull();
  expect(text({ update: { current: "0.9.2", state: "error", checkedAt: NOW - H, lastSuccessAt: NOW - 25 * H } })).toBe(stuck);
  // A good check, then a release that failed to prepare or to switch to: nothing to wait for.
  expect(text({ update: { current: "0.9.2", state: "error", error: "selftest of 0.9.3 failed", checkedAt: NOW - H, lastSuccessAt: NOW - H } })).toBe(stuck);
  // `offline` comes only after 3 days without a good check; an older service sends no times at all.
  expect(text({ update: { current: "0.9.2", state: "offline", checkedAt: NOW - H, lastSuccessAt: NOW - 80 * H } })).toBe(stuck);
  expect(text({ update: { current: "0.9.2", state: "error" } })).toBe(stuck);
  // Checked and fine, or turned off (a checkout, the main channel): nothing.
  for (const state of ["up_to_date", "available", "checking", "off"] as const) expect(note({ update: { current: "0.9.2", state } })).toBeNull();
  // After search, before the language; never on a call card.
  expect(text({ search: { provider: "voyage", state: "error" }, update: { current: "0.9.2", state: "error" } })).toStartWith("Search matches");
  expect(text({ language: "de", update: { current: "0.9.2", state: "offline" } })).toBe(stuck);
  expect(note({ update: { current: "0.9.2", state: "error" } }, { inCall: true })).toBeNull();
});

test("search that stopped matching meanings: a short warning with the service's reason, clamped like the others", () => {
  // Off on purpose (no provider or no key) or a busy provider waited out: nothing to say.
  expect(note({ search: { provider: "none", state: "off", message: "embed_provider is none" } })).toBeNull();
  expect(note({ search: { provider: "voyage", state: "ok", message: "rate limited", retryAt: NOW + 60_000 } })).toBeNull();
  expect(note({ search: { provider: "voyage", state: "error", message: "Voyage refused the key: set a new one with meet-assistant config set voyage_api_key <key>" } })).toEqual({
    tone: "alert",
    parts: ["Search matches exact words only.", " Voyage refused the key: set a new one with meet-assistant config set voyage_api_key <key>."],
  });
  expect(text({ search: { provider: "voyage", state: "error", retryAt: NOW + 90 * 60_000 } })).toMatch(/^Search matches exact words only until 1:30\sPM\. Run meet-assistant status to see why\.$/u);
  const long = note({ search: { provider: "openai", state: "error", message: `The provider rejected embed_dim 4096 for this model. ${"Check embed_model, embed_dim and embed_max_batch. ".repeat(6)}`.trim() } });
  expect(long?.parts).toEqual(["Search matches exact words only.", " The provider rejected embed_dim 4096 for this model. Run ", { code: "meet-assistant status" }, " for details."]);
  expect(long?.full).toStartWith("Search matches exact words only. The provider rejected embed_dim 4096");
  expect(noteRows(long)).toBeLessThanOrEqual(2);
  // After the AI notes, before an update; never on a call card.
  expect(text({ search: { provider: "voyage", state: "error" }, ai: { provider: "claude", state: "paused" } })).toStartWith("AI notes are paused");
  expect(text({ search: { provider: "voyage", state: "error" }, update: { current: "0.9.0", state: "needs_manual" } })).toStartWith("Search matches");
  expect(note({ search: { provider: "voyage", state: "error" } }, { inCall: true })).toBeNull();
});

test("a reload the worker gave up on points at chrome://extensions", () => {
  expect(note({}, { stuckReload: true })).toEqual({
    tone: "info",
    parts: ["Chrome didn't switch to the extension's new version. Reload Meet Assistant in ", { extensions: "chrome://extensions" }, "."],
  });
  expect(note(null, { stuckReload: true })).not.toBeNull(); // the worker knows it, whatever the service says
});

test("one note at a time: calls first, then what waits for the user", () => {
  const all: Partial<ServiceStatus> = {
    disk: { free: 0.5e9, total: 500e9, state: "critical" }, stt: { provider: "deepinfra", key: "rejected" }, store: { state: "error" },
    ai: { provider: "claude", state: "paused" }, update: { current: "0.9.0", state: "needs_manual" },
  };
  const fine = { disk: base.disk, stt: { provider: "deepinfra", key: "ok" as const } };
  const first = (status: Partial<ServiceStatus>, stuckReload = true) => noteText(note(status, { stuckReload }))?.split(" ").slice(0, 3).join(" ");
  expect(first(all)).toBe("0.5 GB of"); // a full disk loses calls
  expect(first({ ...all, disk: base.disk })).toBe("DeepInfra refused the"); // a refused key leaves them untranscribed
  expect(first({ ...all, ...fine, disk: { free: 3e9, total: 500e9, state: "low" } })).toBe("3 GB of");
  expect(first({ ...all, ...fine })).toBe("Chrome didn't switch");
  expect(first({ ...all, ...fine }, false)).toBe("Recording works, but");
  expect(first({ ...all, ...fine, store: { state: "ok" } }, false)).toBe("AI notes are");
  expect(first({ ...all, ...fine, store: { state: "ok" }, ai: { provider: "claude", state: "ok" } }, false)).toBe("A new version");
});

test("on a call card: only what matters for the call, in two lines", () => {
  const status: Partial<ServiceStatus> = { stt: { provider: "deepinfra", key: "rejected" }, store: { state: "error" }, ai: { provider: "claude", state: "paused" } };
  expect(text(status, { inCall: true, stuckReload: true })).toBe("DeepInfra refused the API key: this call waits to be transcribed.");
  expect(text({ stt: { provider: "deepinfra", key: "missing" } }, { inCall: true })).toBe("No speech-to-text key: this call is recorded but not transcribed yet.");
  expect(text({ disk: { free: 3.2e9, total: 500e9, state: "low" } }, { inCall: true })).toBe("3.2 GB of disk space left. Free up space so this call is recorded in full.");
  expect(note({ store: { state: "error" }, ai: { provider: "claude", state: "error" }, update: { current: "0.9.0", state: "needs_manual" } }, { inCall: true, stuckReload: true })).toBeNull();
});

test("the long notes take two rows of the popup's recent list, and no text carries a dash as punctuation", () => {
  expect(noteRows(null)).toBe(0);
  expect(noteRows(note({ disk: { free: 3.2e9, total: 500e9, state: "low" } }))).toBe(1);
  expect(noteRows(note({ stt: { provider: "deepinfra", key: "rejected" } }))).toBe(2);
  const all = [
    note({ stt: { provider: "deepinfra", key: "missing" } }), note({ stt: { provider: "deepinfra", key: "rejected" } }), note({ store: { state: "error" } }),
    note({ ai: { provider: "claude", state: "paused" } }), note({ update: { current: "0.9.0", state: "needs_manual" } }), note({}, { stuckReload: true }),
    note({ update: { current: "0.9.0", state: "error" } }),
  ];
  expect(noteRows(note({ update: { current: "0.9.0", state: "error" } }))).toBe(1);
  // The "Check now" after an AI note takes room too: 100 characters of words and the link are two rows.
  const ai = note({ ai: { provider: "claude", state: "paused", message: `${"a".repeat(78)}.` } });
  expect(noteText(ai)).toHaveLength(100);
  expect(noteRows(ai)).toBe(2);
  for (const n of all) expect(noteText(n)).not.toMatch(/[—–]/u);
});

test("the service's own words: whole when short, else the first sentence, else cut at a word", () => {
  expect(clampMessage("Claude Code isn't signed in. Run claude and sign in")).toEqual({ text: "Claude Code isn't signed in. Run claude and sign in.", cut: false });
  const first = "Claude Code refused the request because the organization's usage policy blocks the configured model for this account.";
  expect(clampMessage(`${first} ${"Ask an administrator to allow the model. ".repeat(8)}`)).toEqual({ text: first, cut: true });
  // No full stop early enough: the words that fit, and an ellipsis.
  const run = "Claude Code refused the request because the organization's usage policy blocks the configured model for this account and for every other model, so ask an administrator";
  const cut = clampMessage(run);
  expect(cut.cut).toBe(true);
  expect(cut.text).toBe("Claude Code refused the request because the organization's usage policy blocks the configured model for this account and for every other…");
  expect(cut.text.length).toBeLessThanOrEqual(MESSAGE_MAX + 1);
  // A word that ends right at the limit is kept whole; one without a space anywhere is cut at the limit.
  const exact = `${"a".repeat(MESSAGE_MAX - 5)} bcde fghij`;
  expect(clampMessage(exact).text).toBe(`${"a".repeat(MESSAGE_MAX - 5)} bcde…`);
  expect(clampMessage("x".repeat(400)).text).toBe(`${"x".repeat(MESSAGE_MAX)}…`);
  // Line breaks and runs of spaces from the service read as one space.
  expect(clampMessage("Sign in\n\n  again").text).toBe("Sign in again.");
});

test("a 400-character AI message fits the popup: its first sentence, where to read the rest, the whole on hover", () => {
  const message = `Codex stopped because the account ran out of credits for this month. ${"Top up the balance or wait for the next month; meanwhile the summaries wait. ".repeat(5)}`.trim();
  expect(message.length).toBeGreaterThanOrEqual(400);
  const paused = note({ ai: { provider: "codex", state: "paused", message } });
  expect(paused).toEqual({
    tone: "info",
    parts: ["AI notes are paused.", " Codex stopped because the account ran out of credits for this month. Run ", { code: "meet-assistant status" }, " for details."],
    full: `AI notes are paused. ${message}`,
    action: "ai.resume",
  });
  expect(noteText(paused)!.length).toBeLessThanOrEqual(20 + MESSAGE_MAX + 40);
  // With the time of the next attempt it is the longest note there is: three of the recent list's rows.
  const later = note({ ai: { provider: "codex", state: "paused", message: `${"word ".repeat(80)}end`, retryAt: NOW + 26 * 3600_000 } });
  expect(noteRows(later)).toBe(3);
  expect(later?.full).toBeDefined();
});

test("a default call language the extension does not list: how to switch, after everything else", () => {
  expect(note({ language: "de" })).toEqual({
    tone: "info",
    parts: ["Calls default to “de”, which the extension doesn't support. Switch to English with ", { code: "meet-assistant config set language en" }, " (or ru)."],
  });
  expect(note({ language: "ru" })).toBeNull();
  expect(note({ language: "en" })).toBeNull();
  expect(note({ language: "" })).toBeNull();
  expect(text({ language: "a-very-long-language-tag" })).toStartWith("Calls default to “a-very-long-…”");
  expect(text({ language: "de", update: { current: "0.9.0", state: "needs_manual" } })).toStartWith("A new version"); // the rest first
  expect(note({ language: "de" }, { inCall: true })).toBeNull(); // the card has no room for it
});
