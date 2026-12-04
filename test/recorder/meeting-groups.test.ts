import { expect, test } from "bun:test";
import { rejoinLabel, speakerBlocks, type CallDetail, type CallSummary } from "../../extension/src/shared";
import { groupRecordings, guardFor, membershipGuard, mergedDetail, recordingIdentities, type Recording } from "../../src/recorder/meeting-groups";
import { toMarkdown, type Transcript } from "../../src/recorder/pipeline";

function recording(id: string, start: number, end: number | null, status: CallSummary["status"] = "ready", code: string | null = "abc-defg-hij"): Recording {
  const summary: CallSummary = { id, part: 1, title: id, code, startedAt: start, endedAt: end,
    status, participants: [id], turns: status === "empty" ? 0 : 1, durationMs: end === null ? 0 : end - start };
  recordingIdentities.set(summary, "legacy:" + id.repeat(64).slice(0, 64));
  return { summary, boundary: null, canGroup: true };
}

test("only adjacent nonoverlapping recordings with the same nonempty code group", () => {
  const list = [recording("a", 1000, 2000), recording("b", 3000, 4000, "ready", "other"), recording("c", 5000, 6000)];
  expect(groupRecordings(list, 20).map(s => s.id)).toEqual(["a", "b", "c"]);
  expect(groupRecordings([recording("a", 1000, 4000), recording("b", 3000, 5000)], 20)).toHaveLength(2);
  expect(groupRecordings([recording("a", 1000, null, "recording"), recording("b", 3000, 5000)], 20)).toHaveLength(2);
  expect(groupRecordings([recording("a", 1000, 2000, "ready", null), recording("b", 3000, 5000, "ready", null)], 20)).toHaveLength(2);
});

test("the first empty visit anchors the window and the least finished member determines status", () => {
  const a = recording("a", 1000, 2000, "empty");
  const b = recording("b", 60_000, 61_000, "empty");
  const c = recording("c", 62_000, 63_000, "failed");
  c.summary.error = "Unavailable";
  const grouped = groupRecordings([c, b, a], 1);
  expect(grouped).toHaveLength(1);
  expect(grouped[0]).toMatchObject({ id: "a", title: "a", parts: ["a", "b", "c"], durationMs: 3000,
    participants: ["a", "b", "c"], status: "failed", error: "Unavailable", guard: membershipGuard([a.summary, b.summary, c.summary]) });
  const d = recording("d", 62_001, 63_000);
  expect(groupRecordings([a, b, d], 1)).toHaveLength(2);
  const live = recording("d", 64_000, null, "recording");
  expect(groupRecordings([a, b, c, live], 1)[0]?.status).toBe("recording");
});

test("persisted merges work with zero window, matching splits win, and old directory keys are ignored", () => {
  const a = recording("a", 1000, 2000);
  const b = recording("b", 3000, 4000);
  const c = recording("c", 5000, 6000);
  const keys = [a, b, c].map(r => recordingIdentities.get(r.summary)!);
  b.boundary = { action: "merge", previousKey: keys[0]!, mergedMembers: keys };
  expect(groupRecordings([a, b, c], 0)[0]?.parts).toEqual(["a", "b", "c"]);
  c.boundary = { action: "split", previousKey: keys[1]! };
  const split = groupRecordings([a, b, c], 20);
  expect(split.map(s => s.id)).toEqual(["a", "c"]);
  expect(split[1]).toMatchObject({ mergePrevious: "b", mergePreviousGuard: membershipGuard([a.summary, b.summary]) });
  b.boundary = { action: "merge", previousKey: "a", mergedMembers: ["a", "b", "c"] };
  expect(groupRecordings([a, b, c], 0)).toHaveLength(3);
  a.canGroup = false;
  b.boundary = { action: "merge", previousKey: keys[0]! };
  expect(groupRecordings([a, b], 20)).toHaveLength(2);
});

test("unidentified members never produce a membership guard", () => {
  const a = recording("a", 1000, 2000);
  const b = recording("b", 3000, 4000);
  expect(guardFor(a.summary)).toEqual(membershipGuard([a.summary]));
  recordingIdentities.delete(b.summary);
  expect(membershipGuard([a.summary, b.summary])).toBeUndefined();
  expect(groupRecordings([a, b], 20)[0]?.guard).toBeUndefined();
});

function detail(record: Recording, clock: number): CallDetail<Transcript> {
  return { summary: record.summary, transcript: {
    schema: "google-meet-catcher/transcript@1", id: record.summary.id, title: record.summary.title,
    meetingDate: new Date(clock).toISOString(), meetingLink: null, duration: 1, language: "en",
    participants: [], speakers: [{ id: 0, name: "Speaker 1" }],
    turns: [{ index: 0, speakerId: 0, speakerName: "Speaker 1", startTime: 0, endTime: 1,
      text: "A turn", sentiment: null, stream: "source", via: "audio" }],
    gaps: [{ channel: "source", startTime: 2, endTime: 3, reason: "unavailable" }],
  } };
}

test("merged detail uses transcript clocks for turns and gaps, separates placeholders and includes late audio and failures", () => {
  const a = recording("a", 1000, 11_000);
  const b = recording("b", 21_000, 31_000);
  const c = recording("c", 41_000, 51_000, "failed");
  const first = detail(a, 2000);
  const second = { ...detail(b, 23_000), lateAudio: [{ startTime: 5, endTime: 6 }] };
  const summary = groupRecordings([a, b, c], 20)[0]!;
  const result = mergedDetail(summary, [first, second, { summary: c.summary, transcript: null }]);
  expect(result.breaks).toEqual([{ at: 20, gap: 10 }, { at: 40, gap: 10 }]);
  expect(result.lateAudio).toEqual([{ startTime: 25, endTime: 26 }]);
  expect(result.transcript?.turns.map(t => [t.index, t.speakerId, t.speakerName, t.startTime, t.endTime])).toEqual([
    [0, 0, "Speaker 1", 1, 2], [1, 1, "Speaker 2", 22, 23],
  ]);
  expect(result.transcript?.gaps.map(g => [g.startTime, g.endTime, g.reason])).toEqual([
    [3, 4, "unavailable"], [24, 25, "unavailable"], [40, 50, "recording failed"],
  ]);
  expect(result.transcript?.language).toBe("en");
  const markdown = toMarkdown(result.transcript!, result.lateAudio, result.breaks);
  expect(markdown).toContain("[00:20] Rejoined after 10 sec\n[00:22] Speaker 2: A turn");
  expect(markdown).toEndWith("[00:40] Rejoined after 10 sec\n");
  expect(mergedDetail(summary, [first, { summary: b.summary, transcript: null }]).transcript).toBeNull();
});

test("rejoins split speaker blocks even across a short pause, and labels retain sub-minute precision", () => {
  const turns = [0, 10].map(startTime => ({ speakerName: "Alex", startTime, endTime: startTime + 1 }));
  expect(speakerBlocks(turns)).toHaveLength(1);
  expect(speakerBlocks(turns, [{ at: 5 }])).toHaveLength(2);
  expect([0, 0.5, 59, 60, 3600, 3660].map(rejoinLabel)).toEqual([
    "Rejoined", "Rejoined in under 1 sec", "Rejoined after 59 sec", "Rejoined after 1 min", "Rejoined after 1 hr", "Rejoined after 1 hr 1 min",
  ]);
});
