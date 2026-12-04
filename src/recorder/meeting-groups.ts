import type { CallDetail, CallSummary, MembershipGuard } from "../../extension/src/shared";
import { isPlaceholderSpeaker, placeholderSpeaker } from "../core/speakers";
import type { Transcript } from "./pipeline";
import { isRecordingIdentity, recordingMembership } from "./recording-id";

export { GROUP_BOUNDARY } from "./wire-contract";

export interface GroupBoundary {
  action: "split" | "merge";
  previousKey: string;
  mergedMembers?: string[];
}

// Keep recording identities out of the extension's CallSummary wire format.
export const recordingIdentities = new WeakMap<CallSummary, string>();

export interface Recording {
  summary: CallSummary;
  canGroup: boolean;
  boundary: GroupBoundary | null;
  groupOnly?: boolean;
}

export function membershipGuard(members: readonly CallSummary[]): MembershipGuard | undefined {
  const identities = members.map(member => recordingIdentities.get(member));
  return identities.every(isRecordingIdentity) ? recordingMembership(identities) : undefined;
}

export function guardFor(summary: CallSummary): MembershipGuard | undefined {
  return summary.parts ? summary.guard : membershipGuard([summary]);
}

export function matchesMembership(expected: MembershipGuard, actual: MembershipGuard | undefined): boolean {
  return expected.count === actual?.count && expected.digest === actual.digest;
}

const priority: Record<CallSummary["status"], number> = {
  empty: 0, ready: 1, failed: 2, retrying: 3, processing: 4, recording: 5,
};

export function boundaryMatches(boundary: GroupBoundary | null, previous: CallSummary | undefined): boolean {
  const identity = previous && recordingIdentities.get(previous);
  return identity !== undefined && boundary?.previousKey === identity;
}

function aggregate(members: CallSummary[], mergePrevious?: string, mergePreviousGuard?: MembershipGuard): CallSummary {
  const first = members[0]!;
  const previous = mergePrevious === undefined ? {} : { mergePrevious, mergePreviousGuard };
  if (members.length === 1) return Object.assign(first, previous);
  const leastFinished = members.reduce((a, b) => priority[a.status] >= priority[b.status] ? a : b);
  return {
    ...first, ...previous, guard: membershipGuard(members), parts: members.map(m => m.id), endedAt: members.at(-1)!.endedAt,
    participants: [...new Set(members.flatMap(m => m.participants))],
    turns: members.reduce((n, m) => n + m.turns, 0),
    durationMs: members.reduce((n, m) => n + (m.durationMs ?? 0), 0),
    status: leastFinished.status, error: leastFinished.error, nextAttemptAt: leastFinished.nextAttemptAt,
  };
}

export function groupRecordings(recordings: Recording[], gapMinutes: number): CallSummary[] {
  recordings.sort((a, b) => a.summary.startedAt - b.summary.startedAt || a.summary.id.localeCompare(b.summary.id));
  const explicitLinks = new Map<string, string>();
  for (const { boundary } of recordings) {
    const linked = boundary?.mergedMembers;
    if (!Array.isArray(linked) || !linked.every(isRecordingIdentity)) continue;
    for (let i = 1; i < linked.length; i++) explicitLinks.set(linked[i]!, linked[i - 1]!);
  }
  const groups: CallSummary[] = [];
  let members: CallSummary[] = [];
  let mergePrevious: string | undefined;
  let mergePreviousGuard: MembershipGuard | undefined;
  let groupOnly = false;
  const finishGroup = () => {
    if (members.length > 1 || (members.length === 1 && !groupOnly)) {
      groups.push(aggregate(members, mergePrevious, mergePreviousGuard));
    }
  };
  let canGroupPrevious = false;
  let gapFrom: number | null = null;
  for (const { summary, boundary, canGroup, groupOnly: hiddenAlone } of recordings) {
    const prev = members.at(-1);
    const adjacent = canGroupPrevious && canGroup && !!summary.code && prev?.code === summary.code &&
      prev.endedAt !== null && prev.endedAt <= summary.startedAt;
    const action = boundaryMatches(boundary, prev) ? boundary?.action : undefined;
    const automatic = gapMinutes > 0 && gapFrom !== null && summary.startedAt - gapFrom <= gapMinutes * 60_000;
    const identity = recordingIdentities.get(summary);
    const previousIdentity = prev && recordingIdentities.get(prev);
    const linked = identity !== undefined && previousIdentity !== undefined && explicitLinks.get(identity) === previousIdentity;
    if (adjacent && action !== "split" && (action === "merge" || linked || automatic)) {
      members.push(summary);
      // A manual merge starts the later meeting's own window at its head, including an empty head.
      if (action === "merge") gapFrom = summary.endedAt;
    } else {
      const visiblePrevious = members.length > 1 || !groupOnly;
      finishGroup();
      mergePrevious = adjacent && visiblePrevious ? prev.id : undefined;
      mergePreviousGuard = mergePrevious !== undefined ? membershipGuard(members) : undefined;
      members = [summary];
      groupOnly = hiddenAlone ?? false;
      gapFrom = summary.endedAt;
    }
    if (summary.status !== "empty") gapFrom = summary.endedAt;
    canGroupPrevious = canGroup;
  }
  finishGroup();
  return groups;
}

type RecordingDetail = Pick<CallDetail<Transcript>, "summary" | "transcript" | "lateAudio">;

function shifted<T extends { startTime: number; endTime: number }>(item: T, offset: number): T {
  return { ...item, startTime: item.startTime + offset, endTime: item.endTime + offset };
}

export function mergedDetail(summary: CallSummary, members: RecordingDetail[]): CallDetail<Transcript> {
  const breaks: NonNullable<CallDetail["breaks"]> = [];
  const lateAudio: NonNullable<CallDetail["lateAudio"]> = [];
  const turns: Transcript["turns"] = [];
  const gaps: Transcript["gaps"] = [];
  const speakers = new Map<string, number>();
  let unknownCount = 0;
  let template: Transcript | null = null;
  for (const [i, member] of members.entries()) {
    const offset = (member.summary.startedAt - summary.startedAt) / 1000;
    if (i > 0) breaks.push({ at: offset, gap: (member.summary.startedAt - members[i - 1]!.summary.endedAt!) / 1000 });
    for (const span of member.lateAudio ?? []) lateAudio.push(shifted(span, offset));
    if (!member.transcript) {
      if (member.summary.status === "failed" && member.summary.endedAt !== null) {
        gaps.push({ channel: "recording", startTime: offset, endTime: (member.summary.endedAt - summary.startedAt) / 1000, reason: "recording failed" });
      }
      continue;
    }
    template ??= member.transcript;
    const transcriptStart = Date.parse(member.transcript.meetingDate);
    const transcriptOffset = Number.isFinite(transcriptStart) ? (transcriptStart - summary.startedAt) / 1000 : offset;
    for (const gap of member.transcript.gaps ?? []) gaps.push(shifted(gap, transcriptOffset));
    // Unknown speaker numbers are local to each recording.
    const placeholders = new Map<string, string>();
    for (const turn of member.transcript.turns) {
      let name = turn.speakerName;
      if (isPlaceholderSpeaker(name)) {
        if (!placeholders.has(name)) placeholders.set(name, placeholderSpeaker(++unknownCount));
        name = placeholders.get(name)!;
      }
      if (!speakers.has(name)) speakers.set(name, speakers.size);
      turns.push({ ...shifted(turn, transcriptOffset), index: turns.length, speakerId: speakers.get(name)!, speakerName: name });
    }
  }
  const complete = !members.some(m => m.summary.status === "ready" && !m.transcript);
  const transcript: Transcript | null = template && complete ? {
    ...template, id: summary.id, title: summary.title, meetingDate: new Date(summary.startedAt).toISOString(),
    duration: (summary.durationMs ?? 0) / 60_000,
    language: members[0]?.transcript?.language ?? summary.language,
    participants: summary.participants.map(name => ({ name, email: null })),
    speakers: [...speakers].map(([name, id]) => ({ name, id })), turns, gaps,
  } : null;
  return { summary, transcript, breaks, ...(lateAudio.length ? { lateAudio } : {}) };
}
