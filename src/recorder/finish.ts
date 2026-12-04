// Finishing calls. A call is finished 30 s after Meet's Leave, or after ten minutes without any voice or caption (up to
// thirty while its tab says it is still in the call; a laptop's sleep does not count, see noticeSuspend), and published
// once. One call at a time: the pipeline runs in a child process (job.ts) and everything around it stays here: the
// queue, the retry schedule, the check for voice that arrived meanwhile, the transcript files in the call directory,
// done.json, and, once published, deleting the audio of streams the transcript did not use and handing the rest to
// compression (compress.ts). "Published" means the call's transcript.json is final; getting it into the database is a
// separate, retryable step that reads that file (the store's outbox, src/store), so nothing here depends on the
// database. record() stays synchronous: nothing can reach the directory between the check for late voice and
// done.json. Every state file is written atomically (files.ts writeFileAtomic). A call its pipeline found going on past
// the part it ends (after a night or a weekend asleep the user rejoined in the same tab, or Meet came back; a call
// longer than the longest part; another meeting joined in the same tab, which ends the call before it at once, however
// long that meeting goes on) is published part by part: the rest becomes the next part in the page's directory as the
// part before is recorded (ingest.ts prepareNext).

import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { isDiskFull, readJson, readLines, writeJsonAtomic, type Log } from "./files";
import { ID, NEXT_PART_DIR, OWN_PART_DIR, VOICE_RMS, type Activity, type PreparedPart, type StoredEvent } from "./ingest";
import type { RunPipeline } from "./job";
import { PAGE_GAP_MS, PRUNED_FILE, STREAM_INDEX, SttIncomplete, hasStreamAudio, latestCallLanguage, latestCallTitle, partEvents, type PipelineResult } from "./pipeline";
import { meetingChange } from "./parts";
import { deleteAudio, lobbyMayBeCall } from "./retention";
import { DEFAULT_STT, sttFingerprint, type SttSettings } from "./stt/provider";
import { writeTranscript } from "./transcript-file";

export const ENDED_GRACE_MS = 30_000; // after Meet's leave, for the last batches in flight
// A tab replaying what it kept through an outage sends the call's audio long after the leave: the call is finished only
// once none of that has arrived for this long (ingest.ts Activity.lastBacklog), and for four times as long after a batch
// over a minute late (the page realm replays its own buffer in bursts, with pauses between them).
export const BACKLOG_QUIET_MS = 30_000;
const DEEP_BACKLOG_FACTOR = 4;
/** The longest a backlog holds a call that is otherwise over (silent, the leave not known), from the first sweep that held it. */
export const MAX_BACKLOG_HOLD_MS = 15 * 60_000;
/**
 * The same for a call whose leave is known. Only its own audio from before the leave counts as its backlog then
 * (ingest.ts backlogLevel), of which the tab holds a finite amount, so no stream can hold it for ever; and a tab left
 * open through an outage of a few minutes replays thousands of messages at the pace the service acknowledges them.
 */
export const MAX_LEFT_BACKLOG_HOLD_MS = 60 * 60_000;
export const SILENT_MS = 10 * 60_000; // no voice at all for this long also ends a call (tab left open, leave missed)
/**
 * ...unless the tab still says it is in the call (a dom.health with Meet's leave control, or a join, ingest.ts
 * inCallReport) made within IN_CALL_FRESH_MS, and its page still sends audio: then the call ends only after this much
 * silence. A coffee break in a workshop, or everyone muted while a slide deck is read, stays one call rather than "X"
 * and "X (part 2)" with separate notes; a tab left open on a call everyone else has left is still closed, half an hour
 * after the last word. Either way, and when a Leave ends the silence first, the call ends a minute after its last words
 * (pipeline.ts callEnd).
 */
export const IN_CALL_SILENT_MS = 30 * 60_000;
/** The tab reports once a minute; this allows one report lost and the next one late (a hidden tab's timers). */
export const IN_CALL_FRESH_MS = 150_000;
/**
 * A gap between two sweeps longer than this, and than four sweep periods, is a suspend (a laptop asleep stops the
 * service and the tabs alike): the sleep counts neither as silence nor as a leave's grace (ingest.ts suspended).
 */
export const SUSPEND_MS = 60_000;
// Provider outages (network, DeepInfra) are retried for about a day before a transcript is published with the failed
// stretches marked as holes. A key or balance the provider refuses is never published with holes (every request not
// yet cached would be one), and never retried on that schedule either (each retry would upload the whole call again
// with the same refused key): the call waits for the key at once, at the last delay, and the STT monitor
// (stt/monitor.ts) releases it earlier when a probe goes through, the key changes or the user runs `meet-assistant
// retry`. A refusal that came back for a key that has changed since the attempt started says nothing about the new
// key: the call is tried again with it, the attempt not counted. Refused attempts never use up the retry budget
// either (attempts.json `refused`): after an empty balance overnight, the first attempt after the top-up is a first
// attempt, not the last one that publishes holes. Cached responses make each retry pay only for what failed.
//
// On the last attempts gaps are allowed, but a call the service did not hear at all, or only a small part of (every
// request failed, or the holes cover most of its speech: DeepInfra down, the laptop offline), is neither published
// with holes nor finished `empty` ("nobody said anything"): like a refused account it keeps waiting at the last delay,
// never failed for good, and says "transcription service unreachable".
export const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3600_000, 6 * 3600_000, 12 * 3600_000];
/** How long a call the provider refused waits when nothing releases it earlier (the monitor's probe, a new key). */
export const ACCOUNT_WAIT_MS = RETRY_DELAYS_MS.at(-1)!;

/** What a finish reads from the configuration: the key of the configured STT provider only, and which provider. */
export interface FinishConfig { mergeGapMinutes?: number; selfName: string; language: string; apiKey: string | null; stt?: SttSettings }

/**
 * attempts.json: the retry schedule of a call that is not finished yet. `n`: attempts so far; `refused`: how many of
 * them the provider refused (the key or the balance), which do not count toward the retry budget; `account`: the last
 * one was refused; `unreachable`: the last one heard (almost) nothing from the service.
 */
export interface Attempts { n?: number; nextAt?: number; error?: string; stt?: boolean; account?: boolean; refused?: number; unreachable?: boolean }

/** The attempts that count toward the retry budget: all of them but the refused ones. */
export const countedAttempts = (a: Pick<Attempts, "n" | "refused"> | null): number => Math.max(0, (a?.n ?? 0) - (a?.refused ?? 0));

const finite = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

// Voice in one stream's batch index received since `since` (the same millisecond counts: the pipeline reads later),
// of batches that start before `before` (a time on the page's clock, which t0 is on).
function voicedAfter(index: string, since: number, before = Infinity): boolean {
  return readLines<{ rms?: unknown; received?: number; t0?: unknown }>(index).some(
    (b) => (b.received ?? 0) >= since && (typeof b.t0 !== "number" || b.t0 < before) && Array.isArray(b.rms) && b.rms.some((r) => typeof r === "number" && r > VOICE_RMS),
  );
}

// Voice that reached the page directory after the pipeline read it (the page kept sending while we worked); with
// `before`, only the voice recorded before that page time (what comes after it is the next part's, or not the call's).
function voicedSince(dir: string, since: number, before = Infinity): boolean {
  return readdirSync(dir).some((file) => STREAM_INDEX.test(file) && voicedAfter(join(dir, file), since, before));
}

// Captions from Meet's channel that reached the page directory after the pipeline read it: someone spoke meanwhile,
// perhaps with no voice in any stream (a same-room speaker). With `before`, only words said before then.
function captionsSince(dir: string, since: number, before = Infinity): boolean {
  const said = (item: unknown): boolean => {
    const t = (item as { t?: unknown } | null)?.t;
    return !(typeof t === "number" && t >= before);
  };
  return readLines<StoredEvent>(join(dir, "events.jsonl")).some((e) =>
    e.name === "meet.captions" && (e.received ?? 0) >= since && Array.isArray(e.data?.items) && e.data.items.some(said));
}

// A stream's audio: `<key>.pcm` as recorded, or `<key>.flac` once a finished call was compressed (a call finished
// again after a repair).
const STREAM_AUDIO = /^(.+)\.(?:pcm|flac)$/u;

/**
 * Deletes the audio of every stream a published transcript did not read (duplicates of a voice, silent slots, the
 * speaker mix when the per-person streams carried everyone) and records it in audio-pruned.json. Batch indexes stay:
 * the call's bounds are computed over all of them, so a re-run from the kept streams gives the same transcript.
 * A stream with voice received after `since` (the pipeline's start) is kept: the transcript never read that voice
 * (a batch resent late, a speaker heard only at the very end), and retention takes it after three days instead. With
 * `before`, where the next part starts, only voice from before it counts: the next part took a copy of what follows.
 * A call finished again by hand was pruned before: the record keeps the streams the earlier prunes deleted (the
 * pipeline does not choose them again, pipeline.ts prunedStreams) unless their audio is back. `streams` and `bytes`
 * returned are this prune's own.
 */
export function pruneUnused(dir: string, used: readonly string[], since: number, before = Infinity): { streams: string[]; bytes: number; kept: string[] } {
  const keep = new Set(used);
  const streams: string[] = [];
  const kept: string[] = [];
  let bytes = 0;
  const files = new Map<string, string[]>();
  for (const file of readdirSync(dir).sort()) {
    const key = STREAM_AUDIO.exec(file)?.[1];
    if (key !== undefined && !keep.has(key)) files.set(key, [...(files.get(key) ?? []), file]);
  }
  for (const [key, audio] of files) {
    if (voicedAfter(join(dir, `${key}.jsonl`), since, before)) {
      kept.push(key);
      continue;
    }
    for (const file of audio) {
      bytes += statSync(join(dir, file)).size;
      rmSync(join(dir, file), { force: true });
    }
    streams.push(key);
  }
  const earlier = readJson<{ streams?: unknown; bytes?: unknown }>(join(dir, PRUNED_FILE));
  const still = (Array.isArray(earlier?.streams) ? earlier.streams : [])
    .filter((key): key is string => typeof key === "string" && !keep.has(key) && !hasStreamAudio(dir, key));
  const total = bytes + (finite(earlier?.bytes) ?? 0);
  writeJsonAtomic(join(dir, PRUNED_FILE), { at: new Date().toISOString(), streams: [...new Set([...still, ...streams])].sort(), bytes: total });
  return { streams, bytes, kept };
}

export class Finisher {
  readonly queue: string[] = [];
  current: string | null = null; // the page being finished; a sweep during its run must not queue it again
  private busy = false;
  private keyWarned = false;
  // When even attempts.json could not be written, the retry schedule is kept here so the call is not rerun every sweep.
  private readonly held = new Map<string, number>();
  // When a sweep first found a call over but still receiving its own audio late (MAX_BACKLOG_HOLD_MS).
  private readonly heldSince = new Map<string, number>();
  // The calls silent for longer than SILENT_MS that stay open because their tab is still in the call (logged once).
  private readonly inCallHeld = new Set<string>();
  private lastSweep: number | null = null;

  constructor(private readonly o: {
    callsDir: string;
    /** The recorder's settings, read at the start of every finish. */
    config: () => FinishConfig;
    run: RunPipeline;
    ingest: {
      readonly activity: ReadonlyMap<string, Activity>;
      activityOf(page: string): Activity;
      suspended(before: number, ms: number, now: number): void;
      prepareNext(page: string, next: NonNullable<PipelineResult["next"]>, previous: { part: number; status: string; meetingPart?: number }): PreparedPart;
      continueWith(prepared: PreparedPart): string;
      discardNext(prepared: Pick<PreparedPart, "dir">): void;
    };
    disk: { critical(): boolean; markFull(): void };
    log: Log;
    compress?: (dir: string) => void; // a finished call's audio to lossless FLAC (compress.ts), in the background
    /** Told after done.json was written (the daemon wakes the store's outbox for a published call). Never throws here. */
    onFinished?: (dir: string) => void;
    onRecorded?: (page: string, dir: string, status: PipelineResult["status"]) => void;
    /** Told when the STT provider refused the key or the balance (the daemon's STT monitor, stt/monitor.ts). */
    onAccountError?: (reason: string) => void;
    /** Shorter waits for tests; the defaults are ENDED_GRACE_MS and BACKLOG_QUIET_MS. */
    endedGraceMs?: number;
    backlogQuietMs?: number;
    /** The service's sweep period, for telling a suspend (SUSPEND_MS); unset, no gap between sweeps is one. */
    sweepMs?: number;
  }) {}

  /** Forgets the retry times kept in memory (after attempts.json could not be written): the next sweep may run them. */
  release(): void {
    this.held.clear();
  }

  /** Queues every call that is over and not yet finished, then works through the queue. */
  sweep(now = Date.now()): void {
    this.noticeSuspend(now);
    let pages: string[] = [];
    try {
      if (existsSync(this.o.callsDir)) pages = readdirSync(this.o.callsDir);
    } catch (error) {
      this.o.log(`sweep failed: ${String(error)}`); // never let a filesystem hiccup take the service down
    }
    for (const page of pages) {
      if (!ID.test(page) || page === this.current || this.queue.includes(page)) continue;
      // Each entry on its own: a stray file (a keep-audio put in calls/ itself) or a directory that cannot be read
      // must not keep every other call from being finished.
      try {
        if (this.due(page, now)) this.queue.push(page);
      } catch (error) {
        this.o.log(`sweep skipped ${page}: ${String(error)}`);
      }
    }
    // An unhandled rejection ends a Bun process: nothing here may reach the top.
    this.drain().catch((error) => this.o.log(`finishing stopped: ${String(error)}`));
  }

  // A laptop asleep stops this service and the tabs alike, and on waking the first sweep finds the clock far ahead of
  // the last one. That time was neither silence nor time to wait for a leave's last batches: without this, every call
  // open over the sleep was finished at the wake, a live one split into parts. The sleep began after the last sweep
  // and at most one period later (the next was due then), so what was set by then moves on by the gap less a period.
  private noticeSuspend(now: number): void {
    const every = this.o.sweepMs;
    const last = this.lastSweep;
    this.lastSweep = now;
    if (every === undefined || last === null || now - last <= Math.max(SUSPEND_MS, 4 * every)) return;
    const before = last + every;
    const ms = now - before;
    this.o.ingest.suspended(before, ms, now);
    for (const [page, since] of this.heldSince) if (since <= before) this.heldSince.set(page, Math.min(since + ms, now));
    this.o.log(`the service was suspended for about ${Math.round(ms / 60_000)} min (the laptop slept): the open calls' silence and grace resume from before it`);
  }

  // Whether a call directory is over, not yet finished, and not waiting for its next attempt.
  private due(page: string, now: number): boolean {
    const dir = join(this.o.callsDir, page);
    if (!statSync(dir).isDirectory() || existsSync(join(dir, "done.json"))) return false;
    if ((this.held.get(page) ?? 0) > now) return false;
    const retry = readJson<Attempts>(join(dir, "attempts.json"));
    if (retry?.nextAt !== undefined && now < retry.nextAt) return false;
    const state = this.o.ingest.activityOf(page);
    // Over: the leave's grace has passed, or no voice for SILENT_MS (IN_CALL_SILENT_MS while the tab is in the call). Or
    // another meeting was joined in the same tab as long ago (its grace, for the last batches of the call before it):
    // that call is over whatever the other meeting does in the same directory, however long its tab stays in that one,
    // and the pipeline ends it at that join (the other meeting goes on as the next part).
    const grace = this.o.endedGraceMs ?? ENDED_GRACE_MS;
    const ended = (state.endedAt !== null && now - state.endedAt > grace) || (state.otherMeeting != null && now - state.otherMeeting > grace);
    const silent = now - state.lastVoice;
    if (!ended && silent <= SILENT_MS) {
      this.heldSince.delete(page);
      this.inCallHeld.delete(page);
      return false;
    }
    // A leave's grace is waited out however long the silence before it: its last batches are in flight, and a Leave
    // clicked by accident during a break the call is held open through is taken back by a Rejoin within it. So is the
    // grace of a join to another meeting.
    if (!ended && (state.endedAt !== null || state.otherMeeting != null)) return false;
    // Held only while the page's audio still comes (every live stream sends a batch every 2 s, silence included): a
    // hole of PAGE_GAP_MS in it is a laptop asleep to the pipeline (callEnd), which would drop what follows it.
    const inCall = now - (state.inCallAt ?? 0) <= IN_CALL_FRESH_MS && now - (state.lastBatch ?? 0) < PAGE_GAP_MS;
    if (!ended && silent <= IN_CALL_SILENT_MS && inCall) {
      if (!this.inCallHeld.has(page)) {
        this.inCallHeld.add(page);
        this.o.log(`${page} has been silent for ${Math.round(silent / 60_000)} min, but its tab is still in the call: it stays open for up to ${IN_CALL_SILENT_MS / 60_000} min of silence`);
      }
      this.heldSince.delete(page);
      return false;
    }
    this.inCallHeld.delete(page);
    // The tab is still delivering the call's own audio (a backlog after an outage): not over yet, but for no longer
    // than MAX_BACKLOG_HOLD_MS (MAX_LEFT_BACKLOG_HOLD_MS once the leave is known) from the first sweep that held it, so a
    // stream that keeps arriving late cannot hold the call back forever. Kept in memory: a restarted daemon gives a tab
    // replaying its buffer a fresh window.
    const quiet = this.o.backlogQuietMs ?? BACKLOG_QUIET_MS;
    const backlog = now - (state.lastBacklog ?? 0) < quiet || now - (state.lastDeepBacklog ?? 0) < DEEP_BACKLOG_FACTOR * quiet;
    if (backlog) {
      const since = this.heldSince.get(page) ?? now;
      this.heldSince.set(page, since);
      const cap = typeof state.endedT === "number" ? MAX_LEFT_BACKLOG_HOLD_MS : MAX_BACKLOG_HOLD_MS;
      if (now - since < cap) return false;
      this.o.log(`${page} still receives late audio after ${Math.round(cap / 60_000)} min of waiting for it: finishing it now`);
    }
    this.heldSince.delete(page);
    return true;
  }

  async drain(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      while (this.queue.length > 0) {
        // Finishing writes transcripts and the STT cache: with the disk full it waits (the disk state is logged).
        if (this.o.disk.critical()) break;
        this.current = this.queue.shift()!;
        await this.finish(this.current);
      }
    } finally {
      this.current = null;
      this.busy = false;
    }
  }

  async finish(page: string): Promise<void> {
    const dir = join(this.o.callsDir, page);
    const started = Date.now();
    // Read for every call, so a key or name set while the service runs is used for the next call.
    const { apiKey, selfName, language, stt } = this.o.config();
    if (apiKey === null) {
      // Not the call's fault: it waits, untouched, until a key is configured (the next sweep picks it up).
      if (!this.keyWarned) this.o.log("no speech-to-text key: calls wait until one is configured");
      this.keyWarned = true;
      return;
    }
    this.keyWarned = false;
    // What this attempt runs with: a refusal is about this key, which may no longer be the configured one when it comes.
    const key = sttFingerprint(stt ?? DEFAULT_STT, apiKey);
    const previous = readJson<Attempts>(join(dir, "attempts.json"));
    const attempt = (previous?.n ?? 0) + 1;
    const counted = countedAttempts(previous) + 1; // this one included; refusals do not count
    const numbers = readJson<{ part?: number; meetingPart?: number }>(join(dir, "part.json"));
    const part = numbers?.part ?? 1;
    // The part's number within its meeting, for its title: another meeting joined in the same tab starts again at 1.
    const meetingPart = typeof numbers?.meetingPart === "number" && numbers.meetingPart !== part ? numbers.meetingPart : undefined;
    this.o.log(`finishing ${page} (part ${part}, attempt ${attempt}${counted !== attempt ? `, ${counted} counted` : ""})`);
    // A next part an attempt cut short left (the service stopped between building it and recording the part before):
    // this attempt builds its own if the call still goes on, and a part recorded with one would take it up at the next
    // start (ingest.ts recover()) although this attempt found no next part.
    const stale = join(dir, NEXT_PART_DIR);
    if (existsSync(stale) || existsSync(join(dir, OWN_PART_DIR))) {
      this.o.ingest.discardNext({ dir: stale });
      this.o.log(`dropped the next part of ${page} an attempt cut short left (${NEXT_PART_DIR})`);
    }
    const endedBefore = this.o.ingest.activity.get(page)?.endedAt ?? null;
    let prepared: PreparedPart | null = null;
    try {
      const result = await this.o.run(dir, {
        apiKey, selfName, language, part, ...(meetingPart === undefined ? {} : { meetingPart }), allowGaps: counted > RETRY_DELAYS_MS.length, ...(stt === undefined ? {} : { stt }),
      });
      // A call closed for silence can still be going on, and one closed by Leave can have come back while the pipeline
      // ran (Rejoin in the same tab, a resume) and been closed again, which moves endedAt: voice or captions it did not
      // read are finished again with the rest. After a Leave that still stands, later voice becomes the next part
      // instead, but voice recorded before the leave that the tab delivered only now (its buffer, replayed after an
      // outage) is this part's own audio, which it would otherwise never transcribe: that is finished again too. So is
      // whatever is said from where the call goes on as the next part (another meeting joined in the same tab speaking
      // while this one is finished, the meeting after a night asleep): that part is built from the directory as it is
      // after this run, and only this part's own audio and words are finished again.
      const after = this.o.ingest.activity.get(page);
      const endedAfter = after?.endedAt ?? null;
      const back = endedBefore === null || endedAfter !== endedBefore;
      const before = result.next?.from ?? Infinity;
      const heard = !back ? null : voicedSince(dir, started, before) ? "voice" : captionsSince(dir, started, before) ? "captions" : null;
      if (heard !== null) {
        this.o.log(`${heard} arrived while finishing ${page}; it will be finished again with that included`);
        return;
      }
      // Received after the run started: a batch stored in that very millisecond was there before the pipeline read.
      if (endedAfter !== null && typeof after?.endedT === "number" && voicedSince(dir, started + 1, Math.min(after.endedT, before))) {
        this.o.log(`voice from before the leave of ${page} arrived while finishing it (the tab's backlog); it will be finished again with that included`);
        return;
      }
      const events = readLines<StoredEvent>(join(dir, "events.jsonl"));
      // A join to another meeting that arrived while the pipeline ran is not in the events it read: finished again,
      // the call ends there and that meeting becomes a part of its own, rather than left in this part's events.
      const change = meetingChange(events);
      if (change !== null && (change.received ?? 0) >= started && result.next?.from !== change.t) {
        this.o.log(`another meeting was joined in the same tab while ${page} was finished; it will be finished again, that meeting a part of its own`);
        return;
      }
      // A language chosen while the pipeline ran (on Meet's "you left" screen, say) is not in the events it read: the
      // call is finished again in it rather than published in the other one. A part the call goes on after reads only
      // its own events, as the pipeline did (a Rejoin states the language again, for the next part).
      const wanted = latestCallLanguage(partEvents(events, result.next)) ?? language;
      if (typeof result.debug.language === "string" && result.debug.language !== wanted) {
        this.o.log(`the language of ${page} changed to ${wanted} while it was finished; it will be finished again in it`);
        return;
      }
      // The call goes on past this part (after a night asleep it resumed, or past the longest part, or another meeting
      // was joined in the same tab): the rest becomes the next part, built before this one is recorded so that a failure
      // leaves the call as it was, to be tried again.
      if (result.next != null && result.status !== "not_joined") {
        prepared = this.o.ingest.prepareNext(page, result.next, { part, status: result.status, ...(meetingPart === undefined ? {} : { meetingPart }) });
      }
      this.record(page, dir, part, result, started, prepared);
      this.held.delete(page);
    } catch (error) {
      if (prepared !== null) this.o.ingest.discardNext(prepared);
      this.failed(page, dir, previous, error, key);
    }
  }

  private record(page: string, dir: string, part: number, result: PipelineResult, started: number, prepared: PreparedPart | null = null): void {
    writeJsonAtomic(join(dir, "debug.json"), result.debug, true);
    // A rename that arrived while the pipeline ran is not in the events it read (one made in the next part is its own).
    const renamed = latestCallTitle(partEvents(readLines<StoredEvent>(join(dir, "events.jsonl")), result.next));
    if (result.transcript !== null && renamed !== null) result.transcript.title = renamed;
    if (result.transcript !== null) writeTranscript(dir, result.transcript);
    // The store's outbox ingests only directories that ask for it with a db.json: this code's calls, never a legacy one
    // (src/store/outbox.ts). One that is already there (a call finished again by hand) keeps its database id.
    if (result.status === "published" && !existsSync(join(dir, "db.json"))) writeJsonAtomic(join(dir, "db.json"), { pending: true });
    // callStartMs dates the recording for retention (retention.ts); done.json's mtime moves with every repair.
    // `published` once named the copy left in meet-assistant's inbox directory; that copy is gone, and the field stays
    // (always null) so every done.json keeps one shape. Older call directories may still carry a path there.
    const callStartMs = finite(result.debug.callStartMs);
    const done = { status: result.status, part, turns: result.transcript?.turns.length ?? 0, sttGaps: result.sttGaps, published: null, ms: Date.now() - started };
    writeJsonAtomic(join(dir, "done.json"), callStartMs === null ? done : { ...done, callStartMs });
    // The call goes on as the next part, which takes the page's directory now, before anything can reach it: this part
    // is kept as `<page>~n` (ingest.ts continueWith), where its audio is pruned and compressed. Nothing below throws.
    const at = prepared === null ? dir : this.o.ingest.continueWith(prepared);
    // A page that never joined a call holds only the lobby preview of the user's microphone: nothing to keep. Unless it
    // may have been a call after all (voice for more than a few seconds, or captions: Meet shows them only in a call),
    // whose join was missed (a Meet change) while its remote audio failed too: that audio stays, and the lobby cleanup
    // (retention.ts collectLobbies) looks at the directory again after a day.
    if (result.status === "not_joined" && !this.keepsAudio(page, at)) {
      const maybe = lobbyMayBeCall(at);
      if (maybe === null) deleteAudio(at, "never joined a call", this.o.log);
      else this.o.log(`kept the audio of ${page}: no join was seen, but it may have been a call (${maybe})`);
    }
    if (result.status === "published" && !this.keepsAudio(page, at)) this.prune(page, at, result.usedStreams, started, prepared?.next.from, result.noAudio === true);
    // What is kept is compressed after the pruning (the compressor itself leaves keep-audio calls alone). The call is
    // finished whatever happens there: nothing may reach finish()'s catch, which would count a failed attempt.
    try {
      if (result.status === "published" || result.status === "empty") this.o.compress?.(at);
    } catch (error) {
      this.o.log(`could not queue ${page} for compression: ${String(error)}`);
    }
    this.o.log(`finished ${page}: ${result.status}, ${result.transcript?.turns.length ?? 0} turns in ${Date.now() - started} ms`);
    if (result.status === "published" || result.status === "empty") {
      try { this.o.onFinished?.(at); }
      catch (error) { this.o.log(`after publishing ${page}: ${String(error)}`); }
    }
    try {
      this.o.onRecorded?.(page, at, result.status);
    } catch (error) {
      this.o.log(`after finishing ${page}: ${String(error)}`);
    }
  }

  // The user's `keep-audio` file keeps every byte of a call, here as in retention.
  private keepsAudio(page: string, dir: string): boolean {
    if (!existsSync(join(dir, "keep-audio"))) return false;
    this.o.log(`kept all audio of ${page}: keep-audio`);
    return true;
  }

  // Once done.json exists, ingest ignores this directory's silence and moves new voice to the next part: nothing can
  // be appending to the files deleted here. What was appended while the pipeline ran is judged by pruneUnused, up to
  // where the next part starts when the call went on as one (`before`). A call with no audio (its transcript is Meet's
  // captions) read no stream but the user's shared audio, if any, and says so: what else its directory holds (a lobby's
  // preview, exact silence) is unused like any other stream's audio, and one without any has nothing to prune.
  private prune(page: string, dir: string, used: unknown, started: number, before?: number, noAudio = false): void {
    if (!Array.isArray(used) || (used.length === 0 && !noAudio) || !used.every((key) => typeof key === "string")) {
      this.o.log(`kept all audio of ${page}: the pipeline did not say which streams it read`);
      return;
    }
    try {
      if (used.length === 0 && !readdirSync(dir).some((file) => STREAM_AUDIO.test(file))) return;
      const { streams, bytes, kept } = pruneUnused(dir, used, started, before);
      if (kept.length > 0) this.o.log(`kept the audio of ${kept.length} unused stream(s) of ${page}, voice arrived while finishing: ${kept.join(", ")}`);
      if (streams.length > 0) this.o.log(`deleted the audio of ${streams.length} unused stream(s) of ${page} (${Math.round(bytes / 1e6)} MB): ${streams.join(", ")}`);
    } catch (error) {
      this.o.log(`could not delete unused audio of ${page}: ${String(error)}`); // retention takes it later
    }
  }

  private failed(page: string, dir: string, previous: Attempts | null, error: unknown, key: string): void {
    const attempt = (previous?.n ?? 0) + 1;
    const refused = error instanceof SttIncomplete && error.reason !== null;
    const unreachable = error instanceof SttIncomplete && error.unreachable && !refused;
    if (refused && this.keyChangedSince(key)) {
      // The attempt ran with the old key (or provider): the refusal is about that one. Neither the key is marked
      // rejected nor the call held back; it runs again with the new key at the next sweep, the attempt not counted.
      this.o.log(`the STT key or provider changed while ${page} was finished: its refusal (${(error as SttIncomplete).reason}) was for the old one; it is tried again with the new one`);
      this.forgetWait(page, dir);
      return;
    }
    // The provider refused the key or the balance: the call waits for the key right away (never the whole call uploaded
    // again on the retry schedule with the same key), is never failed for good, and finishes by itself once the
    // account works again (the monitor's probe, a new key, `meet-assistant retry`, at the latest after the wait).
    if (refused) {
      try {
        this.o.onAccountError?.((error as SttIncomplete).reason!);
      } catch {
        // the monitor's problem, never the call's
      }
    }
    // A refused attempt is not counted: the budget is for failures of the service, not of the account.
    const refusedSoFar = (previous?.refused ?? 0) + (refused ? 1 : 0);
    const counted = attempt - refusedSoFar;
    // An unreachable service on the last attempts waits at the last delay, like a refused account, never failed.
    const delay = refused || unreachable ? ACCOUNT_WAIT_MS : RETRY_DELAYS_MS[counted - 1];
    const text = unreachable ? `transcription service unreachable (${(error as SttIncomplete).failed} STT request(s) failed)` : String(error);
    try {
      if (delay === undefined) {
        writeJsonAtomic(join(dir, "done.json"), { status: "failed", error: String(error), attempts: attempt });
        this.o.log(`finish failed for ${page} for good after ${attempt} attempts: ${String(error)}`);
        return;
      }
      // Audio stays on disk; the call is picked up again after the delay, and the last attempts publish with holes
      // where STT failed rather than never (unless the provider refused the account, or heard almost nothing, see
      // above). `account` marks the calls a working key again (a probe, a new key, `stt retry`) should run at once
      // instead of after the delay.
      const attempts: Attempts = {
        n: attempt, nextAt: Date.now() + delay, error: text, stt: error instanceof SttIncomplete,
        ...(refusedSoFar > 0 ? { refused: refusedSoFar } : {}), ...(refused ? { account: true } : {}), ...(unreachable ? { unreachable: true } : {}),
      };
      writeJsonAtomic(join(dir, "attempts.json"), attempts);
      this.o.log(refused
        ? `finish of ${page} failed (attempt ${attempt}, not counted): the provider refused the key or the balance; it waits for the key (tried again once it works, at the latest in ${Math.round(delay / 3_600_000)} h): ${String(error)}`
        : unreachable
          ? `finish of ${page} failed (attempt ${attempt}): the transcription service was unreachable for most of the call; retrying in ${Math.round(delay / 3_600_000)} h, never published with holes that large: ${String(error)}`
          : `finish of ${page} failed (attempt ${attempt}), retrying in ${Math.round(delay / 60_000)} min: ${String(error)}`);
    } catch (writeError) {
      // Not even the failure could be recorded (a full disk): the call stays unfinished and is tried again later.
      if (isDiskFull(writeError)) this.o.disk.markFull();
      this.held.set(page, Date.now() + (delay ?? RETRY_DELAYS_MS.at(-1)!));
      this.o.log(`finish of ${page} failed (attempt ${attempt}: ${String(error)}) and could not be recorded: ${String(writeError)}`);
    }
  }

  // Whether the configured STT settings or key differ from `key` (what an attempt ran with).
  private keyChangedSince(key: string): boolean {
    try {
      const { apiKey, stt } = this.o.config();
      return sttFingerprint(stt ?? DEFAULT_STT, apiKey) !== key;
    } catch {
      return false;
    }
  }

  // The call runs again at the next sweep: attempts.json keeps its count, without a time to wait for.
  private forgetWait(page: string, dir: string): void {
    this.held.delete(page);
    const path = join(dir, "attempts.json");
    const previous = readJson<Attempts>(path);
    if (previous === null || previous.nextAt === undefined) return;
    try {
      const { nextAt: _nextAt, ...rest } = previous;
      writeJsonAtomic(path, rest);
    } catch (error) {
      this.o.log(`could not release ${page} for another try: ${String(error)}`);
    }
  }

  status(): { current: string | null; queued: number } {
    return { current: this.current, queued: this.queue.length };
  }
}
