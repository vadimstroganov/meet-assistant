import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  activateGroupNotes, groupActivationWarning, groupNotesEligible, groupStateFor, markAutomaticGroupNotes, readGroupNotes,
  requestGroupNotes, storedGroupNotes, writeGroupNotes,
} from "../../src/recorder/group-notes";
import type { CallSummary } from "../../extension/src/shared";
import { SUMMARY } from "../ai-fakes";

const membership = "a".repeat(64);
const otherMembership = "b".repeat(64);

test("a corrupt group-notes activation is repaired at the current time", () => {
  const root = mkdtempSync(join(tmpdir(), "meet-group-activation-repair-"));
  try {
    const file = join(root, "group-notes-activation.json");
    writeFileSync(file, "{broken");
    expect(groupActivationWarning(root)).toContain("invalid");
    const now = Date.parse("2026-09-26T10:00:00Z");
    expect(activateGroupNotes(root, now)).toBe(now);
    expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ activatedAt: now });
    expect(activateGroupNotes(root, now + 60_000)).toBe(now);
    expect(groupActivationWarning(root)).toContain("repaired");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("activation is written once and a file timestamp cannot authorize whole-meeting notes", () => {
  const root = mkdtempSync(join(tmpdir(), "meet-group-activation-"));
  try {
    const now = Date.parse("2026-09-26T10:00:00Z");
    const activated = now - 60_000;
    expect(activateGroupNotes(root, activated)).toBe(activated);
    expect(activateGroupNotes(root, now)).toBe(activated);
    expect(JSON.parse(readFileSync(join(root, "group-notes-activation.json"), "utf8"))).toEqual({ activatedAt: activated });
    expect(groupActivationWarning(root)).toBeNull();
    const done = join(root, "done.json");
    writeFileSync(done, "{}");
    const meeting = { parts: [".", "missing"], startedAt: now - 7 * 86_400_000 } as CallSummary;
    const state = groupStateFor(null, "old", membership);
    utimesSync(done, now / 1000, now / 1000);
    expect(groupNotesEligible(meeting, state, now - 30_000)).toBe(false);
    markAutomaticGroupNotes(root, state);
    const captured = groupStateFor(storedGroupNotes(root, membership), "old", membership);
    expect(groupNotesEligible(meeting, captured, now)).toBe(true);
    expect(groupNotesEligible(meeting, captured, now + 1)).toBe(false);
    expect(readGroupNotes(state, false, false)).toEqual({ notesState: "unwritten", notes: null });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a manual retry clears failures and persists once until a guarded save", () => {
  const root = mkdtempSync(join(tmpdir(), "meet-group-retry-"));
  try {
    const failed = { ...groupStateFor(null, "old", membership), state: "failed" as const, attempts: 3, nextAt: 123 };
    requestGroupNotes(root, failed, membership);
    const requested = storedGroupNotes(root, membership)!;
    expect(requested).toEqual({ membership, hash: "old", revision: "", state: "pending", notes: null, attempts: 0, requestedMembership: membership });
    const returned = groupStateFor(requested, "new", membership);
    expect(returned).toMatchObject({ requestedMembership: membership, hash: "new", state: "pending" });
    expect(groupStateFor(requested, "new", otherMembership).requestedMembership).toBeUndefined();
    requestGroupNotes(root, returned, membership);
    expect(storedGroupNotes(root, membership)).toEqual(requested);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("changing group inputs hides stale ready notes while retaining the stored result", () => {
  const root = mkdtempSync(join(tmpdir(), "meet-group-stale-"));
  try {
    const ready = { ...groupStateFor(null, "old", membership), state: "ready" as const, notes: SUMMARY };
    writeGroupNotes(root, ready);
    const saved = storedGroupNotes(root, membership);
    expect(readGroupNotes(groupStateFor(saved, "old", membership)).notes).toEqual(SUMMARY);
    expect(readGroupNotes(groupStateFor(saved, "new", membership))).toEqual({ notesState: "updating", notes: null });
    expect(saved?.notes).toEqual(SUMMARY);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy notes requests that only name directories require fresh confirmation", () => {
  const saved = { hash: "old", revision: "r1", state: "pending" as const, notes: null, attempts: 0,
    requestedParts: ["first", "later"] };
  const state = groupStateFor(saved, "new", membership, "old");
  expect(state.requestedMembership).toBeUndefined();
  expect(readGroupNotes(state, false, false).notesState).toBe("unwritten");
});
