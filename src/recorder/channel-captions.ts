// repo-language: cyrillic-data (Meet's Russian UI labels quoted as measured).
// Captions and participant names read from Meet's data channels (extension: meet-channels.ts), turned into the same
// caption events the screen reader produces, so attribution does not care where they came from.
import type { CapEvent } from "./attribution";
import { normName, participantName } from "../../extension/src/names/labels";

interface StoredEvent { t: number; name: string; data: Record<string, unknown> }
/**
 * One caption revision as the extension stores it (meet-channels.ts): device `d`, utterance `u`, its version `v`, the
 * whole text so far `x`, `f` on the final revision, `t` Meet's time for it (epoch ms; the page's time of arrival where
 * Meet gave none), `o` where `t` is Meet's (extensions from 2026-09-29 on: an older one tagged nothing).
 */
export interface CaptionItem { s: string; d: string; u: number; v: number; x: string; f?: 1; o?: 1; t: number }

export interface ChannelCaptions {
  caps: CapEvent[];
  names: Map<string, string>;          // device -> display name
  windows: [number, number][];         // when our subscription was live
  unnamed: number;                     // caption revisions from devices never named and not known as the user's
  anonymous: { t: number; d: string }[]; // when those devices' captions changed: someone talked, we cannot say who
  anonymousCaps: CapEvent[];           // those changes as caption deltas under their device (`s`), not a name
  self: string[];                      // the user's own devices, whose captions are never a remote speaker
  selfRevisions: number;               // caption revisions skipped because they came from those devices
  selfCaps: CapEvent[];                // those revisions as caption deltas under the user's name: never a remote speaker
  clock: CaptionClock;                 // where Meet's times were moved onto the page's clock
}

const isItem = (x: unknown): x is CaptionItem => {
  const i = x as CaptionItem;
  return typeof i === "object" && i !== null && typeof i.d === "string" && typeof i.u === "number" && typeof i.v === "number" &&
    typeof i.x === "string" && typeof i.t === "number" && typeof i.s === "string";
};

const DEVICE = /^spaces\/[^/]+\/devices\/[^/]+$/u;
const SELF_LABEL = "self"; // the user's captions when no name for the user is known

/**
 * Device -> name, from three sources in order: Meet's collections channel, the device's parent there (a companion
 * device such as a second tab or a presentation speaks for its owner, and the owner's own device takes the name a
 * companion carried), and the tiles on the page (data-participant-id), which also cover people whose channel entry
 * could not be read. A tile gives the first name that passes the name filter and keeps it: the people panel's labels
 * ("Дополнительные действия", "Посетитель") used to replace real names, the last roster winning (measured 2026-09-24).
 */
export function deviceNames(events: StoredEvent[]): Map<string, string> {
  const channel = new Map<string, string>(), parents = new Map<string, string>(), tiles = new Map<string, string>();
  for (const e of events) {
    if (e.name === "meet.device" && typeof e.data.d === "string") {
      const name = typeof e.data.name === "string" ? e.data.name.trim() : "";
      if (name && !DEVICE.test(name)) channel.set(e.data.d, name);
      // Before 2026-09-24 the extension reported a companion's parent path as its name.
      const parent = typeof e.data.parent === "string" && DEVICE.test(e.data.parent) ? e.data.parent : DEVICE.test(name) ? name : null;
      if (parent !== null && parent !== e.data.d) parents.set(e.data.d, parent);
    } else if (e.name === "roster" && typeof e.data.devices === "object" && e.data.devices !== null) {
      for (const [d, n] of Object.entries(e.data.devices as Record<string, unknown>)) {
        const name = participantName(n);
        if (DEVICE.test(d) && name !== null && !tiles.has(d)) tiles.set(d, name);
      }
    }
  }
  for (const [child, parent] of parents) if (!channel.has(parent) && channel.has(child)) channel.set(parent, channel.get(child)!);
  const out = new Map<string, string>();
  for (const d of new Set([...channel.keys(), ...parents.keys(), ...tiles.keys()])) {
    const parent = parents.get(d);
    const name = channel.get(d) ?? (parent ? channel.get(parent) : undefined) ?? tiles.get(d) ?? (parent ? tiles.get(parent) : undefined);
    if (name !== undefined) out.set(d, name);
  }
  return out;
}

/**
 * The user's own devices: the ones the page marked as the user's (`roster.self`), and any device named exactly like
 * the user (rosters from before that field, a page Meet did not mark). Meet sends captions for the local device too,
 * so without this the user's own words become a remote speaker under whatever the self tile said.
 */
export function selfDevices(events: StoredEvent[], selfName: string | null, names = deviceNames(events)): Set<string> {
  const out = new Set<string>();
  for (const e of events) if (e.name === "roster" && typeof e.data.self === "string" && DEVICE.test(e.data.self)) out.add(e.data.self);
  const own = normName(selfName);
  if (own !== "") for (const [d, n] of names) if (normName(n) === own) out.add(d);
  return out;
}

const itemsOf = (e: StoredEvent): CaptionItem[] => (Array.isArray(e.data.items) ? e.data.items : []).filter(isItem);

/** Every caption revision of Meet's channel in the events, in the order stored, with the time the page stored. */
export function storedCaptionItems(events: StoredEvent[]): CaptionItem[] {
  return events.filter((e) => e.name === "meet.captions").flatMap(itemsOf);
}

// Meet dates each revision of its "captions" channel itself, and the page keeps that time when it is within 120 s of
// its own clock (meet-channels.ts), while the audio and every other event are dated by the page. A laptop clock 2 s
// fast of Meet's puts every caption word 2 s before the audio it belongs to (4 s slow, 4 s after it): further than
// estimateLag and the word alignment look, and turns are named after the neighbouring speaker. Each stored flush of
// captions (the page sends what came every second) carries both clocks, its own time and Meet's for each revision, and
// no revision reaches the page before Meet dated it: a flush's freshest revision shows the clocks' offset plus its
// delivery, 0.2-0.35 s at the least on the five recorded calls (health.ts). A revision the page dated on arrival
// (captions_v2 carries no time of Meet's) shows 0-1 s whatever the offset: the page tags the revisions Meet dated
// (`o`), and a call with any tag is measured and moved on those alone. An older extension's call is measured on all
// of them, so a stretch of captions_v2 revisions (dated on arrival) reads as a clock in step and is not moved.
//
// The offset is read per stretch of the call, not once for it: NTP steps a clock that was off into sync mid-call (Linux
// steps an offset over 0.4 s: after a resume, a VPN connecting, a captive portal clearing), and one offset for the call
// would move the synced part by the other's. A flush's level is read over the flushes around it (CLOCK_SPAN either
// side): the fourth closest dated there (a tenth: not the closest, which may be a revision dated on arrival), then the
// fourth highest of those levels there. That keeps each clock's level up to the flush where it changed, and ignores a
// few flushes on another: a flush that holds only lines Meet rewrote seconds later (two in a row at the most on the
// recorded calls), a few revisions dated on arrival. A stretch whose revisions came closer to their flushes than the
// rest (a clock behind Meet's: no revision arrives before Meet dated it) counts from four flushes on; one whose
// revisions came further from them (a clock ahead of Meet's, as well as a slower delivery or lines rewritten later)
// only from about CLOCK_SPAN flushes at either end of the call and twice that within it. A shorter one is read as
// stored, as every call was before the clock was measured.
const CLOCK_FLUSHES = 20;       // flushes with captions needed to measure the offset
const CLOCK_SPAN = 15;          // flushes either side of a flush over which its level is read
const CLOCK_OUTLIERS = 3;       // of those 31, the flushes a level ignores (a tenth)
const CLOCK_DELIVERY_MS = 300;  // how long before its flush a flush's freshest revision was dated, on a clock in step
// The offset plus delivery within which the captions are read as stored: never below 0 on a clock in step, and a
// delivery that takes up to a second. A clock 0.5 s slow to 0.7 s fast of Meet's names turns as a synced one does. A
// slower delivery (a poor connection) is moved too, and rightly: the audio reaches the page as late as the captions.
// On the five recorded calls each flush's level stayed within 0.25-0.9 s.
const CLOCK_IN_STEP_MS = { min: -200, max: 1000 };
// A flush's freshest revision is dated no closer to it than its clock's tenth less this (0.25 s at the most on the
// recorded calls): one closer than that at the edge of a stretch is on the neighbouring stretch's clock.
const CLOCK_SLACK_MS = 500;

/** Where Meet's caption times are moved onto the page's clock (captionClock). */
export interface CaptionClock {
  // The stretches of flushes moved: their first and last flush's time on the page's clock, and by how much.
  moved: { from: number; to: number; shiftMs: number }[];
  tagged: boolean; // only the revisions the page tagged as dated by Meet (`o`) move
}

/**
 * How far to move Meet's caption times to put them on the page's clock, per stretch of the call: nowhere on a clock in
 * step with Meet's, and nowhere with too few flushes to tell. A stretch of flushes whose level lies outside the band is
 * moved by the tenth of it whose freshest revision was dated closest to its flush (not the median: Meet rewrites
 * earlier lines for up to a minute, and a flush of those alone says nothing of the clock), less a normal delivery.
 */
export function captionClock(events: StoredEvent[]): CaptionClock {
  const tagged = events.some((e) => e.name === "meet.captions" && itemsOf(e).some((i) => i.o === 1));
  const flushes: { t: number; d: number }[] = [];
  for (const e of events) {
    if (e.name !== "meet.captions" || !Number.isFinite(e.t)) continue;
    const items = itemsOf(e).filter((i) => !tagged || i.o === 1);
    if (items.length > 0) flushes.push({ t: e.t, d: Math.min(...items.map((i) => e.t - i.t)) });
  }
  const clock: CaptionClock = { moved: [], tagged };
  if (flushes.length < CLOCK_FLUSHES) return clock;
  flushes.sort((a, b) => a.t - b.t);
  const d = flushes.map((f) => f.d);
  const around = (xs: number[], pick: (sorted: number[]) => number) =>
    xs.map((_, i) => pick(xs.slice(Math.max(0, i - CLOCK_SPAN), i + CLOCK_SPAN + 1).sort((a, b) => a - b)));
  const level = around(around(d, (w) => w[Math.min(CLOCK_OUTLIERS, w.length - 1)]!), (w) => w[Math.max(0, w.length - 1 - CLOCK_OUTLIERS)]!);
  const side = (ms: number) => (ms < CLOCK_IN_STEP_MS.min ? -1 : ms > CLOCK_IN_STEP_MS.max ? 1 : 0);
  // The flushes cut where their level crosses the band's edge, each stretch [a, z) with its tenth.
  const stretches: { a: number; z: number; tenth: number; shiftMs: number }[] = [];
  for (let a = 0; a < d.length;) {
    let z = a + 1;
    while (z < d.length && side(level[z]!) === side(level[a]!)) z++;
    const sorted = d.slice(a, z).sort((x, y) => x - y);
    const tenth = sorted[Math.floor(sorted.length / 10)]!;
    const off = side(level[a]!) !== 0 && z - a > CLOCK_OUTLIERS && side(tenth) !== 0;
    stretches.push({ a, z, tenth, shiftMs: off ? tenth - CLOCK_DELIVERY_MS : 0 });
    a = z;
  }
  // Where the clock changed, a level holds a flush or a few past it: a flush at a stretch's edge dated closer to it than
  // the stretch's clock allows goes to the stretch next to it, whose clock allows it.
  const fits = (i: number, s: { tenth: number }) => d[i]! >= s.tenth - CLOCK_SLACK_MS;
  for (let k = 0; k + 1 < stretches.length; k++) {
    const [x, y] = [stretches[k]!, stretches[k + 1]!];
    if (x.shiftMs === y.shiftMs) continue;
    while (x.z - x.a > 1 && !fits(x.z - 1, x) && fits(x.z - 1, y)) [x.z, y.a] = [x.z - 1, y.a - 1];
    while (y.z - y.a > 1 && !fits(y.a, y) && fits(y.a, x)) [x.z, y.a] = [x.z + 1, y.a + 1];
  }
  for (const s of stretches) if (s.shiftMs !== 0) clock.moved.push({ from: flushes[s.a]!.t, to: flushes[s.z - 1]!.t, shiftMs: s.shiftMs });
  return clock;
}

/** How far the revisions of the flush stored at `t` (the page's clock) move: 0 where the clock was in step. */
const shiftAt = (clock: CaptionClock, t: number): number => clock.moved.find((m) => t >= m.from && t <= m.to)?.shiftMs ?? 0;

/**
 * Every caption revision of Meet's channel in the events, in the order stored, on the page's clock. The clock is
 * measured once for all who read the captions of a call (callEnd, the names, the caption-only turns), over the whole
 * directory.
 */
export function captionItems(events: StoredEvent[], clock = captionClock(events)): CaptionItem[] {
  if (clock.moved.length === 0) return storedCaptionItems(events);
  return events.filter((e) => e.name === "meet.captions").flatMap((e) => {
    const shiftMs = shiftAt(clock, e.t);
    return itemsOf(e).map((i) => (shiftMs === 0 || (clock.tagged && i.o !== 1) ? i : { ...i, t: i.t + shiftMs }));
  });
}

/** Captions from Meet's channel as caption deltas; `selfName` (the user's name for this call) keeps the user's own out. */
export function channelCaptions(events: StoredEvent[], callEndMs: number, selfName: string | null = null, clock = captionClock(events)): ChannelCaptions {
  const names = deviceNames(events);
  const self = selfDevices(events, selfName, names);
  const items = captionItems(events, clock).sort((a, b) => a.t - b.t);
  const texts = new Map<string, string>();
  const caps: CapEvent[] = [], selfCaps: CapEvent[] = [], anonymousCaps: CapEvent[] = [];
  const anonymous: ChannelCaptions["anonymous"] = [];
  let unnamed = 0, selfRevisions = 0;
  for (const item of items) {
    const own = self.has(item.d);
    if (own) selfRevisions += 1;
    const name = own ? selfName ?? SELF_LABEL : names.get(item.d);
    const k = `dc-${item.s}-${item.d}-${item.u}`;
    const prev = texts.get(k) ?? "";
    if (name === undefined) unnamed += 1;
    if (prev === item.x) continue;
    if (name === undefined) anonymous.push({ t: item.t, d: item.d });
    let p = 0;
    const max = Math.min(prev.length, item.x.length);
    while (p < max && prev.charCodeAt(p) === item.x.charCodeAt(p)) p += 1;
    (name === undefined ? anonymousCaps : own ? selfCaps : caps).push({ t: item.t, k, s: name ?? item.d, p, a: item.x.slice(p) });
    texts.set(k, item.x);
  }
  return { caps, names, windows: liveWindows(events, callEndMs), unnamed, anonymous, anonymousCaps, self: [...self], selfRevisions, selfCaps, clock };
}

// Captions arrive in batches of 1 s while anyone speaks; a stretch of them no more than this apart proves a live
// subscription even where the state events cannot tell (see liveWindows).
const FLOW_GAP_MS = 20_000;

/** Intervals during which at least one of our caption subscriptions was live, or captions visibly flowed. */
function liveWindows(events: StoredEvent[], callEndMs: number): [number, number][] {
  const out: [number, number][] = [];
  const live = new Map<string, number>(); // subscription -> live since
  for (const e of events.filter((x) => x.name === "meet.captions_sub").sort((a, b) => a.t - b.t)) {
    // A screen share opens a second connection with a captions channel of the same label and id. Before the
    // extension numbered its subscriptions (`sub`), both shared one key, and the second one's "asked" and "ended"
    // closed the first one's window: a 60-minute call counted 3 minutes of coverage, and most turns went unnamed.
    const key = `${e.data.label}#${e.data.id}#${e.data.sub ?? ""}`;
    // Captions flow while the server accepted our request, and while Meet's own CC asks for them.
    if (e.data.state === "live" || e.data.state === "meet_on") { if (!live.has(key)) live.set(key, e.t); continue; }
    const since = live.get(key);
    if (since !== undefined) { out.push([since, e.t]); live.delete(key); }
  }
  for (const since of live.values()) out.push([since, callEndMs]);
  // Captions that arrived prove the subscription was live then, whatever the state events said.
  const flow = events.filter((e) => e.name === "meet.captions").map((e) => e.t).sort((a, b) => a - b);
  for (let i = 0; i < flow.length;) {
    let j = i;
    while (j + 1 < flow.length && flow[j + 1]! - flow[j]! <= FLOW_GAP_MS) j++;
    out.push([flow[i]!, Math.min(callEndMs, flow[j]! + 1_000)]);
    i = j + 1;
  }
  return merge(out.sort((a, b) => a[0] - b[0]));
}

function merge(windows: [number, number][]): [number, number][] {
  const out: [number, number][] = [];
  for (const w of windows) {
    const last = out.at(-1);
    if (last && w[0] <= last[1]) last[1] = Math.max(last[1], w[1]);
    else out.push([w[0], w[1]]);
  }
  return out;
}
