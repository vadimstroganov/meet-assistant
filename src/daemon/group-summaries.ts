import { mkdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { Database } from "bun:sqlite";
import { chatKind } from "../core/chat";
import { MAX_SUMMARY_ATTEMPTS, SUMMARY_BACKOFF_MS, type Turn } from "../core/queries";
import { dbIdOf, groupNotesFor, listCalls, meetingSummary, readGroupNotesInput, type HiddenLookup, type Runtime } from "../recorder/calls";
import { readJson, writeJsonAtomic } from "../recorder/files";
import { groupDue, groupHasTranscript, groupNotesEligible, markAutomaticGroupNotes, writeGroupNotes, type GroupNotes } from "../recorder/group-notes";
import { hiddenCalls } from "../store/hidden";
import { backlogCutoff, type SummaryJob, type SummaryWork } from "../summarize";
import type { DaemonContext } from "./main";

/** Snapshot the group's eligibility at the live finish, independently of any later regrouping. */
export function authorizeFinishedGroupNotes(root: string, dir: string, rt: Runtime, hidden: HiddenLookup, now: number): void {
  const meeting = meetingSummary(root, basename(dir), rt, hidden);
  if (!meeting?.guard || !groupHasTranscript(meeting) || meeting.startedAt < Date.parse(backlogCutoff(new Date(now)))) return;
  if (!readGroupNotesInput(root, meeting, rt)?.transcript?.turns.length) return;
  markAutomaticGroupNotes(join(root, meeting.id), groupNotesFor(root, meeting, rt));
}

/** Keep broken directory writes from spending again every pass, including after a worker restart. */
export function groupPersistenceRetries(ctx: DaemonContext) {
  const file = join(ctx.paths.stateDir, "group-notes-retry.json");
  const stored = readJson<Record<string, number>>(file);
  const deadlines = new Map(Object.entries(stored ?? {}).filter(([, until]) => Number.isFinite(until)));
  const key = (state: GroupNotes) => `${state.membership}:${state.hash}:${state.revision}`;
  return {
    deadline: (state: GroupNotes) => deadlines.get(key(state)),
    defer(state: GroupNotes, now: number, error: unknown) {
      ctx.log(`ai: could not write whole-meeting notes: ${String(error)}`);
      const cutoff = Date.parse(backlogCutoff(new Date(now)));
      for (const [id, until] of deadlines) if (until < cutoff) deadlines.delete(id);
      deadlines.set(key(state), now + SUMMARY_BACKOFF_MS[0]!);
      try {
        mkdirSync(ctx.paths.stateDir, { recursive: true, mode: 0o700 });
        writeJsonAtomic(file, Object.fromEntries(deadlines));
      } catch (writeError) {
        ctx.log(`ai: could not persist the whole-meeting notes retry time: ${String(writeError)}`);
      }
    },
  };
}

export function meetingSummaryJobs(ctx: DaemonContext, db: Database, now: () => Date,
  retries = groupPersistenceRetries(ctx)) {
  const root = ctx.recorderPaths.callsDir ?? ctx.paths.recordingsDir;
  const runtime = (): Runtime => ctx.recorder.runtime?.() ?? {
    current: null, queued: [], selfName: ctx.config().selfName, mergeGapMinutes: ctx.config().mergeGapMinutes,
  };
  const hidden = () => hiddenCalls(db);
  const passStarted = now().getTime();
  const recordings = new Map<string, number>();
  const jobs: (SummaryJob & { startedAt: number; retryingAfterWrite: boolean })[] = [];
  const rt = runtime();

  for (const meeting of listCalls(root, Infinity, rt, hidden)) {
    for (const id of meeting.parts ?? [meeting.id]) {
      const dbId = dbIdOf(join(root, id));
      if (dbId) recordings.set(dbId, meeting.startedAt);
    }
    if (!meeting.guard || !groupHasTranscript(meeting)) continue;
    const dir = join(root, meeting.id);
    const initial = groupNotesFor(root, meeting, rt);
    const deadline = retries.deadline(initial);
    if (!groupDue(initial, passStarted) || (deadline ?? 0) > passStarted ||
        !groupNotesEligible(meeting, initial, passStarted)) continue;
    const detail = readGroupNotesInput(root, meeting, rt);
    if (!detail?.transcript?.turns.length) continue;
    const t = detail.transcript;

    // Recheck synchronously before running or saving. A boundary, new visit or hidden row can change the inputs
    // while the model is running, and a same-tab rejoin can move the group state to a different directory.
    const current = () => {
      const rt = runtime();
      const latest = listCalls(root, Infinity, rt, hidden).find(summary => summary.guard?.digest === initial.membership);
      if (!latest || !groupHasTranscript(latest)) return null;
      const state = groupNotesFor(root, latest, rt);
      return state.hash === initial.hash && state.revision === initial.revision
        ? { dir: join(root, latest.id), state } : null;
    };
    const persist = (target: string, state: GroupNotes) => {
      try {
        writeGroupNotes(target, state);
        return true;
      } catch (error) {
        retries.defer(state, now().getTime(), error);
        return false;
      }
    };
    // Verify a previously broken location can accept the state before spending on the replacement.
    if (deadline !== undefined && !persist(dir, initial)) continue;
    const turns: Turn[] = t.turns.map(turn => ({
      speaker_id: turn.speakerId, speaker_name: turn.speakerName, text: turn.text,
      start_time: turn.startTime, end_time: turn.endTime, kind: chatKind(turn.via),
    }));
    const work: SummaryWork = {
      meta: { title: t.title, meetingDate: t.meetingDate, gaps: t.gaps },
      names: [...new Set([...detail.summary.participants, ...t.speakers.map(speaker => speaker.name)])],
      turns, attempts: initial.attempts, errorKind: initial.errorKind,
      callId: meeting.id,
      current: () => current() !== null,
      save(notes, model, at) {
        const latest = current();
        if (!latest) return false;
        return persist(latest.dir, { ...latest.state, state: "ready", notes, attempts: 0, model, at,
          requestedMembership: undefined,
          nextAt: undefined, errorKind: undefined, error: undefined });
      },
      fail(record) {
        const latest = current();
        if (!latest) return;
        const { state } = latest;
        const attempts = state.attempts + (record.charge ? 1 : 0);
        const delay = record.charge ? SUMMARY_BACKOFF_MS[Math.min(attempts, SUMMARY_BACKOFF_MS.length) - 1] : record.deferMs;
        persist(latest.dir, {
          ...state, attempts, nextAt: delay === undefined ? state.nextAt : record.now.getTime() + delay,
          state: attempts >= MAX_SUMMARY_ATTEMPTS ? "failed" : state.state,
          errorKind: record.kind, error: record.message.slice(0, 1000),
        });
      },
    };
    jobs.push({ id: meeting.id, startedAt: meeting.startedAt, retryingAfterWrite: deadline !== undefined, load: () => {
      const latest = current();
      return latest && groupDue(latest.state, now().getTime()) ? work : null;
    } });
  }

  return {
    jobs,
    /** Group members queue alongside their meeting. Imported and historical rows retain their normal date. */
    recordingTime(id: string, meetingTime: string | null): number {
      return recordings.get(id) ?? (Date.parse(meetingTime ?? "") || 0);
    },
  };
}
