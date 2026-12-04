// The page realm's re-offers (extension/src/reoffer.ts): what the relay let go through an outage comes back at the pace
// the service acknowledges it, within a budget that leaves Meet's thread alone, and never all at once while nothing is
// acknowledged.
import { expect, test } from "bun:test";
import { REOFFER_AFTER_MS, REOFFER_RATE, REOFFER_RATE_MS, REOFFER_SCAN, REOFFER_SLOT_MS, REOFFER_WINDOW, Reoffers } from "../../extension/src/reoffer";

// The page realm's buffer: `n` messages, ids from 1, all sent at `sentAt` and none acknowledged.
function buffer(n: number, sentAt = 0): Map<number, { sentAt: number }> {
  return new Map(Array.from({ length: n }, (_, i) => [i + 1, { sentAt }] as const));
}
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

test("once the service acknowledges again, each ack lets the next go: the whole buffer follows, oldest first, within the budget", () => {
  // An 8-minute outage of a group call: about 3,000 messages only the page realm still has.
  const unacked = buffer(3_000);
  const reoffers = new Reoffers();
  const start = REOFFER_AFTER_MS + 1;
  let now = start;
  const inFlight: number[] = [];
  const delivered: number[] = [];
  const offeredAt: number[] = [];
  let most = 0;
  let later: number | null = null; // main.ts's timeout, set by an ack that found the budget spent
  const offer = (id: number) => {
    inFlight.push(id);
    offeredAt.push(now);
    most = Math.max(most, inFlight.length);
  };
  reoffers.fill(unacked, now, offer); // one timer tick
  while (inFlight.length > 0 || later !== null) {
    if (inFlight.length === 0) {
      now = later!; // the timeout finds the whole budget free: it offers, and sets no next one
      later = null;
      expect(reoffers.fill(unacked, now, offer)).toBeNull();
      continue;
    }
    const id = inFlight.shift()!;
    now += 1; // a loopback ack comes back in about a millisecond
    delivered.push(id);
    unacked.delete(id); // the ack (main.ts onRelay), which offers the next
    const wait = reoffers.fill(unacked, now, offer);
    if (wait !== null && later === null) later = now + wait;
  }
  expect(delivered).toEqual(ids(1, 3_000));
  expect(most).toBe(REOFFER_WINDOW); // a few at a time, never a burst
  // Never more than the budget in any rolling second (before, the acks alone set the pace: hundreds a second on Meet's
  // thread), and so about half a minute for the whole buffer.
  for (let i = REOFFER_RATE; i < offeredAt.length; i++) expect(offeredAt[i]! - offeredAt[i - REOFFER_RATE]!).toBeGreaterThanOrEqual(REOFFER_RATE_MS);
  expect(now - start).toBeLessThan(1.1 * (3_000 / REOFFER_RATE) * REOFFER_RATE_MS);
});

test("a spent budget stops the re-offers until a second after the first of them, and fill says when it is free again", () => {
  const unacked = buffer(3 * REOFFER_RATE);
  const reoffers = new Reoffers();
  const t0 = REOFFER_AFTER_MS;
  let at = t0;
  const offered: number[] = [];
  let lastAt = 0;
  const offer = (id: number) => {
    offered.push(id);
    lastAt = at;
    unacked.delete(id); // acknowledged at once
  };
  let wait: number | null = null;
  for (; wait === null && at < t0 + REOFFER_RATE; at++) wait = reoffers.fill(unacked, at, offer);
  expect(offered).toEqual(ids(1, REOFFER_RATE));
  expect(wait).toBe(lastAt + REOFFER_RATE_MS - (at - 1)); // once the last of them is a second old
  // Still spent a moment before the first of them is a second old; from then on they go again.
  expect(reoffers.fill(unacked, t0 + REOFFER_RATE_MS - 1, offer)).not.toBeNull();
  expect(offered.length).toBe(REOFFER_RATE);
  expect(reoffers.fill(unacked, t0 + REOFFER_RATE_MS, offer)).toBeNull();
  expect(offered).toEqual(ids(1, REOFFER_RATE + REOFFER_WINDOW));
});

test("a message offered recently (still in flight) is passed over, not the end of the pass", () => {
  const unacked = buffer(20);
  const now = REOFFER_AFTER_MS + 10_000;
  for (const id of [1, 2, 3]) unacked.get(id)!.sentAt = now - 1_000; // the relay is delivering these right now
  const offered: number[] = [];
  new Reoffers().fill(unacked, now, (id) => offered.push(id));
  expect(offered).toEqual(ids(4, 3 + REOFFER_WINDOW));
  expect(unacked.get(4)!.sentAt).toBe(now);
});

test("while nothing is acknowledged a few go out per tick, the next ones each time, each again only after a minute", () => {
  const unacked = buffer(100);
  const reoffers = new Reoffers();
  const t0 = REOFFER_AFTER_MS;
  const tick = (at: number) => {
    const offered: number[] = [];
    reoffers.fill(unacked, at, (id) => offered.push(id));
    return offered;
  };
  expect(tick(t0)).toEqual(ids(1, 8));
  expect(tick(t0 + 5_000)).toEqual([]); // still waiting for their acks
  expect(tick(t0 + REOFFER_SLOT_MS)).toEqual(ids(9, 16)); // given up on; the relay retries those on its own
  expect(tick(t0 + 2 * REOFFER_SLOT_MS)).toEqual(ids(17, 24));
  expect(tick(t0 + 3 * REOFFER_SLOT_MS)).toEqual(ids(25, 32));
  expect(tick(t0 + REOFFER_AFTER_MS)).toEqual(ids(1, 8)); // a minute later the oldest are offered again
  // An entry the page realm evicted, or one acknowledged, frees its place at once.
  unacked.delete(3);
  expect(tick(t0 + REOFFER_AFTER_MS + 1)).toEqual([33]);
});

test("one pass looks at a bounded number of entries", () => {
  const now = REOFFER_AFTER_MS + 1;
  const unacked = buffer(REOFFER_SCAN + 10, now); // all just sent
  unacked.get(REOFFER_SCAN + 5)!.sentAt = 0; // one stale entry past the bound
  const offered: number[] = [];
  new Reoffers().fill(unacked, now, (id) => offered.push(id));
  expect(offered).toEqual([]);
});
