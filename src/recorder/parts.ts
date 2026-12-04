// What a finished page's continuation starts with (Rejoin in the same tab, a resumed recording, speech after a missed
// leave, another meeting joined in the same tab). Pure, so the service's reopen() stays a thin file move around it.

import { CHAT_SEEN, chatIds } from "./chat";

/** The database id of a recorder call. */
export function recorderCallId(page: string, part: number): string {
  return part > 1 ? `meet:${page}-part${part}` : `meet:${page}`;
}

export interface PartEvent { t: number; name: string; data: Record<string, unknown> }

// A captions subscription's identity, as channel-captions.ts liveWindows keys it.
const subscription = (e: PartEvent): string => `${String(e.data.label)}#${String(e.data.id)}#${String(e.data.sub ?? "")}`;
const LIVE_STATES = new Set(["live", "meet_on"]);

/** The meeting code a `call.joined` names (xxx-xxxx-xxx), or null (a join from an extension that did not say). */
export function joinCode(e: { data?: Record<string, unknown> | null }): string | null {
  const code = e.data?.code;
  return typeof code === "string" && code !== "" ? code : null;
}

// What continuation() dated at a part's start for the connection voice goes on with (the join it carries forward, a
// captions subscription still live), marked `carried` in its data: the meeting before's, whatever its time.
const carried = (e: { data?: Record<string, unknown> | null }): boolean => e.data?.carried === true;

/**
 * Whether a `call.joined` is one continuation() carried forward, dated at the voice that reopened the page (`carried`
 * in its data), rather than one the page sent: it says only that voice came then, not that the meeting was joined.
 */
export function carriedJoin(e: { name: string; data?: Record<string, unknown> | null }): boolean {
  return e.name === "call.joined" && carried(e);
}

/**
 * The join that took the page to another meeting: the first `call.joined` after the page's first one, and later than
 * it, whose meeting code differs from that one's. Meet moves a tab from one meeting to the next without loading the
 * page again, so the page, and every batch and event it sends, keeps its id. The meeting before that join ends there,
 * and from its time on everything is the other meeting's, a part of its own (the pipeline's callEnd, the finisher,
 * ingest's activity and the list all read it here). Null when the page holds one meeting, or a join does not say which.
 *
 * A first join voice carried forward (carriedJoin) is dated at that voice, which can have reached us before the join to
 * the other meeting it was (muted in its lobby, and an outage replayed the tab's audio before its events): a join to
 * another meeting after it in the events counts whatever its time. Nothing of that part is then before it (callEnd).
 */
export function meetingChange<E extends PartEvent>(events: readonly E[]): E | null {
  let first: E | null = null;
  for (const e of events) {
    if (e.name !== "call.joined" || typeof e.t !== "number") continue;
    if (first === null) {
      first = e;
      continue;
    }
    const was = joinCode(first), code = joinCode(e);
    if (was !== null && code !== null && code !== was && (e.t > first.t || carriedJoin(first))) return e;
  }
  return null;
}

// The meeting space a device path names (spaces/<space>/devices/<n>), or null.
const spaceOf = (device: unknown): string | null => (typeof device === "string" ? /^spaces\/([^/]+)\/devices\//u.exec(device)?.[1] ?? null : null);

// Every meeting space the events name a device of: Meet's device reports, the tiles and the captions.
function spacesOf(events: readonly PartEvent[]): Set<string> {
  const out = new Set<string>();
  const add = (device: unknown) => {
    const space = spaceOf(device);
    if (space !== null) out.add(space);
  };
  for (const e of events) {
    if (e.name === "meet.device") [e.data.d, e.data.parent].forEach(add);
    else if (e.name === "roster") {
      add(e.data.self);
      if (typeof e.data.devices === "object" && e.data.devices !== null) Object.keys(e.data.devices).forEach(add);
    } else if (e.name === "meet.captions" && Array.isArray(e.data.items)) {
      for (const item of e.data.items) add((item as { d?: unknown } | null)?.d);
    }
  }
  return out;
}

const isLeave = (e: PartEvent): boolean => e.name === "call.ended" || e.name === "capture.stopped";

/**
 * What a meeting joined at `from` has of its own from before its join (see meetingChange): Meet reports the new
 * meeting's people, and our captions subscription on its connection goes live, before the join is detected. Those are
 * the device reports of another space than the previous meeting's, and the subscriptions it did not have before its
 * leave (one of its own told again after it, by a relay's welcome, stays its own), that arrived between the previous
 * meeting's last leave and the join. Without a leave between the two nothing can be told apart. What a part voice
 * reopened carries forward (`carried`: the join, a live subscription, dated at that voice after the leave) is the
 * previous meeting's, whatever its time, as otherMeeting() takes it.
 */
export function earlyOfMeeting<E extends PartEvent>(events: readonly E[], from: number): Set<E> {
  const out = new Set<E>();
  let left = -Infinity;
  for (const e of events) if (isLeave(e) && e.t < from) left = Math.max(left, e.t);
  if (left === -Infinity) return out;
  const earlier = events.filter((e) => e.t <= left || carried(e));
  const before = spacesOf(earlier);
  const subscriptions = new Set(earlier.filter((e) => e.name === "meet.captions_sub").map(subscription));
  for (const e of events) {
    if (!(e.t > left && e.t < from) || carried(e)) continue;
    const space = e.name === "meet.device" ? spaceOf(e.data.d) : null;
    if ((e.name === "meet.captions_sub" && !subscriptions.has(subscription(e))) || (e.name === "meet.device" && (space === null || !before.has(space)))) out.add(e);
  }
  return out;
}

/**
 * The next part's number and the events it is seeded with: the call's identity (its join and last roster, and when
 * voice reopens it its language), the names of the devices Meet reported (its latest `meet.device` per device), and
 * everything that arrived after the previous part was finished, so its names are not lost.
 *
 * It is timed from its own start. A join that reopens it follows the seed anyway, so the old join is left out; voice
 * that reopens it carries the old join forward dated at that voice and marked so (carriedJoin), after the leave that
 * stood (at its own time) when the meeting had been left. A page finished before any call was joined in it
 * (a lobby, or paused there) was never a part, so the call keeps its number; so does one in which nobody said anything
 * (`empty`: the user waited alone for ten minutes before the meeting began), which published nothing.
 *
 * Voice continues the same Meet connection, which never sends the device names or our captions subscription again: the
 * new part keeps them, a subscription still live dated at the part's start (and marked as carried, as the join is).
 * Without them the captions from those devices are anonymous and the remote turns become "Speaker N". A join opens a
 * new connection, which sends both again; its old subscriptions are gone, and only the names are kept (for a device
 * Meet does not name again).
 *
 * Another meeting (the join that reopens the page, `joinCode` when it is not among the events yet, or the page's last
 * join when voice reopens it, names another code than the previous part's own join; see meetingChange) is a meeting of
 * its own: its `meetingPart`, the number its title shows, starts again at 1, while `part` still counts the page's
 * parts, which keeps every part's id apart. Nothing of the meeting before is carried into it: no roster, title,
 * language or captions, and of the device names and subscriptions only those that arrived between that meeting's last
 * leave and this join and are not of its space (Meet reports the next meeting's people before our join is detected).
 * From that join on everything is the new meeting's; voice that reopens it carries that join at its own time.
 */
export function continuation<E extends PartEvent>(opts: {
  previousPart: number;
  /** The previous part's number within its meeting (part.json `meetingPart`); `previousPart` when it has none. */
  previousMeetingPart?: number;
  previousStatus: string | null;
  previousEvents: E[];
  lateEvents: E[];
  startedAt: number;
  byJoin: boolean;
  /** The meeting code of the join that reopens the page, when that join is not among the events. */
  joinCode?: string | null;
}): { part: number; meetingPart: number; newMeeting: boolean; seed: E[] } {
  const keeps = opts.previousStatus === "not_joined" || opts.previousStatus === "empty";
  const part = keeps ? opts.previousPart : opts.previousPart + 1;
  const previousMeetingPart = opts.previousMeetingPart ?? opts.previousPart;
  const isJoin = (e: E): boolean => e.name === "call.joined";
  const codeOf = (e: E | undefined): string | null => (e === undefined ? null : joinCode(e));
  // The previous part's own join: its first, or the one voice carried forward into it, dated at that voice, which can
  // come after the join to another meeting that ended that part (see meetingChange), among the events from there on.
  const oldJoin = opts.previousEvents.find(isJoin) ?? opts.lateEvents.find(carriedJoin);
  const lastJoin = [...opts.previousEvents].reverse().find(isJoin);
  // The meeting the new part is in: the join that reopens the page (one the page sent), else the last one it joined.
  const code = opts.byJoin ? opts.joinCode ?? codeOf(opts.lateEvents.find((e) => isJoin(e) && !carriedJoin(e))) : codeOf(lastJoin);
  const previousCode = codeOf(oldJoin);
  if (previousCode !== null && code !== null && code !== previousCode) {
    const seed = otherMeeting(opts, opts.byJoin ? undefined : lastJoin);
    return { part, meetingPart: 1, newMeeting: true, seed };
  }
  const meetingPart = keeps ? previousMeetingPart : previousMeetingPart + 1;
  const identity = opts.byJoin || oldJoin === undefined ? undefined : { ...oldJoin, t: opts.startedAt, data: { ...oldJoin.data, t: opts.startedAt, carried: true } };
  // Voice after the meeting was left (the lobby of the next meeting or of a Rejoin, speech after a leave seen by
  // mistake) keeps that leave, first: before the identity, so it does not stand in the new part, and what follows can
  // be told from the meeting that was left (earlyOfMeeting; pipeline.ts callEnd, the next meeting's lobby). A leave
  // kept aside since the finish and dated before the part starts is that same leave, never one after the identity. A
  // leave from the part's start on is the new part's own and stays where it is: the user left after the wake (the
  // part a finish cut at a hole or at the longest part), or voice the tab delivered late came before that leave.
  const begun = (e: E): boolean => e.t < opts.startedAt;
  const left = identity === undefined ? undefined : standingLeave([...opts.previousEvents, ...opts.lateEvents].filter(begun));
  const late = left === undefined ? opts.lateEvents : opts.lateEvents.filter((e) => !(isLeave(e) && begun(e)));
  const roster = [...opts.previousEvents].reverse().find((e) => e.name === "roster");
  // Voice continues the same call, which keeps its language: nothing else would say it again (a join does, through the
  // relay). Its own time is kept, so a choice made after the finish (a late event) still wins.
  const language = opts.byJoin ? undefined : [...opts.previousEvents].reverse().find((e) => e.name === "call.language");
  // The latest report of each device, in the order the devices were first reported.
  const devices = new Map<string, E>();
  for (const e of opts.previousEvents) if (e.name === "meet.device" && typeof e.data.d === "string") devices.set(e.data.d, e);
  // The last state of each captions subscription, kept only while it is live and only when the connection is the same.
  const subscriptions = new Map<string, E>();
  if (!opts.byJoin) for (const e of opts.previousEvents) if (e.name === "meet.captions_sub") subscriptions.set(subscription(e), e);
  const live = [...subscriptions.values()]
    .filter((e) => LIVE_STATES.has(String(e.data.state)))
    .map((e) => ({ ...e, t: opts.startedAt, data: { ...e.data, carried: true } }));
  // The ids of the meeting's chat so far (chat.ts chatIds), never its text: a message Meet delivers again (a pinned
  // message after a rejoin, a panel line read after the cut) is not a turn twice. Carried, as the meeting before's.
  const ids = chatIds(opts.previousEvents);
  const lastChat = [...opts.previousEvents].reverse().find((e) => e.name === "meet.chat" || e.name === "chat" || e.name === CHAT_SEEN);
  const chat = lastChat === undefined || ids.length === 0 ? undefined : { ...lastChat, t: opts.startedAt, name: CHAT_SEEN, data: { ids, carried: true } };
  const seed = [left, identity, roster, language, ...devices.values(), ...live, chat, ...late].filter((e): e is E => e !== undefined);
  return { part, meetingPart, newMeeting: false, seed };
}

// The leave or pause that stands at the end of the events (none after the last join), or undefined.
function standingLeave<E extends PartEvent>(events: readonly E[]): E | undefined {
  let left: E | undefined;
  for (const e of events) {
    if (e.name === "call.joined") left = undefined;
    else if (isLeave(e)) left = e;
  }
  return left;
}

// The seed of a part that is another meeting: what it had before its join, and everything from its join on, but what
// voice carried forward into the part before (the meeting before's, dated at that voice, which can come after this
// join: see meetingChange). `join`: the join voice carries forward (at its own time), first; none when a join reopens
// the page (it follows the seed).
function otherMeeting<E extends PartEvent>(opts: { previousEvents: E[]; lateEvents: E[]; startedAt: number }, join: E | undefined): E[] {
  const all = [...opts.previousEvents, ...opts.lateEvents];
  const from = join?.t ?? opts.startedAt;
  const early = earlyOfMeeting(all, from);
  const own = all.filter((e) => e !== join && !carried(e) && (e.t >= from || early.has(e)));
  return join === undefined ? own : [join, ...own];
}
