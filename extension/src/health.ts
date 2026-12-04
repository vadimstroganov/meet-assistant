// Whether the call in a tab is really being captured, judged by the relay from what passes through it: the audio
// batches and their loudness, Meet's captions, and what the worker answered for each delivery. Pure: no chrome.*,
// and the clock is injectable so the tests can walk through time.
//
// Thresholds come from the 7-person reference call muf8t6af-o7re18: batches arrive every 2 s per stream (the largest
// gap between arrivals was 2.0 s), and a remote caption never came more than 4.7 s after the last voiced remote audio.
//
// People in the room with the user come from mul4zfg1-oloyr0, where Meet's adaptive audio joined two laptops in one
// room. Meet sends the user none of the audio of a device in the same room: its person is heard only in the user's own
// microphone, and not at all while Meet sends exact silence from the user's device (as it did there while the other
// device spoke), yet that device captions them. Taken for a remote participant whose audio is lost, they raised
// remote_silent for 397 s of that 30-minute call; found to be in the room, for 7 s of it (until remote audio after its
// first words showed the remote capture working around them).

import type { CaptureHealth, CaptureProblem, StreamKind } from "./shared";

export const VOICE_RMS = 0.003; // a voiced 100 ms window, the service's threshold too
const WINDOW_MS = 100;
const FRESH_MS = 30_000; // a batch that ended longer ago is a replay (extension update, outage), not live audio
const SELF_LIVE_MS = 15_000; // a live self track means a call even if the Leave control was not recognised
const NO_PAGE_MS = 10_000; // the page realm connects within about 1 s, or 3 s when it adopts a relay after an update
const NO_AUDIO_MS = 15_000;
const FAILING_MS = 10_000;
const REMOTE_SILENT_MS = 30_000; // 6x the longest measured wait between remote voice and its caption
const CAPTION_SETTLE_MS = 3_000; // the self batch covering a caption's moment can arrive 2 s after it
const CAPTION_WINDOW_MS = 20_000;
const CAPTIONS_NEEDED = 3;
const SELF_VOICED_BEFORE_MS = 3_000;
const CARRIED_BEFORE_MS = 5_000; // remote audio voiced up to 4.7 s before a caption carried it (reference call)
const CARRIED_AFTER_MS = 500;
const ROOM_PROOF_MS = 60_000; // remote audio voiced this close before and after a caption: the remote capture works
const ROOM_REVISIONS = 20;
const ROOM_UTTERANCES = 3;
const KEEP_MS = 60_000;
// The relay's safety net for captions that stopped for a reason not known yet (see captionsStalled). Mutable so tests
// can shorten it; the window must stay within KEEP_MS.
export const STALL = { windowMs: 45_000, voicedMs: 15_000, repeatMs: 5 * 60_000, max: 3 };
const PENDING_LIMIT = 2000;

export const SEVERITY: readonly CaptureProblem[] = ["no_page", "no_audio", "disk_full", "service_down", "remote_silent"];

// Who a caption device is: the user, someone else, or not known by name (then the user's own voice decides).
export type Speaker = "self" | "remote" | "unknown";

export interface HealthContext {
  helloGaveUp: boolean; // the relay stopped offering the page realm a channel
  inCall: boolean;
  joinedAt: number; // wall ms of the join, 0 when not in a call
  recording: boolean;
  recordingFrom: number; // wall ms recording was last switched on
  speaker: (device: string) => Speaker;
}

// What the audio held around a named device's captions, counted in revisions (see settleCaptions).
interface Evidence {
  micOnly: number;
  carried: number;
  quiet: number;
  utterances: Set<number>;
  unconfirmed: { t: number; u: number | null }[]; // heard only in the mic, waiting for someone else's audio after them
}

export class HealthTracker {
  private readonly startedAt: number;
  private connectedAt: number | null = null;
  private lastFreshAt = 0; // arrival of the last live batch, any stream
  private lastSelfAt = 0; // arrival of the last live self batch
  private remoteVoicedAt = 0; // end of the last voiced window of someone else (source or mix)
  private remoteVoiced: number[] = []; // ends of the voiced windows of someone else
  private selfVoiced: number[] = []; // starts of the user's own voiced windows
  private shareVoiced: number[] = []; // starts of the voiced windows of the user's shared tab or screen audio
  private selfLive: { from: number; to: number }[] = []; // the user's own batches that were not exact silence
  private pending: { d: string; t: number; u: number | null }[] = []; // captions (t: arrival) waiting for their audio
  private remoteCaptions: { d: string; t: number }[] = [];
  private readonly evidence = new Map<string, Evidence>(); // per device: a companion (a presentation) is remote audio
  private readonly room = new Set<string>(); // devices in the room with the user, for the rest of the page
  private failingSince: number | null = null;
  private lastError: string | undefined;
  private lastCaptionAt = 0; // arrival of the last caption revision, any device
  private lost = 0; // batches the page realm evicted, over the page's life
  private lostBefore = 0; // of those, before the call on screen started

  constructor(private readonly now: () => number = Date.now) {
    this.startedAt = now();
  }

  pageConnected(): void {
    this.connectedAt ??= this.now();
  }

  // `share`: the user's own shared tab or screen audio (PcmBatch.share). It is live audio, but neither the user's voice
  // nor anyone else's: a shared video that talks must not stand for a working remote capture, or for captions that
  // should have come. Its voice counts only for a caption device nobody named, which may be that presentation's own
  // (see settleCaptions).
  batch(kind: StreamKind, t0: number, samples: number, sampleRate: number, rms: readonly number[], share = false): void {
    const now = this.now();
    const end = t0 + (samples / sampleRate) * 1000;
    if (now - end < FRESH_MS) {
      this.lastFreshAt = now;
      if (kind === "self") this.lastSelfAt = now;
    }
    if (share) {
      rms.forEach((r, i) => { if (r > VOICE_RMS) this.shareVoiced.push(t0 + i * WINDOW_MS); });
      this.shareVoiced = this.shareVoiced.filter((start) => start >= now - KEEP_MS);
      return;
    }
    for (let i = 0; i < rms.length; i++) {
      if (!(rms[i]! > VOICE_RMS)) continue;
      const start = t0 + i * WINDOW_MS;
      if (kind === "self") this.selfVoiced.push(start);
      else {
        this.remoteVoicedAt = Math.max(this.remoteVoicedAt, start + WINDOW_MS);
        this.remoteVoiced.push(start + WINDOW_MS);
      }
    }
    if (kind === "self") {
      if (rms.some((x) => x !== 0)) this.selfLive.push({ from: t0, to: end });
      this.selfLive = this.selfLive.filter((s) => s.to >= now - KEEP_MS);
      this.selfVoiced = this.selfVoiced.filter((start) => start >= now - KEEP_MS);
    } else this.remoteVoiced = this.remoteVoiced.filter((voicedEnd) => voicedEnd >= now - KEEP_MS);
  }

  // meet.captions items, one per caption revision: {d: device, u: utterance, t: Meet's time for it}, and when the page
  // realm sent them (Date.now() there, the same clock as here and as the batches). A revision is judged by when it
  // reached the relay, never by Meet's time: that is Meet's server clock, which the page realm accepts within 120 s of
  // the local one, and a local clock a few seconds off would set every caption against the audio of another moment
  // and could take a remote participant for the room. The page realm flushes captions every second; on the five
  // recorded calls a revision arrived 0.2-0.35 s after Meet's time at the least and about 1 s at the median, and one
  // in seven more than 3 s after it (Meet rewrites earlier lines for up to a minute). The windows need no change for
  // that: every revision of a remote participant still fell in the carried window, and the rule for unnamed devices
  // counted 1 of the user's own 6,508 revisions (0 on Meet's time). A message the page realm offers again (left
  // unacknowledged for a minute, or handed to the relay that replaced an updated one) keeps the time it was sent.
  captions(items: unknown, sentAt?: number): void {
    if (!Array.isArray(items)) return;
    const now = this.now();
    const t = typeof sentAt === "number" && Number.isFinite(sentAt) ? Math.min(now, sentAt) : now;
    for (const item of items as { d?: unknown; u?: unknown }[]) {
      if (typeof item?.d !== "string") continue;
      this.pending.push({ d: item.d, t, u: typeof item.u === "number" ? item.u : null });
      this.lastCaptionAt = Math.max(this.lastCaptionAt, t);
    }
    this.pending = this.pending.filter((c) => c.t >= now - KEEP_MS).slice(-PENDING_LIMIT);
  }

  /**
   * Someone else talked for `voicedMs` or more since `since` (up to a few seconds ago: a caption may still be on its way)
   * and not one caption came meanwhile, the window being at least `windowMs` long: Meet's captions are not flowing.
   */
  captionsStalled(since: number, windowMs: number, voicedMs: number): boolean {
    const now = this.now();
    const from = Math.max(since, this.lastCaptionAt);
    if (now - from < windowMs) return false;
    const to = now - CAPTION_SETTLE_MS;
    return this.remoteVoiced.filter((end) => end > from && end <= to).length * WINDOW_MS >= voicedMs;
  }

  // A new call in the tab: what an earlier one lost is not this one's.
  newCall(): void {
    this.lostBefore = this.lost;
  }

  evicted(batches: unknown): void {
    if (typeof batches === "number" && Number.isFinite(batches)) this.lost = Math.max(this.lost, batches);
  }

  delivery(ok: boolean, error?: string): void {
    if (ok) {
      this.failingSince = null;
      this.lastError = undefined;
    } else {
      this.failingSince ??= this.now();
      this.lastError = error;
    }
  }

  /** In a call as far as the audio can tell: the watcher saw the join, or the user's own track is live. */
  callActive(inCall: boolean): boolean {
    return inCall || this.now() - this.lastSelfAt < SELF_LIVE_MS;
  }

  state(ctx: HealthContext): CaptureHealth {
    const now = this.now();
    this.settleCaptions(ctx.speaker, now);
    const active = this.callActive(ctx.inCall);
    const live = active && ctx.recording;
    const found = new Map<CaptureProblem, number>();

    // Without the page realm nothing is captured, whether or not this tab records (the popup offers a reload).
    if (this.connectedAt === null) {
      const since = active ? Math.max(ctx.joinedAt, this.startedAt) : this.startedAt;
      if (ctx.helloGaveUp || (active && now - since > NO_PAGE_MS)) found.set("no_page", since);
    } else if (live) {
      const since = Math.max(this.lastFreshAt, ctx.joinedAt, ctx.recordingFrom, this.connectedAt);
      if (now - since > NO_AUDIO_MS) found.set("no_audio", since);
    }
    if (ctx.recording && this.failingSince !== null && now - this.failingSince > FAILING_MS) {
      found.set(this.lastError === "disk_full" ? "disk_full" : "service_down", this.failingSince);
    }
    if (live) {
      // Judged when read: a device found to be in the room stops counting at once, its earlier captions too.
      const heard = this.remoteCaptions.filter((c) => c.t >= now - CAPTION_SETTLE_MS - CAPTION_WINDOW_MS && c.t <= now - CAPTION_SETTLE_MS && !this.inRoom(c.d, now));
      const since = Math.max(this.remoteVoicedAt, ctx.joinedAt, ctx.recordingFrom);
      if (heard.length >= CAPTIONS_NEEDED && now - since > REMOTE_SILENT_MS) found.set("remote_silent", since);
    }

    const problem = SEVERITY.find((p) => found.has(p)) ?? null;
    return { problem, since: problem === null ? null : found.get(problem)!, lost: this.lost - this.lostBefore };
  }

  // In the room with the user, or heard so far only in the user's mic (too little to tell, and nothing against it).
  // The latter holds only while the remote capture was heard within the last minute: a capture that breaks must not
  // stay hidden behind a device that was never found to be in the room.
  private inRoom(device: string, now: number): boolean {
    if (this.room.has(device)) return true;
    const e = this.evidence.get(device);
    return e !== undefined && e.micOnly > 0 && e.carried === 0 && e.quiet === 0 && now - this.remoteVoicedAt <= ROOM_PROOF_MS;
  }

  // A caption counts as someone else's when its device is named and is not the user; an unnamed device counts when
  // the user was not speaking in the 3 s before it (on the reference call that counts 12,437 of the 12,509 remote
  // captions and none of the user's own 55), nor was the user's shared audio playing: the user's own presentation is
  // such a device (Meet names it only through its parent, and its tile reads "Your presentation"), and a video it
  // plays may be captioned.
  //
  // A named device's caption also tells where its person is:
  //   carried  someone else's audio voiced from 5 s before it to 0.5 s after: they are heard remotely;
  //   micOnly  no such audio, the user's mic voiced in the 3 s before it, and someone else's audio voiced within 60 s
  //            before it and again within 60 s after it: the remote capture worked on both sides, so the mic is not
  //            standing in for a remote voice it lost. A capture that breaks is not heard again and confirms
  //            nothing: until the audio after it comes, a revision counts for nothing, and a minute later it is
  //            dropped;
  //   quiet    no such audio, the user's mic live but not voiced: a person in the room would have been in it.
  // Exact silence from the user's device tells nothing, nor does a voiced mic while the remote capture is unproven.
  // A device is in the room, for the rest of the page, from its 20th micOnly revision over at least 3 utterances
  // while those outweigh its carried and quiet ones. On mul4zfg1-oloyr0 that took its first three utterances. No
  // remote participant ever got there, on it or on four control calls: with the remote capture working, broken at the
  // join or at any minute of the call (the user's mic as recorded, with their voices leaking into it, or with a steady
  // noise floor), with one remote speaker left, or with Meet's clock 10 s off the local one.
  private settleCaptions(speaker: (device: string) => Speaker, now: number): void {
    const ready = this.pending.filter((c) => c.t <= now - CAPTION_SETTLE_MS);
    if (ready.length > 0) {
      this.pending = this.pending.filter((c) => c.t > now - CAPTION_SETTLE_MS);
      for (const c of ready) {
        const who = speaker(c.d);
        if (who === "self") continue;
        const before = (voiced: number[]) => voiced.some((start) => start + WINDOW_MS >= c.t - SELF_VOICED_BEFORE_MS && start <= c.t);
        const mic = before(this.selfVoiced);
        if (who === "unknown") {
          if (!mic && !before(this.shareVoiced)) this.remoteCaptions.push({ d: c.d, t: c.t });
          continue;
        }
        const e = this.evidence.get(c.d) ?? { micOnly: 0, carried: 0, quiet: 0, utterances: new Set<number>(), unconfirmed: [] };
        this.evidence.set(c.d, e);
        if (this.remoteVoiced.some((end) => end >= c.t - CARRIED_BEFORE_MS && end - WINDOW_MS <= c.t + CARRIED_AFTER_MS)) e.carried++;
        else if (mic && this.remoteVoicedAt >= c.t - ROOM_PROOF_MS) e.unconfirmed.push({ t: c.t, u: c.u });
        else if (!mic && this.selfLive.some((s) => s.from <= c.t && c.t < s.to)) e.quiet++;
        this.remoteCaptions.push({ d: c.d, t: c.t });
      }
    }
    for (const [device, e] of this.evidence) {
      e.unconfirmed = e.unconfirmed.filter((r) => {
        if (r.t < now - ROOM_PROOF_MS - CAPTION_SETTLE_MS) return false; // nobody's audio followed it within a minute
        if (this.remoteVoicedAt - WINDOW_MS <= r.t + CARRIED_AFTER_MS) return true; // not yet, or its batch is coming
        e.micOnly++;
        if (r.u !== null) e.utterances.add(r.u);
        return false;
      });
      if (e.micOnly >= ROOM_REVISIONS && e.utterances.size >= ROOM_UTTERANCES && e.micOnly >= e.carried + e.quiet) this.room.add(device);
    }
    this.remoteCaptions = this.remoteCaptions.filter((c) => c.t >= now - KEEP_MS);
  }
}
