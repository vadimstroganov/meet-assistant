// Which calls the worker announces, and what the notifications say (extension/src/notify.ts). The worker itself is
// driven in worker.test.ts.
import { expect, test } from "bun:test";
import { callKey, callNotice, callNotices, diffCalls, diskCheck, healthNotice, reloadNotice, type Seen } from "../../extension/src/notify";
import { EXTENSIONS_PAGE, START_COMMAND, type CallSummary } from "../../extension/src/shared";

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function call(id: string, status: CallSummary["status"], extra: Partial<CallSummary> = {}): CallSummary {
  return {
    id, part: 1, title: `Call ${id}`, code: "abc-defg-hij", startedAt: NOW - 30 * MIN, endedAt: NOW - MIN, durationMs: 29 * MIN,
    status, participants: ["Anna"], turns: 3, ...extra,
  };
}

test("the first run records what is there and announces nothing", () => {
  const { seen, notify } = diffCalls(null, [call("a", "ready"), call("b", "failed"), call("c", "recording")], NOW);
  expect(notify).toEqual([]);
  expect(seen.primedAt).toBe(NOW);
  expect(Object.keys(seen.calls).sort()).toEqual(["a#1", "b#1", "c#1"]);
});

test("a call is announced once, when it reaches ready, failed or empty", () => {
  let seen = diffCalls(null, [call("a", "recording"), call("b", "processing"), call("c", "retrying")], NOW).seen;
  let step = diffCalls(seen, [call("a", "processing"), call("b", "ready"), call("c", "failed")], NOW + MIN);
  expect(step.notify.map((c) => c.id)).toEqual(["b", "c"]);
  seen = step.seen;
  step = diffCalls(seen, [call("a", "retrying"), call("b", "ready"), call("c", "failed")], NOW + 2 * MIN);
  expect(step.notify).toEqual([]);
  step = diffCalls(step.seen, [call("a", "ready"), call("b", "ready"), call("c", "failed")], NOW + 3 * MIN);
  expect(step.notify.map((c) => c.id)).toEqual(["a"]);
});

test("a call first seen already final is announced only if it ended after the first run", () => {
  const seen = diffCalls(null, [], NOW).seen;
  const old = call("old", "ready", { startedAt: NOW - 3 * 3600_000, endedAt: NOW - 2 * 3600_000 });
  const fresh = call("fresh", "ready", { startedAt: NOW - 10 * MIN, endedAt: NOW + 30_000 });
  expect(diffCalls(seen, [old, fresh], NOW + MIN).notify.map((c) => c.id)).toEqual(["fresh"]);
});

test("the earlier part of a rejoined call keeps its key when it is renamed page~n", () => {
  expect(callKey({ id: "mu0abc-def", part: 1 })).toBe("mu0abc-def#1");
  expect(callKey({ id: "mu0abc-def~1", part: 1 })).toBe("mu0abc-def#1");
  let seen = diffCalls(null, [call("mu0abc-def", "recording")], NOW).seen;
  const step = diffCalls(seen, [call("mu0abc-def~1", "ready"), call("mu0abc-def", "recording", { part: 2 })], NOW + MIN);
  expect(step.notify.map((c) => c.id)).toEqual(["mu0abc-def~1"]);
  seen = step.seen;
  expect(diffCalls(seen, [call("mu0abc-def~1", "ready"), call("mu0abc-def", "recording", { part: 2 })], NOW + 2 * MIN).notify).toEqual([]);
});

test("an empty call is announced only when it lasted 2 minutes and had people in it", () => {
  const seen = diffCalls(null, [call("a", "recording"), call("b", "recording"), call("c", "recording"), call("d", "recording")], NOW).seen;
  const { notify } = diffCalls(seen, [
    call("a", "empty", { durationMs: 5 * MIN, participants: ["Anna"] }),
    call("b", "empty", { durationMs: 90_000, participants: ["Anna"] }),
    call("c", "empty", { durationMs: 5 * MIN, participants: [] }),
    call("d", "empty", { durationMs: null, participants: ["Anna"] }),
  ], NOW + MIN);
  expect(notify.map((c) => c.id)).toEqual(["a"]);
});

test("memory is bounded to the 300 most recent calls", () => {
  const many = Array.from({ length: 400 }, (_, i) => call(`c${i}`, "ready", { startedAt: NOW - i * MIN }));
  const { seen } = diffCalls(null, many, NOW);
  expect(Object.keys(seen.calls).length).toBe(300);
  expect(seen.calls["c0#1"]).toBeDefined();
  expect(seen.calls["c399#1"]).toBeUndefined();
});

test("at most three notifications per poll; the third stands for the rest", () => {
  const five = ["a", "b", "c", "d", "e"].map((id) => call(id, "ready"));
  const notices = callNotices(five);
  expect(notices.map((n) => n.id)).toEqual(["call:a", "call:b", "calls:more"]);
  expect(notices[2]!.title).toBe("3 more meetings processed");
  expect(callNotices(five.slice(0, 3)).map((n) => n.id)).toEqual(["call:a", "call:b", "call:c"]);
  expect(callNotices([...five, ...five, call("f", "ready")]).at(-1)!.title).toBe("9 more meetings processed");
});

test("notification texts", () => {
  expect(callNotice(call("a", "ready", { title: "Sales weekly", durationMs: 72 * MIN }))).toEqual({ id: "call:a", title: "Transcript ready", message: "“Sales weekly”, 1 hr 12 min" });
  expect(callNotice(call("a", "ready", { title: "Sales weekly", durationMs: 20_000 })).message).toBe("“Sales weekly”, under 1 min");
  expect(callNotice(call("a", "failed", { title: "Sales weekly" })).message).toBe("“Sales weekly”. The audio is saved and won't be deleted automatically.");
  expect(callNotice(call("a", "empty", { title: "Sales weekly", durationMs: 6 * MIN })).message).toBe("“Sales weekly”, 6 min. If people were talking, their audio didn't reach the recorder.");
  expect(healthNotice("page-1:123", "remote_silent")).toMatchObject({ id: "health:page-1:123", title: "Problem recording the call" });
  // A service that does not answer is started with the product CLI, never with a development script.
  expect(healthNotice("x", "service_down").message).toContain(`Run ${START_COMMAND} in a terminal.`);
  // A reload the worker gave up on: the user is told where to do it.
  expect(reloadNotice()).toEqual({
    id: "extension:reload", title: "Reload Meet Assistant",
    message: `Chrome didn't switch to the extension's new version. Open ${EXTENSIONS_PAGE} and reload Meet Assistant.`,
  });
  for (const n of [callNotice(call("a", "empty")), healthNotice("x", "no_page"), healthNotice("x", "disk_full"), reloadNotice()]) {
    expect(`${n.title} ${n.message}`).not.toContain("—");
  }
});

test("the low-disk notification comes once, and again only after the disk had room", () => {
  const low = { free: 3.2e9, total: 500e9, state: "low" as const };
  let step = diskCheck(false, low);
  expect(step).toEqual({ warned: true, notice: { id: "disk:low", title: "Low disk space", message: "3.2 GB left. New calls may not be recorded in full." } });
  expect(diskCheck(true, low)).toEqual({ warned: true, notice: null });
  expect(diskCheck(true, { ...low, state: "critical", free: 0.5e9 }).notice).toBeNull();
  expect(diskCheck(true, { free: 6e9, total: 500e9, state: "ok" })).toEqual({ warned: true, notice: null }); // not yet re-armed
  step = diskCheck(true, { free: 9e9, total: 500e9, state: "ok" });
  expect(step).toEqual({ warned: false, notice: null });
  expect(diskCheck(false, low).notice).not.toBeNull();
  expect(diskCheck(true, null)).toEqual({ warned: true, notice: null }); // a service without /v2/status
  // A test override of the service's threshold can report "low" with plenty of room: still only once.
  expect(diskCheck(true, { free: 50e9, total: 500e9, state: "low" }).notice).toBeNull();
});

test("a stored state from an older build is only trusted in its own shape", async () => {
  const { isSeen } = await import("../../extension/src/notify");
  expect(isSeen({ primedAt: NOW, calls: {} } satisfies Seen)).toBe(true);
  expect(isSeen({ calls: {} })).toBe(false);
  expect(isSeen("x")).toBe(false);
});

test("a finished meeting is announced once across a grouped same-tab rejoin", () => {
  const original = call("mu0abc-def", "ready", { startedAt: NOW + 1000, endedAt: NOW + MIN });
  const first = diffCalls(diffCalls(null, [], NOW).seen, [original], NOW + MIN);
  expect(first.notify.map(c => c.id)).toEqual([original.id]);
  const group = { ...original, id: "mu0abc-def~1", parts: ["mu0abc-def~1", "mu0abc-def"], status: "recording" as const, endedAt: null };
  const live = diffCalls(first.seen, [group], NOW + 2 * MIN);
  expect(live.notify).toEqual([]);
  const ready = diffCalls(live.seen, [{ ...group, status: "ready", endedAt: NOW + 3 * MIN }], NOW + 3 * MIN);
  expect(ready.notify).toEqual([]);
});

test("splitting a finished group doesn't announce the older recording again", () => {
  const original = call("first", "ready", { startedAt: NOW + 1000, endedAt: NOW + MIN });
  const later = call("later", "ready", { startedAt: NOW + 2 * MIN, endedAt: NOW + 3 * MIN });
  const group = { ...original, endedAt: later.endedAt, parts: [original.id, later.id] };
  const seen = diffCalls(null, [], NOW).seen;
  const first = diffCalls(seen, [group], NOW + 3 * MIN);
  expect(callNotices(first.notify)[0]?.message).toContain("2 recordings");
  const split = diffCalls(first.seen, [later, original], NOW + 4 * MIN);
  expect(split.notify).toEqual([]);
});

test("separately listed same-tab visits sharing an unused part number remain distinct", () => {
  const empty = call("mu0abc-def~1", "empty", { startedAt: NOW + 1000, endedAt: NOW + 20_000, durationMs: 19_000, participants: [] });
  const ready = call("mu0abc-def", "ready", { startedAt: NOW + MIN, endedAt: NOW + 2 * MIN });
  const first = diffCalls(diffCalls(null, [], NOW).seen, [ready, empty], NOW + 2 * MIN);
  expect(first.notify.map(c => c.id)).toEqual([ready.id]);
  expect(diffCalls(first.seen, [ready, empty], NOW + 3 * MIN).notify).toEqual([]);
});
