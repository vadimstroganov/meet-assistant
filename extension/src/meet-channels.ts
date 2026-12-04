// Meet's data channels, read in the page realm: who is in the call (`collections`) and who says what (`captions`,
// `captions_v2`).
//
// Captions only flow while the client asks for them, and Meet asks only while its CC button is on. How we ask depends
// on the channel Meet uses:
//
// - Where Meet opens `captions_v2`, we ask on Meet's own channel, with request ids far above Meet's: once when the
//   channel opens, and again whenever the user (or another extension) switches CC off. A second channel under the same
//   label next to Meet's is not an option: the server hands a label's whole stream to the newest channel, and Meet's
//   own CC stopped working (measured 2026-09-23).
// - Since 2026-09-25 Meet opens no `captions_v2` for some accounts, and since 2026-09-28 the server answers none. There
//   Meet subscribes its "captions" channel with a caption_config request on its "media-session" channel as CC is
//   switched on, and the stream stops as it is switched off (measured 2026-09-28). While the user's CC is off (the
//   relay reads the button), we open a "captions" channel of our own on Meet's main connection and send the same
//   request with our id: the server sends to the connection's newest "captions" channel, which Meet does not render.
//   When the user switches CC on, Meet's new channel takes the stream and the captions show; when CC goes off again,
//   ours subscribes anew. Nothing is opened in the lobby, on a screen share's connection, or while the recording is
//   paused.
//
// What Meet sends is read to follow its CC state and caption language. We ask in the language the user chose for the
// call in the popup, else in the one Meet's own CC last used, else in the service's default call language (Russian
// until the relay names it): captions in the spoken language are what names the speakers. For the test meetings named
// at build time the raw messages are also kept, so the protocol can be decoded offline; in any other call no payload
// leaves the page.

import {
  captionConfigRequest, captionsOnRequest, compressedBody, decodeCaptions, decodeCaptionsBody, decodeCaptionsChannel, decodeCollectionsChat, decodeMessagesChat, findDevices, gzipFields,
  isGzip, plainBody, readCaptionConfig, readRequest, sessionAnswers, type Caption, type CaptionsFrame, type ChatMessage,
} from "./meet-proto";
import { captionControl } from "./names/meet-dom";
import { DEFAULT_LANGUAGE, callLanguage, captionsLanguage } from "./shared";

declare const __GMC_SAMPLE_CODES__: string;

type Emit = (name: string, data: Record<string, unknown>) => void;

const CAPTIONS_LABEL = /^captions(_v\d+)?$/u;
// Subscribed through media-session, not in-channel, so Meet's is only read; a revision whose own time is further off
// than this is timed on arrival.
const V1_LABEL = "captions";
const SESSION_LABEL = "media-session";
const OWN_TIME_SLACK_MS = 120_000;
const FIRST_ASK_MS = 1500; // let Meet's own first request and the server's reply go first
const REASK_MS = 500; // after Meet switched captions off
const ANSWER_MS = 10_000;
const MAX_ASKS = 20;
const FLUSH_MS = 1000;
const WATCH_MS = 2000;
const SAMPLE_LIMIT = 400;
let nextRequestId = 1_000_001;

// Our own subscription of the "captions" channel. Mutable so tests can shorten the waits.
export const OWN = {
  openMs: 1000, // after the user joined: let the join settle first
  bumpMs: 400, // between the two requests of a subscription (see sendSubscription)
  // After Meet's CC went on over a subscription of ours, before it is switched off and on again: well after the relay's
  // reading 800 ms after the user's click, which must not take our "off" for the user's choice.
  cycleMs: 2000,
  cycleGapMs: 1500, // between switching it off and on
  settleMs: 5000, // how long ours waits for Meet's CC button to be drawn when nobody has read it yet
  reconcileMs: 2000, // how old Meet's own subscription must be before the button showing CC off overrules it
  answerMs: 10_000, // how long a subscription may go without an answer or a caption before it is tried again
  maxMisses: 3, // unanswered subscriptions in a row before giving up on the connection
  quietMs: 60_000, // a silence this long asks again, in case the subscription was switched off elsewhere
};
// Channels Meet opens on its main connection only, as the user joins: never in the lobby, never for a screen share.
const MAIN_LABELS = new Set(["meet_messages", "copresent"]);

const nativeSend = RTCDataChannel.prototype.send as (this: RTCDataChannel, data: ArrayBufferView<ArrayBuffer>) => void;
const sampleCodes = new Set(__GMC_SAMPLE_CODES__.split(",").filter(Boolean));
const meetingCode = (): string => /\/([a-z]{3}-[a-z]{4}-[a-z]{3})/u.exec(location.pathname)?.[1] ?? "";

interface Subscription {
  channel: RTCDataChannel; // Meet's own captions channel
  pc: RTCPeerConnection | null; // the connection it is on
  meetOn: boolean; // Meet's CC is on: it asked for captions itself
  asked: number | null; // our pending request
  askedAt: number;
  asks: number;
  timer: ReturnType<typeof setTimeout> | null;
  live: boolean; // the server accepted our request
  lang: string | null; // what our last request asked in
  told: string | null; // the language the last state event named: asking again in another one is news too
  state: string;
  // Tells subscriptions apart in the events: a screen share opens a second connection whose captions channel has the
  // same label and negotiated id, and its states used to close the first one's coverage (measured 2026-09-24).
  sub: number;
}
let nextSub = 1;

// Per connection: the native createDataChannel (ours must not look like one of Meet's), whether it is Meet's main
// connection and since when, its media-session channel, and unanswered subscriptions in a row.
interface Connection {
  native: RTCPeerConnection["createDataChannel"];
  main: boolean;
  mainAt: number; // when the user joined on it
  session: RTCDataChannel | null;
  misses: number;
}
// Our subscription: the "captions" channel we opened and the request we sent on media-session for it.
interface Own {
  pc: RTCPeerConnection;
  channel: RTCDataChannel;
  sub: number;
  asked: number | null;
  askedAt: number;
  lang: string | null;
  live: boolean; // the server answered, or a caption came
  delivered: boolean; // a caption came
  heardAt: number; // the last answer or caption
  state: string;
  told: string | null;
}

let emit: Emit = () => undefined;
let chosen: string | null = null; // the call's language from the popup, as a caption language
let meetLang: string | null = null; // the language Meet's own CC last asked in (reported, never asked in by us)
let fallback = captionsLanguage(DEFAULT_LANGUAGE); // the service's default call language, as a caption language
// What we ask in: the language the service transcribes the call in. Never Meet's own CC language, which is often just
// Meet's UI language: captions in another language than the transcript cannot be aligned with it.
const lang = (): string => chosen ?? fallback;
// What captions flow in on a subscription: Meet's CC language while Meet's own request stands, else what we asked.
const flowing = (s: Subscription): string => (s.meetOn ? meetLang ?? fallback : s.lang ?? lang());
const subscriptions = new Map<RTCDataChannel, Subscription>();
const connections = new WeakMap<RTCPeerConnection, Connection>();
let mainPc: RTCPeerConnection | null = null;
let own: Own | null = null;
let recording: boolean | null = null; // the relay's record/pause choice; unknown until it says
let shown: boolean | null = null; // Meet's CC button, as the relay reads it; unknown until it says
// Meet subscribed its own captions (CC switched on) since the relay last said CC was off. Seen on media-session at
// once, a beat before the relay reads the button, and the only sign when the relay cannot find the button at all.
let meetAsked = false;
let meetAskedAt = 0;
let offReads = 0; // watchdog ticks in a row that read CC off while meetAsked stands (see reconcile)
let cycling = false; // Meet's CC being switched off and on again (see cycleCaptions): nothing of ours meanwhile
// The last caption subscription sent on each media-session channel: its language, and whether it was ours.
const lastConfig = new WeakMap<RTCDataChannel, { lang: string; ours: boolean }>();
// Coverage that ended while the recording was paused (the relay drops what comes meanwhile): told when it resumes.
const untold: Record<string, unknown>[] = [];
const watchedPcs = new WeakSet<RTCPeerConnection>();
const watchedChannels = new WeakSet<RTCDataChannel>();
const sampled = new WeakMap<RTCDataChannel, number>();
const traffic = new WeakMap<RTCDataChannel, { in: number; out: number }>(); // messages each way, told on close
const devices = new Map<string, { name: string | null; parent: string | null; state: number | null }>();
// The meeting space of the device Meet reported last (spaces/<space>/devices/<n>): the meeting the tab is in. Meet moves
// a tab to another meeting without a page load; the devices of the one before stay known here, but they are never the
// next one's people (the relay's popup scopes them the same way).
let space: string | null = null;
const spaceOf = (device: string): string | null => /^spaces\/([^/]+)\//u.exec(device)?.[1] ?? null;
const lastSeen = new Map<string, { v: number; text: string; final: boolean; at: number }>();
const pending: Record<string, unknown>[] = [];

const safe = (fn: () => void): void => {
  try {
    fn();
  } catch {
    // never propagate into the page
  }
};

function sample(channel: RTCDataChannel, dir: "in" | "out", bytes: Uint8Array, mine = false): void {
  const n = sampled.get(channel) ?? 0;
  if (n >= SAMPLE_LIMIT || !sampleCodes.has(meetingCode())) return;
  sampled.set(channel, n + 1);
  let binary = "";
  const view = bytes.subarray(0, 4096);
  for (let i = 0; i < view.length; i += 0x8000) binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  emit("dc.sample", { label: channel.label, id: channel.id, ...(own?.channel === channel ? { own: 1 } : {}), dir, mine, bytes: bytes.length, b64: btoa(binary) });
}

function count(channel: RTCDataChannel, dir: "in" | "out"): void {
  const t = traffic.get(channel);
  if (t !== undefined) t[dir] += 1;
}

function bytesOf(data: unknown): Uint8Array | Promise<Uint8Array> | null {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (data instanceof Blob) return data.arrayBuffer().then((b) => new Uint8Array(b));
  return null;
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// ---- what reaches the service -------------------------------------------------------------------------------------

// `source`: "meet" for captions_v2, "v1" for every "captions" channel (Meet's and ours share the server's numbering:
// utterances go on counting when the stream moves to a newer channel, measured 2026-09-28). The two kinds number
// their revisions differently, so they are never compared.
function onCaption(c: Caption, source: "meet" | "v1"): void {
  const key = `${source}|${c.device}|${c.utterance}`;
  const prev = lastSeen.get(key);
  if (prev !== undefined && (c.version <= prev.v || (prev.text === c.text && prev.final === c.final))) return;
  const now = Date.now();
  // The captions channel dates each revision itself: a final one resent later keeps the time it was spoken. That is
  // Meet's clock, not the page's, so it is tagged (`o`): the service puts it on the page's clock from those alone
  // (channel-captions.ts captionClock), never from the revisions dated here on arrival.
  const at = c.at !== undefined && Math.abs(now - c.at) <= OWN_TIME_SLACK_MS ? c.at : null;
  lastSeen.set(key, { v: c.version, text: c.text, final: c.final, at: now });
  pending.push({ s: "meet", d: c.device, u: c.utterance, v: c.version, x: c.text, ...(c.final ? { f: 1 } : {}), t: at ?? now, ...(at !== null ? { o: 1 } : {}) });
}

function flush(): void {
  if (pending.length > 0) emit("meet.captions", { items: pending.splice(0) });
  const old = Date.now() - 10 * 60_000;
  for (const [key, seen] of lastSeen) if (seen.at < old) lastSeen.delete(key);
}

// A collections message is gzip, or holds gzip in its fields (the larger ones: measured 2026-09-24, the people already
// in a meeting when the user joined never got a name until this was unwrapped).
async function plainParts(bytes: Uint8Array, depth = 0): Promise<Uint8Array[]> {
  if (depth > 3) return [];
  if (isGzip(bytes)) return plainParts(await gunzip(bytes), depth + 1);
  const out = [bytes];
  for (const z of gzipFields(bytes)) out.push(...(await plainParts(z, depth + 1)));
  return out;
}

async function onCollections(bytes: Uint8Array): Promise<void> {
  for (const plain of await plainParts(bytes)) {
    for (const d of findDevices(plain)) {
      space = spaceOf(d.device) ?? space;
      const known = devices.get(d.device);
      // A message that names only the parent keeps the name learned earlier, and the other way round.
      const next = { name: d.name ?? known?.name ?? null, parent: d.parent ?? known?.parent ?? null, state: d.state ?? known?.state ?? null };
      if (known !== undefined && known.name === next.name && known.parent === next.parent && known.state === next.state) continue;
      devices.set(d.device, next);
      emit("meet.device", { d: d.device, name: next.name, parent: next.parent, state: next.state });
    }
  }
}

// A recording started mid-call (the relay dropped everything while it was paused) still needs every name and the
// caption coverage from that point: repeat what is known, past both dedupes. Of the names only those of the meeting the
// tab is in: dated now, a meeting's before it in the same tab would be counted among this one's people.
export function resendChannelState(): void {
  for (const [device, d] of devices) {
    const of = spaceOf(device);
    if (of !== null && space !== null && of !== space) continue;
    emit("meet.device", { d: device, name: d.name, parent: d.parent, state: d.state, resent: 1 });
  }
  for (const s of subscriptions.values()) {
    if (s.state === "") continue; // not asked yet: its first state is still to come
    emit("meet.captions_sub", { state: s.state, label: s.channel.label, id: s.channel.id, sub: s.sub, lang: flowing(s), asks: s.asks, resent: 1 });
  }
  for (const [channel, r] of readOnly) {
    if (r.live) emit("meet.captions_sub", { state: "live", label: channel.label, id: channel.id, sub: r.sub, lang: meetLang, via: "channel", resent: 1 });
  }
  if (own !== null && own.state !== "") {
    emit("meet.captions_sub", { state: own.state, label: V1_LABEL, id: own.channel.id, sub: own.sub, lang: own.lang, via: "own", resent: 1 });
  }
  // A relay that is still paused (an extension update during a pause says hello paused) would drop them again.
  if (recording === true) tellUntold();
}

function tellUntold(): void {
  for (const u of untold.splice(0)) emit("meet.captions_sub", { ...u, resent: 1 });
}

// A coverage end, kept for the resume as well when the relay would drop it now.
function emitEnd(data: Record<string, unknown>): void {
  emit("meet.captions_sub", data);
  if (recording !== true) untold.push(data);
}

// ---- asking for captions on Meet's channel ------------------------------------------------------------------------

function setState(s: Subscription, state: string, extra: Record<string, unknown> = {}): void {
  if (s.state === state && s.told === flowing(s)) return;
  s.state = state;
  s.told = flowing(s);
  emit("meet.captions_sub", { state, label: s.channel.label, id: s.channel.id, sub: s.sub, lang: s.told, asks: s.asks, ...extra });
}

function send(s: Subscription, bytes: Uint8Array<ArrayBuffer>): void {
  if (s.channel.readyState !== "open") return;
  nativeSend.call(s.channel, bytes);
  count(s.channel, "out");
  sample(s.channel, "out", bytes, true);
}

function ask(s: Subscription): void {
  s.timer = null;
  if (s.meetOn || s.channel.readyState !== "open" || s.asks >= MAX_ASKS) return;
  s.asked = nextRequestId++;
  s.askedAt = Date.now();
  s.asks++;
  s.live = false;
  s.lang = lang();
  send(s, captionsOnRequest(s.asked, s.lang));
  setState(s, "asked");
}

function askSoon(s: Subscription, delayMs: number): void {
  if (s.timer !== null) clearTimeout(s.timer);
  s.timer = setTimeout(() => safe(() => ask(s)), delayMs);
}

// Meet acknowledges every caption it receives, CC on or off (measured 2026-09-23), so nothing is acked here.
function onFrame(s: Subscription | undefined, frame: CaptionsFrame): void {
  if (s !== undefined && s.asked !== null && frame.responses.includes(s.asked)) {
    s.live = true;
    setState(s, "live");
    if (own !== null && own.pc === s.pc) endOwn(own, "yielded"); // the same captions on both would be counted twice
  }
  for (const c of frame.captions) onCaption(c, "meet");
}

// Meet's "captions" channels: live once a caption arrives, ended when the channel closes or the user switches CC off
// (the stream then stops, and moves to a channel of ours). The same states as a subscription of ours, so coverage and
// the CC keeper treat both alike. Meet subscribes them itself, in its own CC language.
const readOnly = new Map<RTCDataChannel, { sub: number; live: boolean }>();
function onCaptionsChannel(channel: RTCDataChannel, bytes: Uint8Array): void {
  const captions = decodeCaptionsChannel(bytes);
  if (captions.length === 0) return;
  if (own?.channel === channel) {
    own.delivered = true;
    heard(own);
  }
  else if (channel.readyState === "open") {
    let r = readOnly.get(channel);
    if (r === undefined) readOnly.set(channel, (r = { sub: nextSub++, live: false }));
    if (!r.live) {
      r.live = true;
      emit("meet.captions_sub", { state: "live", label: channel.label, id: channel.id, sub: r.sub, lang: meetLang, via: "channel" });
    }
  }
  for (const c of captions) onCaption(c, "v1");
}

// What Meet itself sends on its captions channel: its CC switching on or off, in which language.
function onMeetSend(s: Subscription, bytes: Uint8Array): void {
  const request = readRequest(bytes);
  if (request === null) return;
  if (request.lang !== null) {
    s.meetOn = true;
    followMeetLang(request.lang);
    setState(s, "meet_on");
    return;
  }
  s.meetOn = false;
  s.live = false;
  setState(s, "meet_off");
  askSoon(s, REASK_MS);
}

// News when Meet's CC language changes (the default is assumed until Meet says otherwise).
function followMeetLang(next: string): void {
  if (next !== (meetLang ?? fallback)) emit("meet.captions_lang", { lang: next });
  meetLang = next;
}

function watchdog(): void {
  const now = Date.now();
  for (const [channel, s] of subscriptions) {
    if (channel.readyState === "closed" || channel.readyState === "closing") {
      subscriptions.delete(channel);
      if (s.timer !== null) clearTimeout(s.timer);
      setState(s, "ended");
      continue;
    }
    if (!s.meetOn && !s.live && s.timer === null && channel.readyState === "open") {
      if (s.asked === null || now - s.askedAt > ANSWER_MS) {
        if (s.asked !== null) setState(s, "no_answer");
        ask(s);
      }
    }
  }
  safe(() => reconcile(now));
  if (own !== null) watchOwn(own, now);
  else subscribe(); // a subscription that could not be made yet (media-session not open, captions_v2 gone quiet)
}

// Meet's CC button as the page shows it right now, null when it cannot be found. The relay reads the same button, but
// its word arrives by message, after whatever Meet sent meanwhile.
function ccOnScreen(): boolean | null {
  try {
    return captionControl(document)?.on ?? null;
  } catch {
    return null;
  }
}

// Meet subscribed its own captions, and the relay never said CC went off again, but the button shows it off, read twice
// in a row while the page is visible (a hidden page may not redraw it): the relay missed it (a quick toggle from the
// keyboard, or a request Meet sent without CC on), so it counts as off. Otherwise ours would wait for the rest of the
// call.
function reconcile(now: number): void {
  if (!meetAsked || cycling || now - meetAskedAt < OWN.reconcileMs || document.visibilityState !== "visible" || ccOnScreen() !== false) {
    offReads = 0;
    return;
  }
  offReads += 1;
  if (offReads < 2) return;
  offReads = 0;
  shown = false;
  captionsOff();
}

/**
 * The language the user chose for the call (a code from LANGUAGES), or null for the service's default again. A channel
 * we asked in another language is asked again at once; while the user's own CC is on, Meet's request stands.
 */
export function setCallLanguage(code: string | null): void {
  chosen = code === null ? null : captionsLanguage(code);
  reask();
}

/**
 * The service's default call language (a code from LANGUAGES): what captions are asked in while nobody chose a language
 * for the call. An unlisted code changes nothing.
 */
export function setDefaultLanguage(code: string): void {
  if (callLanguage(code) === null) return;
  fallback = captionsLanguage(code);
  reask();
}

// A channel we asked in another language than the one in force now is asked again at once.
function reask(): void {
  for (const s of subscriptions.values()) {
    if (s.meetOn || s.asked === null || s.lang === lang() || s.channel.readyState !== "open") continue;
    askSoon(s, 0);
  }
  if (own !== null && own.asked !== null && own.lang !== lang()) askOwn(own);
}

/** Meet's main connection for the call the page is in: a new one is a new call (or Meet reconnected). Null before any. */
export function mainConnection(): RTCPeerConnection | null {
  return mainPc;
}

/**
 * The relay's record/pause choice for this page. Our own subscription stands only while recording: ended on a pause,
 * made again when the recording resumes.
 */
export function setRecording(on: boolean): void {
  if (recording === on) return;
  recording = on;
  if (!on) {
    if (own !== null) endOwn(own, "paused");
  } else {
    tellUntold();
    subscribe();
  }
}

/**
 * Whether Meet's CC button is on, as the relay reads it. On, Meet's own channel takes the stream and the user sees the
 * captions; off, the stream stops, so ours subscribes again.
 */
export function setCaptionsShown(on: boolean): void {
  // An "off" the relay read before CC went on again is stale: the keeper's click right after its reading, or the user's,
  // made Meet subscribe before the message arrived. The button as it is now wins.
  if (!on && ccOnScreen() === true) return;
  // The same state again is no news, except "off" while Meet's own subscription is still taken for standing (the
  // relay missed a quick on-off, and tells the button's state again after the user's click).
  if (shown === on && !(on === false && meetAsked)) return;
  shown = on;
  if (on) {
    if (own !== null) endOwn(own, "yielded");
    return;
  }
  captionsOff();
}

// Meet's CC is off: its channels fall silent (their coverage ends here, and comes back with their next caption), and
// ours subscribes again.
function captionsOff(): void {
  meetAsked = false;
  offReads = 0;
  for (const [channel, r] of readOnly) {
    if (!r.live) continue;
    r.live = false;
    emitEnd({ state: "ended", label: channel.label, id: channel.id, sub: r.sub, lang: meetLang, via: "channel" });
  }
  setTimeout(() => safe(subscribe), REASK_MS);
}

/**
 * The relay heard someone else talk for a while and not one caption came, while captions should flow: dead for a
 * reason not known yet. Meet's CC on is blinked; ours is made again on a fresh channel, or takes the stream back.
 */
export function captionsStalled(): void {
  if (cycling) return;
  const onScreen = ccOnScreen();
  if (onScreen === true) {
    cycleCaptions();
    return;
  }
  if (own !== null) {
    endOwn(own, "stalled");
    subscribe();
    return;
  }
  // Meet's own subscription stands and there is no button to blink (Meet moved CC into a menu, or redrew it): ours
  // takes the stream back, the names matter more than Meet's empty CC.
  if (onScreen === null) shown = null;
  else shown = false;
  captionsOff();
}

// Meet's CC switched on over a subscription of ours gets nothing, and the stream stops for ours too: the server leaves
// Meet's new channel empty, and no request of ours, sent just before Meet's or after it, moves the stream (measured
// 2026-09-28 on three calls and in test meetings, in the language of ours; on 2026-09-29 also with only the first,
// other-language half of our pair sent before Meet's). Switched off and on again, Meet's CC subscribes anew and its
// channel gets the captions, as users found by hand; so it is done here, once, with a click on the button each way
// (the user sees CC blink), and ours is not made again meanwhile. A click the user makes in between wins: the button
// is only clicked when it still shows what it did.
function cycleCaptions(): void {
  cycling = true;
  // Told as it goes (the relay holds its CC keeper and does not take these flips for the user's), and kept with the call.
  emit("meet.cc_cycle", { step: "planned" });
  const click = (on: boolean): boolean => {
    const cc = captionControl(document);
    if (cc === null || cc.on !== on) return false;
    cc.el.click();
    return true;
  };
  setTimeout(() => {
    let off = false;
    try {
      off = click(true);
    } catch {
      // no button to click: nothing more to do
    }
    emit("meet.cc_cycle", { step: off ? "off" : "skipped" });
    if (!off) {
      cycling = false;
      return;
    }
    setTimeout(() => {
      let on = false;
      try {
        on = click(false);
      } catch {
        // gone meanwhile
      }
      emit("meet.cc_cycle", { step: on ? "on" : "left_off" });
      // Meet's request for the CC switched back on, and the relay's reading of the button, come a beat later: until
      // then the relay's "off" from the gap must not open ours.
      setTimeout(() => { cycling = false; }, OWN.cycleGapMs);
    }, OWN.cycleGapMs);
  }, OWN.cycleMs);
}

// ---- our own subscription of the "captions" channel ---------------------------------------------------------------

// Meet created a channel on a connection it opened: its media-session, a join on the main connection, or captions_v2.
function onCreated(pc: RTCPeerConnection, channel: RTCDataChannel): void {
  const c = connections.get(pc);
  if (c === undefined) return;
  if (channel.label === SESSION_LABEL) c.session = channel;
  else if (MAIN_LABELS.has(channel.label) && !c.main) {
    c.main = true;
    c.mainAt = Date.now();
    mainPc = pc;
    if (own !== null && own.pc !== pc) endOwn(own, "ended"); // Meet reconnected: the new connection takes over
    // A new call (or Meet reconnected): Meet subscribes again on this connection if its CC is still on, and where it
    // subscribed already (CC restored on at join, before this channel), subscribe() finds the button on.
    meetAsked = false;
    setTimeout(() => safe(subscribe), OWN.openMs);
  }
}

// Meet's own captions_v2 subscription on the connection delivers (the accounts it still serves): ours would only double
// the captions.
const v2Live = (pc: RTCPeerConnection): boolean => [...subscriptions.values()].some((s) => s.pc === pc && (s.live || s.meetOn));

function subscribe(): void {
  if (cycling) return;
  const pc = mainPc;
  const c = pc === null ? undefined : connections.get(pc);
  // CC off: as the relay reads the button, else as long as Meet has not subscribed its own (off is how a call starts).
  if (pc === null || c === undefined || own !== null || recording !== true || shown === true || meetAsked) return;
  if (!c.main || Date.now() - c.mainAt < OWN.openMs || c.misses >= OWN.maxMisses) return;
  if (c.session === null || c.session.readyState !== "open") return; // tried again by the watchdog
  if (v2Live(pc)) return; // Meet's captions_v2 serves the names (accounts where it still works)
  if (pc.connectionState === "closed" || pc.signalingState === "closed") return;
  // The button as the page shows it: on, Meet's own channel has the stream (CC restored on at join, or a stale "off"
  // from the relay). Not drawn yet while the relay has not read it either: it is waited for a little.
  const onScreen = ccOnScreen();
  if (onScreen === true) return;
  if (onScreen === null && shown === null && Date.now() - c.mainAt < OWN.settleMs) return;
  const channel = c.native.call(pc, V1_LABEL, { ordered: true }); // as Meet opens its own
  const o: Own = {
    pc, channel, sub: nextSub++, asked: null, askedAt: Date.now(), lang: null, live: false, delivered: false, heardAt: Date.now(), state: "", told: null,
  };
  own = o;
  watchChannel(channel, "own");
  const start = () => safe(() => { if (own === o) askOwn(o); });
  if (channel.readyState === "open") start();
  else channel.addEventListener("open", start, { once: true });
}

// The subscription on Meet's media-session channel, as Meet sends it, with an id of ours.
function askOwn(o: Own): void {
  const session = connections.get(o.pc)?.session;
  if (session == null || session.readyState !== "open") return;
  o.asked = nextRequestId++;
  o.askedAt = Date.now();
  o.lang = lang();
  sendSubscription(session, o.asked, o.lang, () => own === o);
  if (!o.live) setOwnState(o, "asked");
  else if (o.told !== o.lang) setOwnState(o, "live"); // asked again in another language: the state names it
}

// While a subscription stands the server ignores the same language asked again, and keeps sending to the channel it
// sends to (measured 2026-09-28: Meet's CC switched on in the language of ours left Meet's new channel empty). So a
// subscription of ours always goes out as a change: first in another language, then in its own, `bumpMs` apart; `id`
// is the second one's. The second is dropped when `still` says it is no longer wanted or anything else was asked on
// the channel meanwhile (Meet's own, which then applies by itself).
function sendSubscription(session: RTCDataChannel, id: number, language: string, still: () => boolean): void {
  const send = (requestId: number, l: string) => {
    if (session.readyState !== "open") return null;
    const bytes = captionConfigRequest(requestId, l);
    nativeSend.call(session, bytes);
    count(session, "out");
    sample(session, "out", bytes, true);
    const entry = { lang: l, ours: true };
    lastConfig.set(session, entry);
    return entry;
  };
  const first = send(nextRequestId++, language === "en-US" ? "ru-RU" : "en-US");
  setTimeout(() => safe(() => { if (first !== null && lastConfig.get(session) === first && still()) send(id, language); }), OWN.bumpMs);
}

function setOwnState(o: Own, state: string): void {
  if (o.state === state && o.told === o.lang) return;
  o.state = state;
  o.told = o.lang;
  emit("meet.captions_sub", { state, label: V1_LABEL, id: o.channel.id, sub: o.sub, lang: o.lang, via: "own" });
}

// The server answered our request, or a caption came on our channel. Only a caption proves the subscription works:
// an answer alone does not clear the misses (a server may answer and still turn the channel away).
function heard(o: Own): void {
  o.heardAt = Date.now();
  const c = connections.get(o.pc);
  if (c !== undefined && o.delivered) c.misses = 0;
  if (o.live) return;
  o.live = true;
  setOwnState(o, "live");
}

// `state`: why, as the subscription's last state (anything but live ends its coverage).
function endOwn(o: Own, state: string): void {
  if (own === o) own = null;
  o.live = false;
  setOwnState(o, state);
  // The relay drops what comes while paused: the service hears of this one when the recording resumes.
  if (state === "paused") untold.push({ state, label: V1_LABEL, id: o.channel.id, sub: o.sub, lang: o.lang, via: "own" });
  try {
    o.channel.close();
  } catch {
    // already closed
  }
}

// Unanswered, a subscription is made again on a fresh channel, a few times, then given up on that connection (the
// relay's CC keeper takes over). A long silence asks again on the same channel, in case something switched it off.
// While the connection is down nothing can answer, so nothing is counted until it is back.
function watchOwn(o: Own, now: number): void {
  if (o.channel.readyState === "closed" || o.channel.readyState === "closing") {
    // Closed from the other side: before any caption came, that counts as a refusal, so a server that turns our
    // channels away runs out of tries instead of being asked every tick.
    const c = connections.get(o.pc);
    if (c !== undefined && !o.delivered) c.misses += 1;
    endOwn(o, c !== undefined && c.misses >= OWN.maxMisses ? "gave_up" : "ended");
    subscribe();
    return;
  }
  const link = o.pc.connectionState;
  if (link !== undefined && link !== "connected") {
    o.askedAt = now;
    o.heardAt = now;
    return;
  }
  if (o.asked === null) return; // not open yet
  if (!o.live) {
    if (now - o.askedAt <= OWN.answerMs) return;
    const c = connections.get(o.pc);
    if (c !== undefined) c.misses += 1;
    endOwn(o, c !== undefined && c.misses >= OWN.maxMisses ? "gave_up" : "no_answer");
    subscribe();
    return;
  }
  if (now - o.heardAt > OWN.quietMs) {
    o.heardAt = now;
    askOwn(o);
  }
}

function emitChat(messages: ChatMessage[], self: boolean): void {
  const items = messages.map((m) => ({
    i: m.id, d: m.device, x: m.text, t: m.at,
    ...(m.name !== null ? { n: m.name } : {}), ...(m.private ? { p: 1 as const } : {}), ...(self ? { self: 1 as const } : {}),
  }));
  if (items.length > 0) emit("meet.chat", { items });
}

// Other people's chat messages come in whole-frame gzip collections frames (measured 2026-10-15); roster frames and
// the rest decode to nothing.
async function onChatCollections(bytes: Uint8Array): Promise<void> {
  if (!isGzip(bytes)) return;
  emitChat(decodeCollectionsChat(await gunzip(bytes)), false);
}

// The server's answer to the user's own message on meet_messages (plain {1: body} or {2: gzip(body)}); what the user
// sends goes out on the same channel and is not read.
async function onChatAnswer(bytes: Uint8Array): Promise<void> {
  const z = compressedBody(bytes);
  const body = z !== null ? await gunzip(z) : plainBody(bytes);
  if (body !== null) emitChat(decodeMessagesChat(body), true);
}

// An answer on media-session to our request: the subscription stands even before anyone speaks.
async function onSession(bytes: Uint8Array): Promise<void> {
  const o = own;
  if (o === null || o.asked === null || o.live) return;
  const z = compressedBody(bytes);
  const body = z !== null ? await gunzip(z) : plainBody(bytes);
  if (body !== null && sessionAnswers(body).includes(o.asked) && own === o) heard(o);
}

// ---- Meet's channels ----------------------------------------------------------------------------------------------

function watchChannel(channel: RTCDataChannel, origin: string, pc: RTCPeerConnection | null = null): void {
  if (watchedChannels.has(channel)) return;
  watchedChannels.add(channel);
  traffic.set(channel, { in: 0, out: 0 });
  emit("dc.open", { label: channel.label, id: channel.id, origin, negotiated: channel.negotiated, ordered: channel.ordered });
  const label = channel.label;
  const isCaptions = CAPTIONS_LABEL.test(label);
  channel.addEventListener("message", (event: MessageEvent) => {
    count(channel, "in");
    void (async () => {
      const bytes = await bytesOf(event.data);
      if (bytes === null) return;
      sample(channel, "in", bytes);
      if (label === "collections") {
        // Both readers see every frame: the roster, and the chat message some frames carry.
        await onCollections(bytes).catch(() => undefined);
        return onChatCollections(bytes);
      }
      if (label === "meet_messages") return onChatAnswer(bytes);
      if (label === SESSION_LABEL) return onSession(bytes);
      if (!isCaptions) return;
      if (label === V1_LABEL) return onCaptionsChannel(channel, bytes);
      const z = compressedBody(bytes);
      onFrame(subscriptions.get(channel), z === null ? decodeCaptions(bytes) : decodeCaptionsBody(await gunzip(z)));
    })().catch(() => undefined);
  });
  channel.addEventListener("close", () => {
    const t = traffic.get(channel);
    // Message counts only, never payloads: whether a captions channel ever carried anything.
    emit("dc.close", { label, id: channel.id, ...(isCaptions && t !== undefined ? { in: t.in, out: t.out } : {}) });
    const r = readOnly.get(channel);
    if (r?.live) emitEnd({ state: "ended", label, id: channel.id, sub: r.sub, lang: meetLang, via: "channel" });
    readOnly.delete(channel);
  });
  // Only Meet's own channel: it is created negotiated; other extensions open theirs in-band.
  if (isCaptions && label !== V1_LABEL && origin === "local" && channel.negotiated) {
    const s: Subscription = {
      channel, pc, meetOn: false, asked: null, askedAt: 0, asks: 0, timer: null, live: false, lang: null, told: null, state: "", sub: nextSub++,
    };
    subscriptions.set(channel, s);
    const start = () => safe(() => askSoon(s, FIRST_ASK_MS));
    if (channel.readyState === "open") start();
    else channel.addEventListener("open", start, { once: true });
  }
}

export function watchPeerConnection(pc: RTCPeerConnection): void {
  if (watchedPcs.has(pc)) return;
  watchedPcs.add(pc);
  pc.addEventListener("datachannel", (event: RTCDataChannelEvent) => safe(() => watchChannel(event.channel, "remote")));
  const native = pc.createDataChannel;
  connections.set(pc, { native, main: false, mainAt: 0, session: null, misses: 0 });
  Object.defineProperty(pc, "createDataChannel", {
    configurable: true,
    writable: true,
    value: function (this: RTCPeerConnection, ...args: Parameters<RTCPeerConnection["createDataChannel"]>) {
      const channel = native.apply(this, args);
      safe(() => watchChannel(channel, "local", pc));
      safe(() => onCreated(pc, channel));
      return channel;
    },
  });
}

// `watchMs`: how often subscriptions are looked after (tests shorten it).
export function installMeetChannels(emitEvent: Emit, watchMs = WATCH_MS): void {
  emit = emitEvent;
  RTCDataChannel.prototype.send = function (this: RTCDataChannel, data: unknown) {
    safe(() => {
      if (!watchedChannels.has(this)) return;
      count(this, "out");
      const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : null;
      if (bytes === null) return;
      sample(this, "out", bytes);
      if (this.label === SESSION_LABEL) {
        const cc = readCaptionConfig(bytes); // Meet's CC switched on, in this language: its channel takes the stream
        if (cc === null) return;
        followMeetLang(cc);
        meetAsked = true;
        meetAskedAt = Date.now();
        const last = lastConfig.get(this);
        lastConfig.set(this, { lang: cc, ours: false });
        if (own !== null) endOwn(own, "yielded");
        if (last?.ours === true && !cycling) cycleCaptions();
        return;
      }
      const s = subscriptions.get(this);
      if (s !== undefined) onMeetSend(s, bytes);
    });
    return nativeSend.call(this, data as ArrayBufferView<ArrayBuffer>);
  } as typeof RTCDataChannel.prototype.send;
  setInterval(() => safe(flush), FLUSH_MS);
  setInterval(() => safe(watchdog), watchMs);
}
