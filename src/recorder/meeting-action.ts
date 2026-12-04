import { join } from "node:path";
import type { MembershipGuard } from "../../extension/src/shared";
import { callSummary, listCalls, meetingSummary, type HiddenLookup, type Runtime } from "./calls";
import { readJson, writeJsonAtomic } from "./files";
import { boundaryMatches, GROUP_BOUNDARY, guardFor, matchesMembership, recordingIdentities, type GroupBoundary } from "./meeting-groups";
import { isRecordingIdentity } from "./recording-id";

type Unavailable = { ok: false; status: 404 | 409 | 412; error: string };

export const changedMembership = { ok: false, status: 412, error: "The recordings in this meeting changed." } as const;
const unavailable = { ok: false, status: 409, error: "This recording boundary is unavailable." } as const;
export const guardRequired = { ok: false, status: 409, error: "Update the extension to change this meeting.", code: "meeting_guard_required" } as const;

export function meetingForAction(callsDir: string, id: string, rt: Runtime, hidden?: HiddenLookup, startedAt?: number,
  expected?: MembershipGuard) {
  const summary = meetingSummary(callsDir, id, rt, hidden);
  if (!summary) return expected ? changedMembership : { ok: false, status: 404, error: "Meeting not found." } as const;
  if (summary.parts && !expected) return guardRequired;
  if (startedAt !== undefined && startedAt !== summary.startedAt) return changedMembership;
  if (expected && !matchesMembership(expected, guardFor(summary))) return changedMembership;
  return { ok: true, summary, members: summary.parts ?? [summary.id] } as const;
}

export function setGroupBoundary(callsDir: string, id: string, action: GroupBoundary["action"], rt: Runtime,
  hidden?: HiddenLookup, previousId?: string, expected?: MembershipGuard, previousGuard?: MembershipGuard):
  { ok: true; id: string } | Unavailable {
  const target = callSummary(callsDir, id, rt);
  const meetings = listCalls(callsDir, Infinity, rt, hidden);
  const meeting = meetings.find(s => s.id === id || s.parts?.includes(id));
  if (!target || !meeting) return expected ? changedMembership : { ok: false, status: 404, error: "Recording not found." };
  if (expected && !matchesMembership(expected, guardFor(meeting))) return changedMembership;

  const index = meeting.parts?.indexOf(id) ?? -1;
  const previous = index > 0 ? meeting.parts![index - 1] : meeting.mergePrevious;
  if (previousId !== undefined && previousId !== previous) return changedMembership;
  if (action === "merge" && previousGuard &&
      !matchesMembership(previousGuard, meeting.mergePreviousGuard)) return changedMembership;

  const predecessor = previous ? callSummary(callsDir, previous, rt) : null;
  const previousKey = predecessor && recordingIdentities.get(predecessor);
  if (!predecessor || !previousKey || !recordingIdentities.has(target)) return unavailable;
  const path = join(callsDir, id, GROUP_BOUNDARY);
  const saved = readJson<GroupBoundary>(path);
  if (saved?.action === action && boundaryMatches(saved, predecessor)) return { ok: true, id: meeting.id };
  if ((action === "split" && index <= 0) || (action === "merge" && index > 0)) return unavailable;

  const previousMeeting = meetings.find(m => m.id === predecessor.id || m.parts?.includes(predecessor.id));
  const mergedMembers = action === "merge" && previousMeeting
    ? [previousMeeting, meeting].flatMap(m => (m.parts ?? [m.id]).map(part => {
      const recording = callSummary(callsDir, part, rt);
      return recording ? recordingIdentities.get(recording) : undefined;
    }))
    : Array.isArray(saved?.mergedMembers) ? saved.mergedMembers.filter(isRecordingIdentity) : undefined;
  if (mergedMembers && !mergedMembers.every(isRecordingIdentity)) return changedMembership;
  writeJsonAtomic(path, { action, previousKey, mergedMembers } satisfies GroupBoundary);
  const updated = meetingSummary(callsDir, id, rt, hidden);
  return { ok: true, id: updated?.id ?? id };
}
