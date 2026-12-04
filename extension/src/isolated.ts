// Isolated-world relay between the page realm (audio, no chrome.* API) and the worker (network, no DOM).
//
// The relay owns the MessageChannel: it keeps the receiving end and hands the page realm only the sending end, in a
// hello signed with the build secret. A page script that sees the hello can at most inject messages, never read the
// audio. Each batch is acknowledged back to the page realm only after the worker delivered it, so the page realm
// can replay whatever an extension update interrupted. In the top frame the relay also watches Meet's DOM for the
// call lifecycle, the roster and the live captions, judges whether the call is really being captured (health.ts),
// drives the toolbar badge, and answers the popup: what this tab is doing, record or pause, the user's title and
// language for the call.

import {
  DEFAULT_LANGUAGE, DEFAULT_LANGUAGE_KEY, MAIN_HELLO, callLanguage, callTitle, framedOutsideMeet, isAllZero, isPageMessage, linkProof, userCcOffHolds, type BadgeControl, type BadgeState, type CaptureHealth,
  type CaptureProblem, type DeliveryReply, type PageEvent, type PageMessage, type PcmBatch, type TabState, type ToPage,
  type ToRelay,
} from "./shared";
import { HealthTracker, STALL, type Speaker } from "./health";
import { watchNames, type NameEvent } from "./names/names-watch";
import { meetingCode, type CaptionSelectors } from "./names/meet-dom";

declare const __GMC_LINK_SECRET__: string;

const top = window === window.top;
// Meet framed by another site: nothing is recorded in this frame (see framedOutsideMeet).
const elsewhere = framedOutsideMeet(top, (location as Location & { ancestorOrigins?: ArrayLike<string> }).ancestorOrigins);
let port: MessagePort | null = null;
let page: string | null = null;
let dead = false;
const retry = new Map<number, PageMessage>();
const RETRY_LIMIT = 900; // the page realm keeps its own copy; this only bounds our retry loop
const names: PageEvent[] = [];
const NAMES_LIMIT = 5000;
const timers: ReturnType<typeof setInterval>[] = [];
const inFlight = new Set<number>();
let stopNames: (() => void) | null = null;
let serviceOk = true; // the last delivery to the worker succeeded (or none was tried yet)
const health = new HealthTracker();

function shutdown(): void {
  dead = true;
  stopNames?.();
  for (const timer of timers) clearInterval(timer);
  retry.clear();
  names.length = 0;
  port?.close();
}

function alive(): boolean {
  if (dead) return false;
  if (!chrome.runtime?.id) {
    shutdown(); // orphaned by an extension update; a freshly injected relay takes over
    return false;
  }
  return true;
}

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const native = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return native.call(bytes);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// Runtime messaging is JSON: PCM travels as base64, and exact silence as its length alone. The byte check also
// compacts the silence of a page realm older than the compact form, which still sends the zeros.
function pcmWire({ pcm, zero, ...rest }: PcmBatch): Record<string, unknown> {
  return zero === true || isAllZero(pcm) ? { ...rest, zero: true } : { ...rest, pcm64: toBase64(pcm) };
}

async function deliver(message: PageMessage): Promise<boolean> {
  if (!alive()) return false;
  const wire = message.type === "pcm" ? pcmWire(message) : message;
  let reply: DeliveryReply | undefined;
  try {
    reply = (await chrome.runtime.sendMessage(wire)) as DeliveryReply | undefined;
  } catch (error) {
    if (String(error).includes("Extension context invalidated")) shutdown();
  }
  serviceOk = reply?.ok === true;
  health.delivery(serviceOk, reply?.error);
  return serviceOk;
}

async function forward(id: number, message: PageMessage): Promise<void> {
  if (inFlight.has(id)) return; // the page realm re-offers stale messages; one delivery attempt at a time
  inFlight.add(id);
  const ok = await deliver(message).finally(() => inFlight.delete(id));
  if (ok) {
    retry.delete(id);
    port?.postMessage({ ack: id } satisfies ToPage);
  } else if (!dead) {
    retry.set(id, message);
    if (retry.size > RETRY_LIMIT) retry.delete(retry.keys().next().value!);
  }
}

// ---- recording gate ------------------------------------------------------------------------------------------------
//
// Whether this tab records is decided before the page realm is greeted, so until then it keeps everything buffered.
// The setting (chrome.storage.local.autoCapture, written by the popup) applies to pages opened after it changed; the
// popup's record/pause switches one tab. While paused, whatever the page realm sends is acknowledged and dropped (it
// must not pile up there either) and none of our own names events are queued; both are still read to keep the tab
// state current. Messages already waiting in `retry` were captured while recording and are still delivered.

let autoCapture = true;
let recording = true;
let recordingFrom = Date.now(); // when recording was last switched on: the relay's start when it began recording
let resumedAt = 0; // the user's last (re)start; a batch that ended before it was captured while paused

const batchEnd = (m: PageMessage): number => (m.type === "pcm" ? m.t0 + (m.samples / m.sampleRate) * 1000 : Infinity);

function onPage(event: MessageEvent<ToRelay>, candidate: MessagePort): void {
  const data = event.data;
  if (typeof data !== "object" || data === null) return;
  if ("welcome" in data) {
    if (port !== null || typeof data.welcome !== "string") return;
    port = candidate;
    page = data.welcome;
    health.pageConnected();
    for (const other of offered) if (other !== candidate) other.close();
    // The page realm remembers the user's choice for this page across extension updates; it wins over the setting.
    if (!elsewhere && typeof data.recording === "boolean" && data.recording !== recording) {
      recording = data.recording;
      recordingFrom = Date.now();
      if (!recording) names.length = 0; // queued before the choice was known, and nothing was delivered yet
    }
    // The decision in force is handed to the page realm, which keeps it for the next relay: a relay injected after an
    // extension update must continue this call as it was, not re-apply a setting that changed since the page opened.
    // So is the language chosen for its meeting: forgotten, the popup would show the default and a rejoin would leave
    // the language behind. One chosen here already (in the few seconds without a page realm) wins.
    const handed = callLanguage(data.language?.language);
    if (chosen === null && handed !== null) {
      chosen = { code: typeof data.language?.meeting === "string" ? data.language.meeting : null, language: handed };
      if (recording && chosen.code === currentCode()) queue("call.language", { language: handed });
    }
    candidate.postMessage({ recording } satisfies ToPage);
    if (ccShown !== null) candidate.postMessage({ cc: ccShown } satisfies ToPage);
    // So is the user's own CC off in this call (see userCcOff); what this relay saw itself meanwhile wins.
    if (userCcKnown) candidate.postMessage({ ccOff: userCcOff } satisfies ToPage);
    else if (typeof data.ccOff === "string") userCcOff = data.ccOff;
    candidate.postMessage({ zero: 1 } satisfies ToPage); // after the decision: a page realm reads that first
    // And the language in force for the meeting on screen, which may differ from the one the page realm kept, and the
    // service's default for when there is none.
    candidate.postMessage({ language: languageFor(currentCode()), meeting: currentCode() } satisfies ToPage);
    if (defaultKnown) candidate.postMessage({ defaultLanguage } satisfies ToPage);
    // A relay injected mid-call (the extension reloaded) knows nothing of the subscriptions already live: without them
    // the CC keeper would switch CC on 20 s later. The page realm repeats what it knows (states it sent before arrive
    // again marked `resent`, which the service takes as the same).
    candidate.postMessage({ resend: 1 } satisfies ToPage);
    void flushNames();
    syncBadge();
    return;
  }
  // Only the page realm that welcomed us, and only well-formed messages for its own page id, are forwarded.
  if (candidate !== port || !("message" in data) || typeof data.id !== "number") return;
  if (!isPageMessage(data.message) || data.message.page !== page) return;
  observe(data.message);
  // Batches keep coming when a hidden tab's timers are throttled: they carry the badge's heartbeat too.
  if (data.message.type === "pcm") syncBadge(true);
  if (!recording || batchEnd(data.message) < resumedAt) {
    port.postMessage({ ack: data.id } satisfies ToPage);
    return;
  }
  void forward(data.id, data.message);
}

// The page realm may not be listening yet (both run at document_start in no guaranteed order), and a transferred
// port cannot be sent twice, so each attempt offers a fresh channel. Twenty seconds is plenty; after that the page
// realm is not there (the tab was open before the extension was installed) and nothing is posted any more.
const offered: MessagePort[] = [];
let attempts = 0;
async function hello(): Promise<void> {
  if (port !== null || dead || attempts++ >= 40) return;
  const channel = new MessageChannel();
  const mine = channel.port1;
  offered.push(mine);
  mine.onmessage = (event: MessageEvent<ToRelay>) => onPage(event, mine);
  const nonce = crypto.randomUUID();
  const proof = await linkProof(crypto.subtle.digest.bind(crypto.subtle), __GMC_LINK_SECRET__, nonce);
  // An about:blank frame reports location.origin "null" but inherits its parent's origin (window.origin), which is what
  // postMessage checks; a frame with a truly opaque origin can only be addressed with "*", still only this window.
  const target = window.origin !== "null" ? window.origin : "*";
  window.postMessage({ [MAIN_HELLO]: { nonce, proof } }, target, [channel.port2]);
}

timers.push(setInterval(() => {
  if (!alive()) return;
  port?.postMessage({ ping: 1 } satisfies ToPage);
  for (const [id, message] of [...retry].slice(0, 30)) void forward(id, message);
  void flushNames();
  syncBadge();
  checkStall();
}, 1000));

// ---- call lifecycle, roster and captions (top frame only) --------------------------------------------------------

// Speakers are named from Meet's captions without its CC button: the page realm (meet-channels.ts) subscribes them on a
// "captions" channel of its own while the user's CC is off, and reads Meet's channel while it is on. Only when no
// subscription has been live for a while into the call (the server does not serve ours, or Meet changed the protocol)
// does the watcher turn CC on and read the captions from Meet's channel and the screen instead.
const FALLBACK_AFTER_MS = 20_000;
const liveSubs = new Set<string>(); // label#id#sub of every subscription whose last state was live
// Meet's CC button as the watcher last read it: the page realm subscribes captions of its own while it is off.
let ccShown: boolean | null = null;
let ownPending = false;
let channelLive = false;
let notLiveSince = Date.now();
let joinedAt = 0;
let ccHeldUntil = 0; // the page realm is blinking Meet's CC (meet.cc_cycle): the keeper waits, the flips are not the user's
// Since when captions are expected to flow: Meet's CC shown on, or our own subscription live (see checkStall).
let ccOnSince = 0;
let ownLiveSince = 0;
let ownYieldedAt = 0; // ours gave way to Meet's own subscription: captions should flow on Meet's channel from then
let stalledAt = 0;
let stalls = 0;
// The meeting in which the user switched Meet's CC off themselves, until they switch it on again or the call ends. The
// page realm keeps it for the next relay: one injected mid-call (the extension reloaded) must not switch CC back on
// against it once the fallback is due. Known: this relay saw the user's choice, or the call end, itself.
let userCcOff: string | null = null;
let userCcKnown = false;

function setUserCcOff(code: string | null): void {
  userCcKnown = true;
  if (code === userCcOff) return;
  userCcOff = code;
  port?.postMessage({ ccOff: code } satisfies ToPage);
}

type Joined = Extract<NameEvent, { type: "call.joined" }>;
type Roster = Extract<NameEvent, { type: "roster" }> & { self?: string }; // self: the user's own device, when known
let inCall = false;
let lastJoined: Joined | null = null;
let lastRoster: Roster | null = null;
let override: { title: string; code: string | null } | null = null; // the user's title, for one meeting code
let chosen: { language: string; code: string | null } | null = null; // the user's language, for one meeting code

// Participants for the popup, from Meet's `collections` channel. A device id names its meeting space
// (spaces/<space>/devices/<n>), so a second meeting in the same tab never mixes in the first one's people.
const devices = new Map<string, { name: string; state: number | null }>();
let space: string | null = null;
const spaceOf = (device: string): string | null => /^spaces\/([^/]+)\//u.exec(device)?.[1] ?? null;

// What the page realm says, read whether or not it is forwarded.
function observe(message: PageMessage): void {
  if (message.type === "pcm") {
    if (top) health.batch(message.kind, message.t0, message.samples, message.sampleRate, message.rms, message.share === true);
    return;
  }
  const data = message.data;
  if (message.name === "meet.captions") {
    if (top) health.captions(data.items, message.t);
  } else if (message.name === "meet.cc_cycle") {
    ccHeldUntil = Date.now() + 7000;
  } else if (message.name === "transport.evicted") {
    health.evicted(data.batches);
  } else if (message.name === "meet.captions_sub") {
    // Per subscription: one ending (a screen share's, ours giving way) must not hide another that is still live.
    const key = `${String(data.label)}#${String(data.id)}#${String(data.sub)}`;
    if (data.state === "live" || data.state === "meet_on") liveSubs.add(key);
    else liveSubs.delete(key);
    if (channelLive && liveSubs.size === 0) notLiveSince = Date.now();
    channelLive = liveSubs.size > 0;
    // The page realm's own subscription is being made: no CC click meanwhile (it would take the stream back to Meet).
    if (data.via === "own") {
      ownPending = data.state === "asked";
      ownLiveSince = data.state === "live" ? ownLiveSince || Date.now() : 0;
      if (data.state === "yielded") ownYieldedAt = Date.now();
      else if (data.state === "live" || data.state === "asked") ownYieldedAt = 0;
    }
  } else if (message.name === "meet.device" && typeof data.d === "string" && typeof data.name === "string" && data.name.trim()) {
    devices.set(data.d, { name: data.name.trim(), state: typeof data.state === "number" ? data.state : null });
    space = spaceOf(data.d) ?? space;
  }
}

// The safety net for a reason not known yet (Meet changes its channels without notice): someone else clearly talking
// and not one caption for a while, while captions should flow (Meet's CC on, or ours live). The page realm blinks CC, or
// makes ours again on a fresh channel; at most once every five minutes and three times a call.
function checkStall(): void {
  if (!top || port === null || !recording || !inCall || stalls >= STALL.max) return;
  // Meet's CC as the relay reads it, else ours live, else ours having given way to Meet's (a CC the relay cannot read).
  const since = ccShown === true ? ccOnSince : ownLiveSince > 0 ? ownLiveSince : ownYieldedAt;
  if (since === 0) return;
  const from = Math.max(since, joinedAt, recordingFrom, stalledAt === 0 ? 0 : stalledAt + STALL.repeatMs - STALL.windowMs);
  if (!health.captionsStalled(from, STALL.windowMs, STALL.voicedMs)) return;
  stalledAt = Date.now();
  stalls += 1;
  queue("captions.stalled", { cc: ccShown === true, n: stalls });
  port.postMessage({ stalled: 1 } satisfies ToPage);
}

function captionsPolicy(): "always" | "never" {
  // Without a page realm (the extension installed mid-call) nothing in this tab is recorded or named: CC is the user's.
  if (port === null || !recording || channelLive || ownPending || joinedAt === 0) return "never";
  // From the latest of these: a resumed recording gives a newly opened subscription the same time to go live.
  return Date.now() - Math.max(notLiveSince, joinedAt, recordingFrom) > FALLBACK_AFTER_MS ? "always" : "never";
}

let flushing = false;
async function flushNames(): Promise<void> {
  if (page === null || flushing) return; // single flight: concurrent runs would deliver the head twice
  flushing = true;
  try {
    while (names.length > 0 && !dead) {
      const next = names[0]!;
      next.page = page;
      if (!(await deliver(next))) return;
      names.shift();
    }
  } finally {
    flushing = false;
  }
}

// Queued regardless of the gate: callers decide (a stop announces itself before the gate closes behind it).
function queue(name: string, data: Record<string, unknown>, t = Date.now()): void {
  names.push({ type: "event", page: page ?? "", t: Math.round(t), name, data });
  if (names.length > NAMES_LIMIT) names.shift();
  if (names.length === 1) void flushNames();
}

const currentCode = (): string | null => (inCall && lastJoined !== null ? lastJoined.code : meetingCode(location.pathname));
const titleFor = (code: string | null): string | null => (override !== null && override.code === code ? override.title : null);
const languageFor = (code: string | null): string | null => (chosen !== null && chosen.code === code ? chosen.language : null);

// The service's default call language (config `language`), which the worker keeps in storage from /v2/status: what the
// popup shows for a meeting nobody chose a language for, and what the page realm asks Meet's captions in then. The
// service transcribes such a call in its own default, so this only has to follow it; DEFAULT_LANGUAGE stands in until
// the worker has read it once.
let defaultLanguage: string = DEFAULT_LANGUAGE;
let defaultKnown = false;
function setDefaultLanguage(value: unknown): void {
  const language = callLanguage(value);
  if (language === null || (defaultKnown && language === defaultLanguage)) return;
  defaultLanguage = language;
  defaultKnown = true;
  port?.postMessage({ defaultLanguage } satisfies ToPage);
}

function onName(e: NameEvent): void {
  if (e.type === "call.joined") {
    joinedAt = Date.now();
    inCall = true;
    health.newCall();
    stalls = 0;
    stalledAt = 0;
    lastJoined = e;
    if (override !== null && override.code !== e.code) override = null; // another meeting in the same tab
    if (chosen !== null && chosen.code !== e.code) {
      chosen = null;
      port?.postMessage({ language: null, meeting: e.code } satisfies ToPage);
    }
  } else if (e.type === "call.ended") {
    inCall = false;
    setUserCcOff(null);
  } else if (e.type === "roster") lastRoster = e;
  if (e.type === "call.joined" || e.type === "call.ended") syncBadge();
  if (!recording) return;
  queue(e.type, e as unknown as Record<string, unknown>, e.t);
  // A rejoin can continue on the service as a new part, which starts from this join: it takes the user's title too.
  const title = e.type === "call.joined" ? titleFor(e.code) : null;
  if (title !== null) queue("call.title", { title });
  // Every join states the language in force, null for none: a choice made for another meeting in this tab must not
  // reach this one through the page's events.
  if (e.type === "call.joined") queue("call.language", { language: languageFor(e.code) });
}

// ---- the popup (top frame only) ----------------------------------------------------------------------------------

// Meet's own name for the meeting, from the tab title (at the join while in the call, which is what the service
// uses too); a bare meeting code or "Meet" is no name.
function meetTitle(code: string | null): string | null {
  if (code === null) return null;
  const raw = inCall && lastJoined !== null ? lastJoined.title : document.title;
  const title = raw.replace(/^Meet\s*[–-]\s*/u, "").trim();
  return title === "" || title === "Meet" || title === code ? null : title;
}

// Deduped by name, self excluded: by the user's name, and by the user's own device where the tiles tell it (a guest
// page has no name for the user, and Meet's channel does not list the local device anyway). A device in Meet's
// channel is present in the states seen for people in the call (1, 3; 6 is gone); someone whose tile is on screen is
// present too, which also covers people whose channel entry could not be read.
function participants(): TabState["participants"] {
  const self = lastJoined?.selfName ?? null;
  const selfDevice = lastRoster?.self;
  const tiles = new Set(inCall ? lastRoster?.names ?? [] : []);
  const out = new Map<string, boolean>();
  for (const [device, d] of devices) {
    if (spaceOf(device) !== space || d.name === self || device === selfDevice) continue;
    out.set(d.name, (out.get(d.name) ?? false) || d.state === 1 || d.state === 3 || tiles.has(d.name));
  }
  for (const [device, name] of Object.entries(inCall ? lastRoster?.devices ?? {} : {})) {
    if (name !== self && device !== selfDevice) out.set(name, true);
  }
  return [...out].map(([name, present]) => ({ name, present }));
}

// ---- capture health and the toolbar badge (top frame only) ---------------------------------------------------------

// Who a caption device is, for telling the user's own captions from other people's.
function speaker(device: string): Speaker {
  const selfDevice = lastRoster?.self;
  if (device === selfDevice) return "self";
  const name = devices.get(device)?.name ?? lastRoster?.devices?.[device] ?? null;
  if (name === null) return "unknown";
  const self = lastJoined?.selfName ?? null;
  if (self !== null) return name === self ? "self" : "remote";
  return selfDevice !== undefined ? "remote" : "unknown";
}

function currentHealth(): CaptureHealth {
  return health.state({
    helloGaveUp: port === null && attempts > 40,
    inCall,
    joinedAt: inCall ? joinedAt : 0,
    recording,
    recordingFrom,
    speaker,
  });
}

// REC only while a call is recorded and healthy, "!" while it is recorded with a problem, nothing in the lobby, after
// Leave or while paused. Repeated every 5 s while shown: the worker clears a badge nobody repeats (a closed tab).
const BADGE_HEARTBEAT_MS = 5000;
let badgeShown: BadgeState = "off";
let badgeProblem: CaptureProblem | null = null;
let badgeSentAt = 0;
function syncBadge(heartbeatOnly = false): void {
  if (!top || dead) return;
  const now = Date.now();
  if (heartbeatOnly && (badgeShown === "off" || now - badgeSentAt < BADGE_HEARTBEAT_MS)) return;
  const { problem } = currentHealth();
  const state: BadgeState = !recording || !health.callActive(inCall) ? "off" : problem === null ? "rec" : "warn";
  const shown = state === "warn" ? problem : null;
  if (state === badgeShown && shown === badgeProblem && (state === "off" || now - badgeSentAt < BADGE_HEARTBEAT_MS)) return;
  badgeShown = state;
  badgeProblem = shown;
  badgeSentAt = now;
  const message: BadgeControl = { control: "badge", state, problem: shown, call: `${page ?? "none"}:${lastJoined?.t ?? 0}`, at: now };
  void chrome.runtime.sendMessage(message).catch(() => undefined);
}

function tabState(): TabState {
  const code = currentCode();
  const joined = inCall && lastJoined !== null ? lastJoined.t : null;
  return {
    phase: joined !== null ? "in_call" : code !== null ? "lobby" : "idle",
    code,
    title: titleFor(code) ?? meetTitle(code),
    language: languageFor(code) ?? defaultLanguage,
    languageChosen: languageFor(code) !== null,
    joinedAt: joined,
    recording,
    recordingSince: recording ? Math.max(recordingFrom, joined ?? 0) : null,
    participants: participants(),
    autoCapture,
    service: serviceOk ? "ok" : "failing",
    health: currentHealth(),
  };
}

function setRecording(on: boolean): void {
  if (on === recording) return;
  if (!on) {
    queue("capture.stopped", { reason: "user" });
    recording = false;
  } else {
    recording = true;
    recordingFrom = resumedAt = Date.now();
    // Everything said so far was dropped: the service is told the call is on and who is in it, from now, and the page
    // realm repeats the devices and caption subscriptions it knows.
    if (inCall && lastJoined !== null) {
      queue("call.joined", { ...lastJoined, t: resumedAt, resumed: true }, resumedAt);
      if (lastRoster !== null) queue("roster", { ...lastRoster, t: resumedAt }, resumedAt);
    }
    const title = titleFor(currentCode());
    if (title !== null) queue("call.title", { title });
    queue("call.language", { language: languageFor(currentCode()) });
    port?.postMessage({ resend: 1 } satisfies ToPage);
  }
  port?.postMessage({ recording: on } satisfies ToPage);
  void chrome.runtime.sendMessage({ control: "frames.record", on }).catch(() => undefined); // this tab's other frames
  syncBadge();
}

function setTitle(value: unknown): void {
  const title = callTitle(value);
  if (title === null) return;
  override = { title, code: currentCode() };
  if (recording) queue("call.title", { title });
}

// The whole call is transcribed in the language chosen last; Meet's captions follow it right away, paused or not.
function setLanguage(value: unknown): void {
  const language = callLanguage(value);
  const code = currentCode();
  if (language === null || language === languageFor(code)) return;
  chosen = { language, code };
  if (recording) queue("call.language", { language });
  port?.postMessage({ language, meeting: code } satisfies ToPage);
}

// ---- start -------------------------------------------------------------------------------------------------------

const ready = chrome.storage.local.get(["autoCapture", "learnedCaptions", DEFAULT_LANGUAGE_KEY]).catch(() => ({} as Record<string, unknown>)).then((stored) => {
  setDefaultLanguage(stored[DEFAULT_LANGUAGE_KEY]);
  autoCapture = stored.autoCapture !== false;
  recording = autoCapture && !elsewhere;
  recordingFrom = Date.now();
  if (dead) return;
  timers.push(setInterval(() => void hello(), 500));
  void hello();
  if (!top) return;
  stopNames = watchNames({
    win: window,
    emit: onName,
    configuredSelfName: null, // the service knows the user's display name
    captionsPolicy,
    learned: (stored.learnedCaptions as CaptionSelectors | undefined) ?? null,
    saveLearned: (selectors) => void chrome.storage.local.set({ learnedCaptions: selectors }).catch(() => undefined),
    shown: (on) => {
      // CC just went off: Meet's channel stopped, and ours gets the same time to go live as at a join before the keeper
      // would switch CC on again.
      if (ccShown === true && !on) notLiveSince = Date.now();
      if (on && ccShown !== true) ccOnSince = Date.now();
      ccShown = on;
      port?.postMessage({ cc: on } satisfies ToPage);
    },
    heldUntil: () => ccHeldUntil,
    userCc: (on) => { if (inCall && lastJoined !== null) setUserCcOff(on ? null : lastJoined.code); },
    userOffKept: () => userCcOffHolds(userCcOff, lastJoined?.code),
  });
});

// A new default from the worker (the user changed the service's `language`) applies to this tab at once. The first
// storage read above may lose a race with the change; the change carries the value, so either way the last one wins.
chrome.storage.onChanged?.addListener((changes, area) => {
  if (dead || area !== "local" || !(DEFAULT_LANGUAGE_KEY in changes)) return;
  void ready.then(() => { if (!dead) setDefaultLanguage(changes[DEFAULT_LANGUAGE_KEY]?.newValue); });
});

// Only the top frame answers the popup. Other frames follow its record/pause choice, relayed by the worker.
chrome.runtime.onMessage.addListener((message: unknown, sender, reply) => {
  if (sender.id !== chrome.runtime.id || typeof message !== "object" || message === null || dead) return false;
  const m = message as Record<string, unknown>;
  if (!top) {
    if (m.frames === "record" && typeof m.on === "boolean" && !elsewhere) {
      const on = m.on;
      void ready.then(() => {
        if (on === recording) return;
        recording = on;
        if (on) recordingFrom = resumedAt = Date.now();
        port?.postMessage({ recording: on } satisfies ToPage);
      });
    }
    return false;
  }
  if (typeof m.ui !== "string" || !m.ui.startsWith("tab.")) return false;
  void ready.then(() => {
    if (m.ui === "tab.record" && typeof m.on === "boolean") setRecording(m.on);
    else if (m.ui === "tab.title") setTitle(m.title);
    else if (m.ui === "tab.language") setLanguage(m.language);
    reply(tabState());
  });
  return true; // answered once the setting is loaded
});
