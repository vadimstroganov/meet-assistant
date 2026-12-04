// What the page realm offers the relay again (main.ts). Every message stays in the page realm's buffer until the relay
// acknowledges it (the worker delivered it); the relay keeps only a bounded retry list of its own, so whatever it had to
// let go through a long outage (a stopped service, a full disk) exists only here and is offered again from here, oldest
// first. A few at a time: the ack of one offers the next, so once the service takes messages again the whole buffer
// follows at the pace the service acknowledges it, with no timer in between (a hidden tab's timers may fire once a
// minute, and after a few minutes of outage a group call's tab holds thousands of messages). While nothing is
// acknowledged, each timer tick offers a few more, the next ones each time, never the whole buffer at once.
//
// Each re-offer costs Meet's own thread a copy to the relay and the relay's encoding of it, and a loopback ack comes back
// in a few milliseconds: unbounded, the chain would run at hundreds a second and make a call still going on stutter. So
// no more than REOFFER_RATE go out in any REOFFER_RATE_MS; when that stops the chain, main.ts comes back once the
// budget is free again (a single timeout, set from an ack, never from its own callback, which a hidden tab would throttle).

/** A message sent this long ago and still not acknowledged may have been let go by the relay: it is offered again. */
export const REOFFER_AFTER_MS = 60_000;
/** Re-offered messages waiting for their ack at a time. */
export const REOFFER_WINDOW = 8;
/** A re-offer not acknowledged in this long (its delivery failed; the relay retries it on its own) frees its place. */
export const REOFFER_SLOT_MS = 15_000;
/** Entries looked at in one pass, the recently offered ones included. */
export const REOFFER_SCAN = 5_000;
/** Re-offers in any REOFFER_RATE_MS at most: an 8-minute outage of a group call (about 3,000 messages) takes 30 s. */
export const REOFFER_RATE = 100;
export const REOFFER_RATE_MS = 1_000;

export class Reoffers {
  private readonly waiting = new Map<number, number>(); // re-offered id -> when, until acknowledged or its place is freed
  private readonly recent: number[] = []; // when each re-offer of the last REOFFER_RATE_MS went out, oldest first

  /**
   * Offers the oldest entries not offered in the last REOFFER_AFTER_MS while fewer than REOFFER_WINDOW re-offers wait
   * for their ack. An entry offered more recently (in flight, or re-offered in an earlier pass) is passed over, never a
   * reason to stop: behind it may be everything the relay let go. Called on every ack and on a timer. Returns in how
   * many ms the whole budget is free again when the budget stopped it with entries still to offer, else null.
   */
  fill<T extends { sentAt: number }>(unacked: ReadonlyMap<number, T>, now: number, offer: (id: number, entry: T) => void): number | null {
    for (const [id, at] of this.waiting) if (!unacked.has(id) || now - at >= REOFFER_SLOT_MS) this.waiting.delete(id);
    while (this.recent.length > 0 && now - this.recent[0]! >= REOFFER_RATE_MS) this.recent.shift();
    let scanned = 0;
    for (const [id, entry] of unacked) {
      if (this.waiting.size >= REOFFER_WINDOW || ++scanned > REOFFER_SCAN) break;
      if (now - entry.sentAt < REOFFER_AFTER_MS) continue;
      if (this.recent.length >= REOFFER_RATE) return this.recent.at(-1)! + REOFFER_RATE_MS - now;
      entry.sentAt = now;
      this.waiting.set(id, now);
      this.recent.push(now);
      offer(id, entry);
    }
    return null;
  }
}
