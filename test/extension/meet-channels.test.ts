// Meet's "captions" channel through the page-realm watcher: its captions come out as meet.captions items, and it counts
// as a live subscription (for coverage and the CC keeper) from its first caption until it closes. The requests we send
// on Meet's captions_v2 channel: in the call's language, with Meet's own CC requests standing while CC is on. And our
// own subscription of the "captions" channel on media-session while the user's CC is off. Fake WebRTC classes stand
// in for the browser's (the channel's send records what goes on the wire); the messages are ones captured in test
// meetings on 2026-09-25 and 2026-09-28.
import { expect, test } from "bun:test";
import { gzipSync } from "node:zlib";
import { Window } from "happy-dom";
import { captionConfigRequest, captionsOnRequest, readCaptionConfig, readRequest } from "../../extension/src/meet-proto";

const wire: { channel: FakeChannel; request: { id: number; lang: string | null } | null; bytes: string }[] = [];
class FakeChannel extends EventTarget {
  readyState = "open";
  negotiated = false;
  ordered = true;
  constructor(readonly label: string, readonly id: number) { super(); }
  send(data: Uint8Array): void { wire.push({ channel: this, request: readRequest(data), bytes: Buffer.from(data).toString("hex") }); }
  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.dispatchEvent(new Event("close"));
  }
}
let nextChannelId = 6; // unique across connections, so events tell every channel apart
class FakePeerConnection extends EventTarget {
  connectionState = "connected";
  signalingState = "stable";
  createDataChannel(label: string, options: { negotiated?: boolean; id?: number; ordered?: boolean } = {}): FakeChannel {
    const channel = new FakeChannel(label, options.id ?? nextChannelId++);
    channel.negotiated = options.negotiated ?? false;
    channel.ordered = options.ordered ?? true;
    return channel;
  }
}
(globalThis as any).RTCDataChannel = FakeChannel;
(globalThis as any).__GMC_SAMPLE_CODES__ = ""; // a build-time constant in the extension bundle
(globalThis as any).location ??= { pathname: "/abc-defg-hij" };

const { OWN, captionsStalled, installMeetChannels, resendChannelState, setCallLanguage, setCaptionsShown, setDefaultLanguage, setRecording, watchPeerConnection } =
  await import("../../extension/src/meet-channels");
const events: { name: string; data: Record<string, any> }[] = [];
installMeetChannels((name, data) => { events.push({ name, data }); }, 50);

const b64 = (s: string) => Buffer.from(s, "base64");
const arrayBuffer = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
const PARTIAL = b64("ClcKH3NwYWNlcy9BQjEyM0MtZDRfRUYvZGV2aWNlcy8xMzUQARgBMg7QodC/0LDRgdC40LHQvkAKUApiDAijjdnVBhDzvoXsAWoLCKSN2dUGEOTSw2aAAQE=");
const FINAL = b64("CoIBCh9zcGFjZXMvQUIxMjNDLWQ0X0VGL2RldmljZXMvMTM1EAEYJyABMjbQodC/0LDRgdC40LHQviwg0JDQvdC90LAg0KMg0LzQtdC90Y8g0LLQvtC/0YDQvtGBINC/0L5AClAKYgwIo43Z1QYQ876F7AFqDAimjdnVBhC1sLfPAYABAQ==");
const until = async (fn: () => boolean, ms = 3000) => { for (const end = Date.now() + ms; Date.now() < end && !fn();) await Bun.sleep(20); };

test("captions on Meet's captions channel become meet.captions items, and the channel counts as live until it closes", async () => {
  const pc = new FakePeerConnection();
  watchPeerConnection(pc as unknown as RTCPeerConnection);
  const channel = pc.createDataChannel("captions");
  expect(events.find((e) => e.name === "dc.open")?.data).toMatchObject({ label: "captions", origin: "local" });

  channel.dispatchEvent(new MessageEvent("message", { data: arrayBuffer(PARTIAL) }));
  channel.dispatchEvent(new MessageEvent("message", { data: arrayBuffer(FINAL) }));
  await until(() => events.some((e) => e.name === "meet.captions"));

  const live = events.filter((e) => e.name === "meet.captions_sub");
  expect(live).toHaveLength(1); // once per channel, not per caption
  expect(live[0]!.data).toMatchObject({ state: "live", label: "captions", id: 6, via: "channel" });
  expect(live[0]!.data.lang).toBeNull(); // Meet subscribed it itself; its CC language is not known yet
  const items = events.filter((e) => e.name === "meet.captions").flatMap((e) => e.data.items);
  expect(items.map((i: any) => [i.d, i.u, i.v, i.x, i.f ?? 0])).toEqual([
    ["spaces/AB123C-d4_EF/devices/135", 1, 1, "Спасибо", 0],
    ["spaces/AB123C-d4_EF/devices/135", 1, 39, "Спасибо, Анна У меня вопрос по", 1],
  ]);
  // Captured a day before this test runs: too far from now to trust the message's own time, so timed on arrival, on the
  // page's clock, and not tagged as Meet's.
  expect(items.every((i: any) => Math.abs(Date.now() - i.t) < 10_000 && i.o === undefined)).toBe(true);

  channel.readyState = "closed";
  channel.dispatchEvent(new Event("close"));
  expect(events.filter((e) => e.name === "meet.captions_sub").at(-1)!.data).toMatchObject({ state: "ended", label: "captions", id: 6 });
});

test("a message on the captions channel that holds no caption does not make it live", async () => {
  const pc = new FakePeerConnection();
  watchPeerConnection(pc as unknown as RTCPeerConnection);
  const channel = pc.createDataChannel("captions");
  const before = events.filter((e) => e.name === "meet.captions_sub").length;
  channel.dispatchEvent(new MessageEvent("message", { data: new Uint8Array([0x0a, 0x00]).buffer }));
  await Bun.sleep(50);
  expect(events.filter((e) => e.name === "meet.captions_sub").length).toBe(before);
});

// ---- the call's language on Meet's captions_v2 channel ------------------------------------------------------------

let v2: FakeChannel;
const ours = () => wire.filter((w) => w.channel === v2 && w.request !== null && w.request.id > 1_000_000).map((w) => w.request!.lang);
const waitFor = async <T>(fn: () => T | false, ms = 5000): Promise<T> => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) { const v = fn(); if (v) return v; }
  throw new Error("timed out");
};

// Meet's captions-off request: {1: {2: {1: id, 2: {1: <empty>}}}}.
function captionsOffRequest(id: number): Uint8Array {
  const request = [0x08, id, 0x12, 0x02, 0x0a, 0x00];
  return new Uint8Array([0x0a, request.length + 2, 0x12, request.length, ...request]);
}

test("captions are asked for in Russian until another language is chosen", async () => {
  // Meet's own captions_v2 channel, the way Meet opens it: negotiated, from the page's side of the connection.
  const pc = new FakePeerConnection();
  watchPeerConnection(pc as unknown as RTCPeerConnection);
  v2 = pc.createDataChannel("captions_v2", { negotiated: true, id: 125 });
  expect(readRequest(captionsOffRequest(3))).toEqual({ id: 3, lang: null });
  expect(await waitFor(() => ours().length === 1 && ours())).toEqual(["ru-RU"]);
});

test("with nothing chosen, the service's default call language is asked for instead of Russian", async () => {
  setDefaultLanguage("en");
  expect(await waitFor(() => ours().length === 2 && ours())).toEqual(["ru-RU", "en-US"]);
  setDefaultLanguage("en"); // the same default again changes nothing
  setDefaultLanguage("de"); // and neither does a language the extension does not offer
  await Bun.sleep(100);
  expect(ours().length).toBe(2);
  setDefaultLanguage("ru");
  expect(await waitFor(() => ours().length === 3 && ours())).toEqual(["ru-RU", "en-US", "ru-RU"]);
});

test("choosing English asks again at once, in English", async () => {
  setCallLanguage("en");
  expect(await waitFor(() => ours().length === 4 && ours())).toEqual(["ru-RU", "en-US", "ru-RU", "en-US"]);
  setCallLanguage("en"); // the same choice again changes nothing
  // Nor does the default: the user's choice outranks it.
  setDefaultLanguage("en");
  setDefaultLanguage("ru");
  await Bun.sleep(100);
  expect(ours().length).toBe(4);
});

const v2States = () => events.filter((e) => e.name === "meet.captions_sub" && e.data.label === "captions_v2");

test("while the user's own CC is on, Meet's request stands; once it is off, captions are asked for in the chosen language", async () => {
  v2.send(captionsOnRequest(4, "ru-RU")); // the user switches CC on, in Russian
  // Captions now flow in Meet's language, and the state says so; Russian is what was assumed, so it is no news.
  expect(v2States().at(-1)!.data).toMatchObject({ state: "meet_on", lang: "ru-RU" });
  expect(events.some((e) => e.name === "meet.captions_lang")).toBe(false);
  setCallLanguage("ru");
  setCallLanguage("en");
  await Bun.sleep(100);
  expect(ours().length).toBe(4);
  v2.send(captionsOffRequest(5)); // and off again
  expect(await waitFor(() => ours().length === 5 && ours().slice(3))).toEqual(["en-US", "en-US"]);
});

test("a cleared choice goes back to the service's default call language", async () => {
  setCallLanguage(null);
  expect(await waitFor(() => ours().length === 6 && ours().slice(3))).toEqual(["en-US", "en-US", "ru-RU"]);
  expect(v2States().at(-1)!.data).toMatchObject({ state: "asked", lang: "ru-RU" });
});

test("a change of Meet's own CC language is reported once, with the state naming the language captions flow in", async () => {
  v2.send(captionsOnRequest(6, "en-US"));
  expect(events.filter((e) => e.name === "meet.captions_lang").map((e) => e.data.lang)).toEqual(["en-US"]);
  expect(v2States().at(-1)!.data).toMatchObject({ state: "meet_on", lang: "en-US" });
  v2.send(captionsOnRequest(7, "en-US"));
  expect(events.filter((e) => e.name === "meet.captions_lang").length).toBe(1);
});

test("Meet's captions channel reports Meet's own CC language as last seen, whatever was chosen", async () => {
  setCallLanguage("ru");
  const pc = new FakePeerConnection();
  watchPeerConnection(pc as unknown as RTCPeerConnection);
  const before = events.length;
  const channel = pc.createDataChannel("captions");
  channel.dispatchEvent(new MessageEvent("message", { data: arrayBuffer(PARTIAL) }));
  const live = await waitFor(() => events.slice(before).find((e) => e.name === "meet.captions_sub" && e.data.label === "captions") ?? false);
  expect(live.data).toMatchObject({ state: "live", via: "channel", lang: "en-US" });
  expect(wire.some((w) => w.channel === channel)).toBe(false); // never asked on: Meet subscribes it itself
});

// ---- our own subscription of the "captions" channel, while the user's CC is off ---------------------------------
// Meet's side is played from messages captured on 2026-09-28 and built the same way; the waits are shortened.

OWN.openMs = 10;
OWN.answerMs = 300;
OWN.quietMs = 60_000; // no asking again in a silence, except in the test about it
OWN.bumpMs = 20;
OWN.cycleMs = 20;
OWN.cycleGapMs = 60;
OWN.settleMs = 100;

// Meet's CC button, as the page shows it: a click flips it. `ccClicks` is the state each click left.
(globalThis as any).CSS ??= { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`) };
const page = new Window({ url: "https://meet.google.com/abc-defg-hij" });
(globalThis as any).document = page.document;
page.document.body.innerHTML = `<div role="toolbar"><button aria-label="Turn on captions"><i aria-hidden="true">closed_caption_off</i></button></div>`;
const ccButton = page.document.querySelector("button")!;
const ccClicks: boolean[] = [];
const setCc = (on: boolean) => {
  ccButton.querySelector("i")!.textContent = on ? "closed_caption" : "closed_caption_off";
  ccButton.setAttribute("aria-label", on ? "Turn off captions" : "Turn on captions");
};
ccButton.addEventListener("click", () => {
  const on = ccButton.querySelector("i")!.textContent === "closed_caption_off";
  setCc(on);
  ccClicks.push(on);
});

function varint(n: number): number[] {
  const out: number[] = [];
  for (; n >= 0x80; n = Math.floor(n / 0x80)) out.push((n % 0x80) | 0x80);
  out.push(n);
  return out;
}
const f = (n: number, v: number | number[] | string): number[] => {
  if (typeof v === "number") return [...varint(n * 8), ...varint(v)];
  const b = typeof v === "string" ? [...Buffer.from(v)] : v;
  return [...varint(n * 8 + 2), ...varint(b.length), ...b];
};
// The server's answer to a media-session request, compressed as it comes: {2: gzip({1: {1: id, 4: state}})}.
const answer = (id: number) => arrayBuffer(Buffer.from(f(2, [...gzipSync(Buffer.from(f(1, [...f(1, id), ...f(4, f(1, 4))])))])));
// A revision on a "captions" channel, dated now: {1: {1: device, 2: utterance, 3: revision, 6: text, 13: {1: s}}}.
let utterance = 100;
const caption = (device: string, text = "да") =>
  arrayBuffer(Buffer.from(f(1, [...f(1, device), ...f(2, ++utterance), ...f(3, 1), ...f(6, text), ...f(13, f(1, Math.floor(Date.now() / 1000)))])));

class MeetConnection extends FakePeerConnection {
  readonly channels: FakeChannel[] = [];
  readonly session: FakeChannel;
  constructor() {
    super();
    watchPeerConnection(this as unknown as RTCPeerConnection);
    this.session = this.createDataChannel("media-session", { negotiated: true, id: 143 }); // from the lobby on
  }
  override createDataChannel(label: string, options: { negotiated?: boolean; id?: number; ordered?: boolean } = {}): FakeChannel {
    const channel = super.createDataChannel(label, options);
    if (!channel.negotiated) channel.readyState = "connecting"; // in-band: open once the other side agreed
    this.channels.push(channel);
    return channel;
  }
  get ours(): FakeChannel | undefined { return this.channels.filter((c) => c.label === "captions" && !meets.has(c)).at(-1); }
  meetsCaptions(lang = "en-US"): FakeChannel { // the user switched CC on: Meet subscribes and opens a channel of its own
    this.session.send(captionConfigRequest(this.requests++, lang));
    const channel = this.createDataChannel("captions");
    meets.add(channel);
    open(channel);
    return channel;
  }
  private requests = 2;
}
const meets = new WeakSet<FakeChannel>(); // channels Meet opened, not ours
const joined = (pc: MeetConnection) => pc.createDataChannel("meet_messages", { negotiated: true, id: 137 });
const open = (channel: FakeChannel) => { channel.readyState = "open"; channel.dispatchEvent(new Event("open")); };
const receive = (channel: FakeChannel, data: ArrayBufferLike) => channel.dispatchEvent(new MessageEvent("message", { data }));
const subscriptionsSent = (pc: MeetConnection) =>
  wire.filter((w) => w.channel === pc.session).map((w) => ({ lang: readCaptionConfig(Buffer.from(w.bytes, "hex")), bytes: w.bytes }))
    .filter((w) => w.lang !== null);
const ownStates = (channel: FakeChannel) =>
  events.filter((e) => e.name === "meet.captions_sub" && e.data.via === "own" && e.data.id === channel.id).map((e) => e.data.state);
const itemsFrom = (device: string) => events.filter((e) => e.name === "meet.captions").flatMap((e) => e.data.items).filter((i: any) => i.d === device);
// Ours on a new main connection, opened and answered: live.
// Ours only (Meet's ids are small). Every subscription of ours goes out as a pair, first in another language, then in
// its own (the server ignores the same one again): `subscribed` is the second of each pair.
const ourRequests = (pc: MeetConnection) => subscriptionsSent(pc).filter((w) => ownRequestId(w.bytes) > 1_000_000);
const subscribed = (pc: MeetConnection) => ourRequests(pc).filter((_, i) => i % 2 === 1);

async function liveOwn(): Promise<{ pc: MeetConnection; channel: FakeChannel }> {
  const pc = new MeetConnection();
  joined(pc);
  const channel = await waitFor(() => pc.ours ?? false);
  open(channel);
  const request = await waitFor(() => subscribed(pc).at(-1) ?? false);
  receive(pc.session, answer(ownRequestId(request.bytes)));
  await waitFor(() => ownStates(channel).includes("live"));
  return { pc, channel };
}
// The id of a subscription we sent: {1: {2: {1: id, ...}}}, bytes 0a LL 12 LL 08 <varint id>.
function ownRequestId(hex: string): number {
  const b = Buffer.from(hex, "hex");
  let n = 0, scale = 1;
  for (let i = 5; ; i++) { const x = b[i]!; n += (x & 0x7f) * scale; if ((x & 0x80) === 0) return n; scale *= 128; }
}
let first: { pc: MeetConnection; channel: FakeChannel };

test("a call starts with CC off: ours opens a captions channel once the user joined and subscribes on media-session", async () => {
  setRecording(true); // the relay has not read Meet's CC button yet (or cannot find it)
  const pc = new MeetConnection();
  await Bun.sleep(60);
  expect(pc.ours).toBeUndefined(); // still in the lobby
  joined(pc);
  const channel = await waitFor(() => pc.ours ?? false);
  expect([channel.negotiated, channel.ordered]).toEqual([false, true]); // as Meet opens its own
  expect(events.find((e) => e.name === "dc.open" && e.data.origin === "own")?.data).toMatchObject({ label: "captions", id: channel.id });
  await Bun.sleep(50);
  expect(subscriptionsSent(pc)).toEqual([]); // nothing before the channel opens
  open(channel);
  const [bump, request] = await waitFor(() => subscriptionsSent(pc).length === 2 && subscriptionsSent(pc));
  expect([bump!.lang, request!.lang]).toEqual(["en-US", "ru-RU"]); // changed, then its own: never ignored as the same
  expect(ownRequestId(request!.bytes)).toBeGreaterThan(1_000_000);
  expect(ownStates(channel)).toEqual(["asked"]);

  receive(pc.session, answer(ownRequestId(request!.bytes))); // the server answers before anyone speaks
  await waitFor(() => ownStates(channel).includes("live"));
  expect(events.filter((e) => e.name === "meet.captions_sub" && e.data.id === channel.id).at(-1)!.data).toMatchObject({ state: "live", via: "own", lang: "ru-RU" });
  first = { pc, channel };
});

test("captions on our channel become meet.captions items like Meet's, with no second subscription state", async () => {
  receive(first.channel, caption("spaces/own/devices/1", "коллеги"));
  const [item] = await waitFor(() => itemsFrom("spaces/own/devices/1").length > 0 && itemsFrom("spaces/own/devices/1"));
  expect(item).toMatchObject({ s: "meet", x: "коллеги" });
  // Dated by Meet (in whole seconds here), on Meet's clock: tagged, so the service can put it on the page's.
  expect([item.o, item.t % 1000, Math.abs(Date.now() - item.t) < 10_000]).toEqual([1, 0, true]);
  expect(events.filter((e) => e.name === "meet.captions_sub" && e.data.id === first.channel.id && e.data.via !== "own")).toEqual([]);
});

test("the user switching CC on in the language of ours: CC is switched off and on once, then Meet's channel names; off subscribes anew", async () => {
  const { pc, channel } = first;
  const before = events.length;
  const sent = ourRequests(pc).length;
  ccClicks.length = 0;
  setCc(true); // the user's click
  pc.meetsCaptions("ru-RU"); // seen on media-session at once, a beat before the relay reads the button
  expect(ownStates(channel).at(-1)).toBe("yielded");
  expect(channel.readyState).toBe("closed");
  expect(events.slice(before).filter((e) => e.name === "meet.captions_lang").map((e) => e.data)).toEqual([{ lang: "ru-RU" }]); // followed
  // In the language of ours Meet's channel would stay empty: CC goes off and on again, and nothing of ours meanwhile,
  // even with the relay reading the button off in between.
  await waitFor(() => ccClicks.length === 1);
  expect(ccClicks).toEqual([false]);
  setCaptionsShown(false);
  await Bun.sleep(OWN.cycleGapMs + 20);
  expect(ccClicks).toEqual([false, true]);
  const meet = pc.meetsCaptions("ru-RU"); // Meet subscribes anew as CC comes back on
  setCaptionsShown(true);
  await Bun.sleep(OWN.openMs + OWN.cycleMs + OWN.cycleGapMs + 100);
  expect(ccClicks).toEqual([false, true]); // once: Meet's request now follows Meet's own
  expect(pc.ours).toBe(channel);
  expect(ourRequests(pc).length).toBe(sent);
  receive(meet, caption("spaces/own/devices/2")); // the user reads captions; the names still come
  await waitFor(() => itemsFrom("spaces/own/devices/2").length > 0);
  const meetStates = () => events.filter((e) => e.name === "meet.captions_sub" && e.data.id === meet.id).map((e) => e.data.state);
  expect(meetStates()).toEqual(["live"]);

  setCc(false); // the user switches CC off: Meet's channel falls silent
  setCaptionsShown(false);
  expect(meetStates()).toEqual(["live", "ended"]);
  const next = await waitFor(() => (pc.ours !== undefined && pc.ours !== channel ? pc.ours : false));
  const sentBefore = ourRequests(pc).length;
  open(next);
  await waitFor(() => ourRequests(pc).length === sentBefore + 2);
  const request = ourRequests(pc).at(-1)!;
  expect(request.lang).toBe("ru-RU");
  receive(pc.session, answer(ownRequestId(request.bytes)));
  await waitFor(() => ownStates(next).includes("live"));
  first = { pc, channel: next };
});

test("a call language chosen in the popup is asked for again at once, on the same channel", async () => {
  const before = ourRequests(first.pc).length;
  setCallLanguage("en");
  await waitFor(() => ourRequests(first.pc).length === before + 2);
  expect(ourRequests(first.pc).slice(before).map((w) => w.lang)).toEqual(["ru-RU", "en-US"]);
  expect(ownStates(first.channel).at(-1)).toBe("live");
  expect(events.filter((e) => e.name === "meet.captions_sub" && e.data.id === first.channel.id).at(-1)!.data.lang).toBe("en-US");
  setCallLanguage("ru");
  await waitFor(() => ourRequests(first.pc).length === before + 4); // back in Russian, the pair out before the next test
});

test("a long silence asks again on the same channel, in case the subscription was switched off elsewhere", async () => {
  OWN.quietMs = 200;
  try {
    const before = ourRequests(first.pc).length;
    await waitFor(() => ourRequests(first.pc).length >= before + 2, 2000);
    expect(ourRequests(first.pc).slice(before, before + 2).map((w) => w.lang)).toEqual(["en-US", "ru-RU"]); // a pair: never ignored
    expect(first.pc.ours).toBe(first.channel);
    expect(ownStates(first.channel).at(-1)).toBe("live");
  } finally {
    OWN.quietMs = 60_000;
  }
});

test("a pause ends ours; the service hears of it when the recording resumes, and a fresh channel subscribes", async () => {
  const { pc, channel } = first;
  setRecording(false);
  expect(ownStates(channel).at(-1)).toBe("paused");
  expect(channel.readyState).toBe("closed");
  const told = events.length;
  resendChannelState(); // a relay saying hello while still paused (an extension update) would drop it: kept
  expect(events.slice(told).some((e) => e.name === "meet.captions_sub" && e.data.id === channel.id)).toBe(false);
  setRecording(true); // told as the recording resumes
  expect(events.slice(told).find((e) => e.name === "meet.captions_sub" && e.data.id === channel.id)?.data).toMatchObject({ state: "paused", via: "own", resent: 1 });
  const next = await waitFor(() => (pc.ours !== channel ? pc.ours ?? false : false));
  expect(next).not.toBe(channel);
  // Paused again before the new channel opened: nothing is asked for on it.
  setRecording(false);
  const sent = subscriptionsSent(pc).length;
  open(next);
  await Bun.sleep(100);
  expect(subscriptionsSent(pc).length).toBe(sent);
  setRecording(true);
});

test("while the connection is down nothing is counted; once it is back, an unanswered subscription is made again", async () => {
  const pc = new MeetConnection();
  joined(pc);
  const channel = await waitFor(() => pc.ours ?? false);
  pc.connectionState = "disconnected";
  open(channel);
  await Bun.sleep(3 * OWN.answerMs + 200);
  expect(pc.channels.filter((c) => c.label === "captions")).toHaveLength(1);
  expect(ownStates(channel).at(-1)).toBe("asked");
  pc.connectionState = "connected";
  await waitFor(() => ownStates(channel).includes("no_answer"), 3000);
  await waitFor(() => (pc.ours !== channel ? pc.ours ?? false : false));
});

test("an unanswered subscription is made again on fresh channels a few times, then given up on that connection", async () => {
  const pc = new MeetConnection();
  joined(pc);
  for (let i = 0; i < OWN.maxMisses; i++) {
    const channel = await waitFor(() => (pc.ours !== undefined && pc.ours.readyState === "connecting" ? pc.ours : false), 3000);
    open(channel);
    await waitFor(() => ownStates(channel).some((s) => s === "no_answer" || s === "gave_up"), 3000);
  }
  expect(ownStates(pc.ours!).at(-1)).toBe("gave_up");
  await Bun.sleep(OWN.answerMs + 200);
  expect(pc.channels.filter((c) => c.label === "captions")).toHaveLength(OWN.maxMisses);
}, 15_000);

test("a newer main connection (Meet reconnected) takes ours over from the older one", async () => {
  const older = await liveOwn();
  const newer = new MeetConnection();
  joined(newer);
  expect(ownStates(older.channel).at(-1)).toBe("ended");
  expect(older.channel.readyState).toBe("closed");
  const channel = await waitFor(() => newer.ours ?? false);
  open(channel);
  await waitFor(() => subscribed(newer).length === 1);
});

test("a caption on our channel makes it live even when the server's answer is not recognised", async () => {
  const pc = new MeetConnection();
  joined(pc);
  const channel = await waitFor(() => pc.ours ?? false);
  open(channel);
  await waitFor(() => subscribed(pc).length === 1);
  receive(channel, caption("spaces/own/devices/3"));
  await waitFor(() => ownStates(channel).includes("live"));
  await Bun.sleep(2 * OWN.answerMs + 200);
  expect(ownStates(channel).at(-1)).toBe("live");
  expect(pc.channels.filter((c) => c.label === "captions")).toHaveLength(1);
});

test("a channel of ours closed from the other side before any caption counts as refused: tries run out", async () => {
  const pc = new MeetConnection();
  joined(pc);
  for (let i = 0; i < OWN.maxMisses; i++) {
    const channel = await waitFor(() => (pc.ours !== undefined && pc.ours.readyState === "connecting" ? pc.ours : false), 3000);
    open(channel);
    const request = await waitFor(() => subscribed(pc).at(i) ?? false);
    receive(pc.session, answer(ownRequestId(request.bytes))); // answered, then turned away
    channel.close();
    await waitFor(() => ownStates(channel).some((s) => s === "ended" || s === "gave_up"), 3000);
  }
  expect(ownStates(pc.ours!).at(-1)).toBe("gave_up");
  await Bun.sleep(300);
  expect(pc.channels.filter((c) => c.label === "captions")).toHaveLength(OWN.maxMisses);
}, 15_000);

test("Meet's CC switched on in another language over ours is switched off and on once too, and nothing of ours is asked", async () => {
  setCallLanguage(null); // nothing chosen in the popup: the service's default, Russian
  const { pc, channel } = await liveOwn(); // ours in Russian
  const before = ourRequests(pc).length;
  ccClicks.length = 0;
  setCc(true);
  pc.meetsCaptions("en-US");
  expect(ownStates(channel).at(-1)).toBe("yielded");
  await waitFor(() => ccClicks.length === 2);
  expect(ccClicks).toEqual([false, true]);
  pc.meetsCaptions("en-US"); // as CC comes back on: after Meet's own request, no second blink
  setCaptionsShown(true);
  await Bun.sleep(OWN.cycleMs + OWN.cycleGapMs + 100);
  expect(ccClicks).toEqual([false, true]);
  expect(ourRequests(pc).length).toBe(before);
  // The user switches CC off: ours asks in the call's language again, never in the language of Meet's CC.
  setCc(false);
  setCaptionsShown(false);
  const next = await waitFor(() => (pc.ours !== channel ? pc.ours ?? false : false), 3000);
  open(next);
  await waitFor(() => ourRequests(pc).length === before + 2);
  expect(ourRequests(pc).at(-1)!.lang).toBe("ru-RU");
});

test("the relay's \"off\" read just before CC went on again is stale: Meet's channel keeps its coverage, nothing of ours opens", async () => {
  const { pc } = await liveOwn();
  ccClicks.length = 0;
  setCc(true); // the keeper's click, in the same check that read CC off
  const meet = pc.meetsCaptions("ru-RU");
  receive(meet, caption("spaces/own/devices/7"));
  const meetStates = () => events.filter((e) => e.name === "meet.captions_sub" && e.data.id === meet.id).map((e) => e.data.state);
  await waitFor(() => meetStates().includes("live"));
  await waitFor(() => ccClicks.length === 2); // the blink: CC shows on again
  setCaptionsShown(false); // the keeper's reading, arriving late
  expect(meetStates()).toEqual(["live"]);
  await Bun.sleep(600); // past the re-ask after an "off"
  expect(pc.channels.filter((c) => c.label === "captions" && !meets.has(c) && c.readyState !== "closed")).toEqual([]);
  setCc(false);
  setCaptionsShown(false);
});

test("CC restored on at join, subscribed by Meet before the call's channels: nothing of ours while the button shows it", async () => {
  setCc(true);
  const pc = new MeetConnection();
  pc.meetsCaptions("ru-RU"); // Meet's own subscription, sent before meet_messages
  joined(pc);
  await Bun.sleep(OWN.openMs + 300);
  expect(pc.ours).toBeUndefined();
  setCc(false); // the user switches it off
  setCaptionsShown(false);
  await waitFor(() => pc.ours ?? false, 3000);
});

test("Meet's subscription the relay never saw end: the button read off on two ticks brings ours back", async () => {
  const { pc, channel } = await liveOwn();
  OWN.reconcileMs = 100;
  try {
    ccClicks.length = 0;
    pc.meetsCaptions("en-US"); // CC on and off again between two of the relay's reads (the keyboard): it never said
    expect(ownStates(channel).at(-1)).toBe("yielded");
    const next = await waitFor(() => (pc.ours !== channel ? pc.ours ?? false : false), 3000);
    expect(next).not.toBe(channel);
    expect(ccClicks).toEqual([]); // the blink found CC off already: nothing clicked
  } finally {
    OWN.reconcileMs = 2000;
  }
});

test("Meet's channel falling silent during a pause is told when the recording resumes", async () => {
  const { pc } = await liveOwn();
  ccClicks.length = 0;
  setCc(true);
  pc.meetsCaptions("ru-RU");
  await waitFor(() => ccClicks.length === 2);
  const meet = pc.meetsCaptions("ru-RU");
  setCaptionsShown(true);
  receive(meet, caption("spaces/own/devices/8"));
  const meetStates = () => events.filter((e) => e.name === "meet.captions_sub" && e.data.id === meet.id);
  await waitFor(() => meetStates().some((e) => e.data.state === "live"));
  setRecording(false);
  setCc(false);
  setCaptionsShown(false); // while paused: the relay drops this "ended"
  const told = events.length;
  resendChannelState(); // a paused relay's hello: still kept
  expect(meetStates().filter((e) => events.indexOf(e) >= told)).toEqual([]);
  setRecording(true);
  expect(meetStates().filter((e) => events.indexOf(e) >= told).map((e) => e.data)).toEqual([expect.objectContaining({ state: "ended", resent: 1 })]);
});

test("nothing of ours opens while the user's CC is on, where Meet's captions_v2 delivers, or on a screen share's connection", async () => {
  setCaptionsShown(true);
  const withCc = new MeetConnection();
  joined(withCc);
  await Bun.sleep(OWN.openMs + 150);
  expect(withCc.ours).toBeUndefined();
  setCaptionsShown(false);
  await waitFor(() => withCc.ours ?? false); // closed later: ours now

  const withV2 = new MeetConnection();
  const meetsV2 = withV2.createDataChannel("captions_v2", { negotiated: true, id: 125 });
  meetsV2.send(captionsOnRequest(2, "ru-RU")); // Meet's own captions_v2 subscription stands (an account it still serves)
  joined(withV2);
  const share = new MeetConnection(); // a screen share: no meet_messages, no copresent
  share.createDataChannel("coannotations", { negotiated: true, id: 139 });
  await Bun.sleep(OWN.openMs + 150);
  expect([withV2.ours, share.ours]).toEqual([undefined, undefined]);
});

test("where Meet opens captions_v2 but nothing comes on it (the server no longer serves it), ours subscribes anyway", async () => {
  const pc = new MeetConnection();
  pc.createDataChannel("captions_v2", { negotiated: true, id: 125 }); // opened, never answered
  joined(pc);
  const channel = await waitFor(() => pc.ours ?? false, 3000);
  open(channel);
  await waitFor(() => subscribed(pc).length === 1);
});

test("the media-session channel opening late is waited for: ours subscribes once it is open", async () => {
  const pc = new MeetConnection();
  pc.session.readyState = "connecting";
  joined(pc);
  await Bun.sleep(OWN.openMs + 150);
  expect(pc.ours).toBeUndefined();
  pc.session.readyState = "open";
  const channel = await waitFor(() => pc.ours ?? false, 3000);
  open(channel);
  await waitFor(() => subscribed(pc).length === 1);
});

test("the user's CC read as off again clears a subscription of Meet's that was missed going off", async () => {
  const { pc, channel } = await liveOwn();
  setCaptionsShown(false); // the relay's last word was already "off"
  pc.meetsCaptions("en-US"); // CC on (the relay missed it: a quick on-off between two reads)
  expect(ownStates(channel).at(-1)).toBe("yielded");
  await Bun.sleep(OWN.openMs + 100);
  expect(pc.ours).toBe(channel); // nothing of ours while Meet's is taken for standing
  setCaptionsShown(false); // told again after the user's click: CC is off
  const next = await waitFor(() => (pc.ours !== channel ? pc.ours ?? false : false), 3000);
  expect(next).not.toBe(channel);
});

test("a request of Meet's between the two of a pair drops the second: Meet's applies by itself", async () => {
  const { pc } = await liveOwn();
  const before = ourRequests(pc).length;
  setCallLanguage("en"); // a pair goes out: Russian now, English (the id asked for) after bumpMs
  const [first] = ourRequests(pc).slice(before);
  const asked = ownRequestId(first!.bytes) - 1; // the pair's second takes the id before its first's
  pc.meetsCaptions("ru-RU"); // before the second: Meet's CC, in Russian, the language ours asked last
  await Bun.sleep(2 * OWN.bumpMs + OWN.cycleMs + 100);
  expect(ourRequests(pc).some((w) => ownRequestId(w.bytes) === asked)).toBe(false); // the English second was dropped
  expect(ourRequests(pc).slice(before).map((w) => w.lang)).toEqual(["ru-RU"]);
  setCallLanguage("ru");
});

test("captions stalled while ours is live: ours is made again on a fresh channel; with Meet's CC on, CC is blinked", async () => {
  const { pc, channel } = await liveOwn();
  captionsStalled();
  expect(ownStates(channel).at(-1)).toBe("stalled");
  const next = await waitFor(() => (pc.ours !== channel ? pc.ours ?? false : false), 3000);
  open(next);
  await waitFor(() => subscribed(pc).length >= 2);
  ccClicks.length = 0;
  setCc(true);
  pc.meetsCaptions("ru-RU");
  await waitFor(() => ccClicks.length === 2); // the blink for Meet's CC over ours
  setCaptionsShown(true);
  await Bun.sleep(OWN.cycleGapMs + 50);
  ccClicks.length = 0;
  captionsStalled(); // Meet's CC on and still nothing
  await waitFor(() => ccClicks.length === 2);
  expect(ccClicks).toEqual([false, true]);
  setCc(false);
  setCaptionsShown(false);
});

test("captions stalled with Meet's subscription standing and no CC button to blink: ours takes the stream back", async () => {
  const { pc, channel } = await liveOwn();
  const toolbar = ccButton.parentElement!;
  ccButton.remove(); // Meet moved CC into a menu
  try {
    ccClicks.length = 0;
    pc.meetsCaptions("ru-RU"); // the user switched CC on from the menu
    expect(ownStates(channel).at(-1)).toBe("yielded");
    await Bun.sleep(OWN.cycleMs + 50); // the blink finds no button
    captionsStalled();
    const next = await waitFor(() => (pc.ours !== channel ? pc.ours ?? false : false), 3000);
    open(next);
    await waitFor(() => subscribed(pc).length >= 2);
    expect(ccClicks).toEqual([]);
  } finally {
    toolbar.appendChild(ccButton);
  }
});

// ---- the hand-over to Meet's channel, whatever state ours is in ----------------------------------------------------

test("CC switched on during a pause, in the language ours asked last: CC is still switched off and on once", async () => {
  const { pc } = await liveOwn();
  setRecording(false); // ours ends; the server keeps our subscription
  ccClicks.length = 0;
  setCc(true);
  pc.meetsCaptions("ru-RU");
  await waitFor(() => ccClicks.length === 2);
  expect(ccClicks).toEqual([false, true]);
  setRecording(true); // and nothing of ours comes back while Meet's CC is on
  await Bun.sleep(OWN.openMs + 100);
  expect(pc.channels.filter((c) => c.label === "captions" && !meets.has(c) && c.readyState !== "closed")).toEqual([]);
  setCc(false);
  setCaptionsShown(false);
});

test("the relay reading CC on before Meet's request reaches us changes nothing: CC is still switched off and on once", async () => {
  const { pc } = await liveOwn();
  setCaptionsShown(true);
  ccClicks.length = 0;
  setCc(true);
  pc.meetsCaptions("ru-RU");
  await waitFor(() => ccClicks.length === 2);
  expect(ccClicks).toEqual([false, true]);
  setCc(false);
  setCaptionsShown(false);
});

// ---- who is in the call, from Meet's collections channel ----------------------------------------------------------

// A participant entry the way Meet nests it in a collections message ({1: {2: {13: {1: {1: {1: seq}, 2: device}}}}});
// one-byte lengths.
function participantMessage(device: string, name: string) {
  const field = (n: number, payload: Uint8Array | string | number): number[] => {
    if (typeof payload === "number") return [n * 8, payload];
    const b = typeof payload === "string" ? new TextEncoder().encode(payload) : payload;
    return [n * 8 + 2, b.length, ...b];
  };
  const msg = (...parts: number[][]) => new Uint8Array(parts.flat());
  const participant = msg(field(1, msg(field(1, 45))), field(2, msg(field(1, device), field(2, name), field(4, 3))));
  const bytes = msg(field(1, msg(field(2, msg(field(13, msg(field(1, participant))))))));
  return arrayBuffer(Buffer.from(bytes));
}

test("the devices repeated for a new relay or a resumed recording are only those of the meeting the tab is in now", async () => {
  // Meet moves the tab to another meeting without a page load: the page realm keeps what the first one reported.
  const first = new FakePeerConnection();
  watchPeerConnection(first as unknown as RTCPeerConnection);
  const before = first.createDataChannel("collections");
  before.dispatchEvent(new MessageEvent("message", { data: participantMessage("spaces/weekly/devices/7", "Anna Weekly") }));
  await waitFor(() => events.some((e) => e.name === "meet.device" && e.data.d === "spaces/weekly/devices/7"));
  before.close();
  const second = new FakePeerConnection();
  watchPeerConnection(second as unknown as RTCPeerConnection);
  const now = second.createDataChannel("collections");
  now.dispatchEvent(new MessageEvent("message", { data: participantMessage("spaces/design/devices/3", "Boris Design") }));
  await waitFor(() => events.some((e) => e.name === "meet.device" && e.data.d === "spaces/design/devices/3"));
  const told = events.length;
  resendChannelState();
  // Before, the first meeting's people were told again, dated now, and the service counted them in the second one.
  expect(events.slice(told).filter((e) => e.name === "meet.device").map((e) => [e.data.d, e.data.name, e.data.resent]))
    .toEqual([["spaces/design/devices/3", "Boris Design", 1]]);
});

test("other people's chat messages on collections and the user's own on meet_messages become meet.chat items", async () => {
  const pc = new FakePeerConnection();
  watchPeerConnection(pc as unknown as RTCPeerConnection);
  const collections = pc.createDataChannel("collections");
  const messages = pc.createDataChannel("meet_messages");
  const chats = () => events.filter((e) => e.name === "meet.chat");
  const frame = (hex: string) => arrayBuffer(Buffer.from(hex, "hex"));
  const before = chats().length;
  collections.dispatchEvent(new MessageEvent("message", { data: frame("1f8b08000000000002ffe3bacd28748331eb2aa3d225462e260e6da1d38c5cbac50589c9a9c5fa85e5a98e4ecee645c525a52efab9a9c5c589e9405143734b230313232343134320616e2a248f4d794a6a592648d0c4d84c62deed991f269b2871733c3b79f01a9bc08c3f0bacb4b4b9343d527372f215d28af273154a32521532f28b4b74144a528b4b32f3d2159233124b1492130b4a4a8b520d189d8cb8b81df3f212154280d2a94542ca19252505c556fafa3919c67ae9f9f9e939a9a5c5a945c9f97925a979257ac9f9b9fa151e8c012c0040298753de000000") }));
  await until(() => chats().length > before);
  expect(chats().slice(before).flatMap((e) => e.data.items)).toEqual([
    { i: "spaces/qweABC7rstuD/messages/1792042214122175", d: "spaces/qweABC7rstuD/devices/436", x: "Hello from the host, testing chat capture", t: 1792042214122, n: "Anna Tester" },
  ]);
  const mid = chats().length;
  messages.dispatchEvent(new MessageEvent("message", { data: frame("12ce011f8b08000000000002ffe3bac3c8c1a8749d91eb0223976e714162726ab17e6179aaa393b379517149a98b7e6e6a7171623a50d4d0dcd2c8c0c4c8d8c0c0d4d8ccd4dc54481e9bf294d4b24c90a08989a1c4958f0b3f4c3651e2e1d873eae0353681193fdefe67d432e0d2732f4d2d2e51c8482d4ad551c8cd4fce2e2db052c828292928b6d2d74fad48cc2dc849d54bcecfd587c819303a1972718580b480350a29c3d4e66418eba5e7e7a7e7a49616a71625e7e795a4e695807556783006b0683199980200a0b976d4df000000") }));
  await until(() => chats().length > mid);
  expect(chats().slice(mid).flatMap((e) => e.data.items)).toEqual([
    { i: "spaces/qweABC7rstuD/messages/1792042300536575", d: "spaces/qweABC7rstuD/devices/441", x: "Guest here, mockup: https://example.com/mockup", t: 1792042300536, n: "Test Guest", self: 1 },
  ]);
  // The plain answer too.
  const plain = chats().length;
  messages.dispatchEvent(new MessageEvent("message", { data: frame("0ab8010ab501080222b0010aa9010a2d7370616365732f7177654142433772737475442f6d657373616765732f31373932303432333032363035383339121f7370616365732f7177654142433772737475442f646576696365732f34343118d5f1a1f09334220c08becac1d6061098bdf1a0022a090a07f09f918d206f6b300142310a0a54657374204775657374122368747470733a2f2f6c68332e676f6f676c6575736572636f6e74656e742e636f6d2f78480150042a023436") }));
  await until(() => chats().length > plain);
  expect(chats()[plain]!.data.items[0]).toMatchObject({ x: "\u{1F44D} ok", self: 1 });
  // A roster-only collections frame (gzip, as Meet sends the larger ones) and the dcrpc frame emit nothing; nor does
  // anything go out on the channel.
  const settled = chats().length, sent = wire.length;
  collections.dispatchEvent(new MessageEvent("message", { data: arrayBuffer(Buffer.from(gzipSync(Buffer.from(new Uint8Array(participantMessage("spaces/qweABC7rstuD/devices/9", "Roster Only"))))) ) }));
  collections.dispatchEvent(new MessageEvent("message", { data: frame("0a6b08181a670a430a020835122a0a11626f715f64656d6f6131323334353637412215626f715f64656d6f615f4131423243634464454667220272753a0d080110aa03180120012808380110021a1c6162433132654667696a4b6c6d4e6f50515273545575765758595a422a00") }));
  messages.dispatchEvent(new MessageEvent("message", { data: frame("0a6b08181a670a430a020835122a0a11626f715f64656d6f6131323334353637412215626f715f64656d6f615f4131423243634464454667220272753a0d080110aa03180120012808380110021a1c6162433132654667696a4b6c6d4e6f50515273545575765758595a422a00") }));
  await waitFor(() => events.some((e) => e.name === "meet.device" && e.data.d === "spaces/qweABC7rstuD/devices/9"));
  await Bun.sleep(50);
  expect(chats().length).toBe(settled);
  expect(wire.length).toBe(sent);
});
