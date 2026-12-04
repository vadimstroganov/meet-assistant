// Messages typed into the call's chat, read from the part's events and turned into turns of their own, one per
// message: Meet's channels first (meet.chat from the page realm: "collections" for other people's messages,
// "meet_messages" for the user's own), the chat panel's DOM (chat, the relay) for what they did not deliver. Pure
// functions over epoch-ms times of the page clock, like caption-only.ts.
//
// A turn's time is the event's arrival on the page (the clock PCM batches are stamped with): delivery lags under a
// second, order is kept, and a call without captions has no caption clock to move Meet's own times with.

import { normName } from "../../extension/src/names/labels";
import { normText, type Turn } from "./attribution";

/** One message as the page realm sends it in a meet.chat event's `items` (meet-channels.ts). */
export interface ChatItem { i: string; d: string | null; x: string; t: number | null; n?: string; p?: 1; self?: 1 }
/** One message as the relay reads it off the chat panel: a chat event's data (names-watch.ts). */
export interface DomChatItem { k: string; s: string; x: string; self?: 1; p?: 1; b?: 1; shown?: string }

export interface ChatTurnOptions {
  selfName: string;
  selfDevices: ReadonlySet<string>;            // the user's own devices (channel-captions.ts selfDevices)
  nameOf: (device: string) => string | null;   // a device's display name, as the captions are named
  callStartMs: number;
  callEndMs: number;
}
/**
 * What was read and left out: channel items and panel (dom) events read; panel lines dropped as already known
 * (matched: a channel message by id, a channel message by sender and text, a panel line with the same key read
 * before, as the panel re-renders a line, or the first render of a line the panel then showed under its id, see
 * DOM_RENDER_MS); messages outside the part (before or after its stretch, or one an earlier
 * part of the meeting had); turns written.
 */
export interface ChatDebug { channel: number; dom: number; matched: number; outside: number; turns: number }

/** A panel line this close in time to a channel message with the same sender and text is that message (any time for a baseline line). */
export const DOM_MATCH_MS = 30_000;
/**
 * Meet renders the user's own message at once under a temporary key (a plain number) and re-renders it under the
 * server's id when the answer comes (measured 2026-10-15: 700 ms later). A panel line whose key is no message id,
 * with a line under an id of the same sender and text this close in time, is that line's first render, not a message.
 * As wide as DOM_MATCH_MS: a slow answer is still the same message, and a line dropped here loses nothing the channel
 * delivered.
 */
export const DOM_RENDER_MS = DOM_MATCH_MS;
const MESSAGE_ID = /\/messages\//u;

const isItem = (x: unknown): x is ChatItem => {
  const i = x as ChatItem | null;
  return typeof i === "object" && i !== null && typeof i.i === "string" && (i.d === null || typeof i.d === "string") && typeof i.x === "string";
};
const isDomItem = (x: unknown): x is DomChatItem => {
  const i = x as DomChatItem | null;
  return typeof i === "object" && i !== null && typeof i.k === "string" && typeof i.s === "string" && typeof i.x === "string";
};

/** The event a later part of the same meeting starts with (parts.ts continuation): `ids`, the messages it had before. */
export const CHAT_SEEN = "chat.seen";

/**
 * The ids of a part's messages: channel items, panel keys, and those an earlier part had (its chat.seen). Ids only, so
 * the next part knows a message Meet delivers again without a copy of what was written, which stays in its own part
 * (and goes when that part is deleted).
 */
export function chatIds(events: readonly { name: string; data?: Record<string, unknown> | null }[]): string[] {
  const ids = new Set<string>();
  for (const e of events) {
    const seenIds = e.name === CHAT_SEEN ? e.data?.ids : undefined;
    const items = e.name === "meet.chat" ? e.data?.items : undefined;
    if (Array.isArray(seenIds)) for (const id of seenIds) if (typeof id === "string") ids.add(id);
    if (Array.isArray(items)) for (const item of items) if (isItem(item)) ids.add(item.i);
    if (e.name === "chat" && isDomItem(e.data)) ids.add(e.data.k);
  }
  return [...ids];
}

// earlier: a message an earlier part of the meeting had, delivered again: it absorbs its panel line, and is no turn.
interface Message { t: number; name: string | null; text: string; priv: boolean; conf: number; dom: boolean; taken: boolean; earlier: boolean }
// A text that normalizes to nothing ("+", "?", an emoji) is keyed by itself.
const key = (name: string | null, text: string): string => `${normName(name).toLowerCase()}\u0000${normText(text) || text.trim()}`;

/** Every message of the part as a turn (stream "chat"), sorted by time, and what was read, matched and left out. */
export function chatTurns(events: readonly { t: number; name: string; data: Record<string, unknown> }[], o: ChatTurnOptions): { turns: Turn[]; debug: ChatDebug } {
  const debug: ChatDebug = { channel: 0, dom: 0, matched: 0, outside: 0, turns: 0 };
  const messages: Message[] = [];
  const seen = new Set<string>();
  const byId = new Map<string, Message>();
  // What an earlier part of the meeting had (a pinned message shown again after a rejoin, a panel line read after a
  // cut) is that part's, whichever source delivers it again.
  const earlier = new Set(chatIds(events.filter((e) => e.name === CHAT_SEEN)));
  for (const e of events) {
    // The daemon stores an event's data as sent: one without any is skipped, never a throw that fails the call.
    if (e.name !== "meet.chat" || !Array.isArray(e.data?.items)) continue;
    for (const raw of e.data.items) {
      debug.channel += 1;
      if (!isItem(raw) || seen.has(raw.i)) continue;
      seen.add(raw.i);
      const text = raw.x.trim();
      if (text === "") continue;
      // The roster names a device first; the name the message itself carries (n) is for a sender it never named.
      const own = raw.self === 1 || (raw.d !== null && o.selfDevices.has(raw.d));
      const carried = typeof raw.n === "string" && raw.n.trim() !== "" ? raw.n.trim() : null;
      const name = own ? o.selfName : (raw.d === null ? null : o.nameOf(raw.d)) ?? carried;
      const m: Message = { t: e.t, name, text, priv: raw.p === 1, conf: 1, dom: false, taken: false, earlier: earlier.has(raw.i) };
      messages.push(m);
      byId.set(raw.i, m);
    }
  }
  const panelKeys = new Set<string>();
  const unmatched: { t: number; item: DomChatItem; text: string; name: string | null; k: string }[] = [];
  const underId: { t: number; k: string }[] = []; // every line the panel showed under a message id, matched or not
  for (const e of events) {
    if (e.name !== "chat") continue;
    debug.dom += 1;
    if (!isDomItem(e.data)) continue;
    const text = e.data.x.trim();
    if (text === "") continue;
    if (earlier.has(e.data.k)) {
      debug.outside += 1;
      continue;
    }
    const name = e.data.self === 1 ? o.selfName : normName(e.data.s) || null;
    const k = key(name, text);
    if (MESSAGE_ID.test(e.data.k)) underId.push({ t: e.t, k });
    // A tier-1 panel line's key is Meet's message id: the channel message with that id is this line, however either
    // rendered the text or named the sender. A key read before is the same line again (a re-render, a reconnect).
    if (seen.has(e.data.k) || panelKeys.has(e.data.k)) {
      const m = byId.get(e.data.k);
      if (m !== undefined) m.taken = true; // absorbs no other line by its text
      debug.matched += 1;
      continue;
    }
    panelKeys.add(e.data.k);
    unmatched.push({ t: e.t, item: e.data, text, name, k });
  }
  // By sender and text only after every id has taken its message: a line the panel shows under an id of its own never
  // takes a channel message whose own line comes later.
  for (const { t, item, text, name, k } of unmatched) {
    // The first render of a message the panel then showed under its id (see DOM_RENDER_MS): that line, not a message.
    if (!MESSAGE_ID.test(item.k) && underId.some((u) => u.k === k && Math.abs(u.t - t) <= DOM_RENDER_MS)) {
      debug.matched += 1;
      continue;
    }
    // One channel message absorbs one panel line: two identical messages are two.
    const same = messages.find((m) => !m.dom && !m.taken && key(m.name, m.text) === k && (item.b === 1 || Math.abs(m.t - t) <= DOM_MATCH_MS));
    if (same !== undefined) {
      same.taken = true;
      debug.matched += 1;
      continue;
    }
    messages.push({ t, name, text, priv: item.p === 1, conf: 0.5, dom: true, taken: false, earlier: false });
  }
  const turns: Turn[] = [];
  for (const m of messages.sort((a, b) => a.t - b.t)) {
    if (m.earlier || m.t < o.callStartMs || m.t > o.callEndMs) {
      debug.outside += 1;
      continue;
    }
    turns.push({ stream: "chat", t0: m.t, t1: m.t, text: m.text, name: m.name, via: m.priv ? "chat_private" : "chat", conf: m.conf });
  }
  debug.turns = turns.length;
  return { turns, debug };
}
