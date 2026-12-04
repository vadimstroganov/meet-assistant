// A call no stream carried audio in: Meet's companion mode in a meeting room, or "use a phone for audio". The laptop's
// tab plays and captures nothing (at most its lobby preview before the join, or exact silence), while the extension
// still subscribes Meet's captions. processCall end to end on synthetic call directories: such a call ends at its leave
// (or a minute after its last caption) and is published from the caption-only turns, named from the captions' devices;
// a call with any audio goes the usual way.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SR, T0, speechLike, writeStream } from "../../bench/synthetic";
import { processCall, type PipelineResult } from "../../src/recorder/pipeline";
import type { SttResponse } from "../../src/recorder/stt/deepinfra";

// Whole calls through processCall, several per test: a shared CI runner is several times slower than a laptop.
setDefaultTimeout(30_000);

const root = mkdtempSync(join(tmpdir(), "gmc2-no-audio-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PAGE = "no-audio";
const USER = "spaces/s/devices/1", ROOM = "spaces/s/devices/2", ANNA = "spaces/s/devices/3";
type Said = { device: string; from: number; words: string[] };
// Seconds after the join. The room's hardware hears everyone in the room; Anna is remote.
const ROOM_SAYS: Said[] = [
  { device: ROOM, from: 10, words: ["Коллеги,", "давайте", "начинать."] },
  { device: ROOM, from: 30, words: ["Бюджет", "квартала", "утвердили", "вчера."] },
];
const ANNA_SAYS: Said = { device: ANNA, from: 20, words: ["Отчёты", "загружены", "полностью."] };
// With a phone for audio, what the user says is captioned on the user's own device.
const USER_SAYS: Said = { device: USER, from: 40, words: ["Спасибо", "всем", "большое."] };

// A device's captions of one utterance: a partial per word (a word a second, shown 300 ms after it), then the final.
function captions(s: Said, u: number): Record<string, unknown>[] {
  const at = (ms: number) => T0 + s.from * 1000 + ms;
  const items: Record<string, unknown>[] = s.words.map((_, k) => ({ s: "meet", d: s.device, u, v: k + 1, x: s.words.slice(0, k + 1).join(" "), t: at(k * 1000 + 300) }));
  items.push({ s: "meet", d: s.device, u, v: s.words.length + 1, x: s.words.join(" "), f: 1, t: at((s.words.length - 1) * 1000 + 200) });
  return items;
}

interface Variant {
  said?: Said[]; // what the captions carry (default: the room and Anna)
  leaveS?: number | null; // when the user left (seconds after the join), null: no leave
  rosterSelf?: boolean; // the page marked the user's own device
  userDevice?: boolean; // Meet's channel named the user's own device (as the user)
  lobby?: boolean | number; // the microphone's preview before the join, with voice (ending this many seconds after it)
  silence?: boolean; // a self and a source stream of exact silence throughout the call
  voicedAtS?: number; // one batch of the other side's voice at this second: a call with audio
  monday?: boolean | "phone"; // the same tab rejoined three days later with audio (the other side's voice), or without, then left
}

const MONDAY = T0 + 3 * 24 * 3600_000;
const MONDAY_SAYS: Said = { device: ANNA, from: (MONDAY - T0) / 1000 + 20, words: ["Доброе", "утро,", "начинаем."] };

function makeCall(name: string, v: Variant = {}): string {
  const dir = join(root, name);
  mkdirSync(dir);
  if (v.lobby === true) writeStream(dir, PAGE, "self-1", "self", speechLike(18, 120, 6000), T0 - 20_000);
  // Its last batch, from 1 s before the join, straddles it.
  if (typeof v.lobby === "number") writeStream(dir, PAGE, "self-1", "self", speechLike(19 + v.lobby, 120, 6000), T0 - 19_000);
  if (v.silence) {
    writeStream(dir, PAGE, "self-2", "self", new Int16Array(90 * SR), T0, "zero");
    writeStream(dir, PAGE, "source-3", "source", new Int16Array(90 * SR), T0, "zero");
  }
  if (v.voicedAtS !== undefined) writeStream(dir, PAGE, "source-4", "source", speechLike(2, 180, 6000), T0 + v.voicedAtS * 1000);
  if (v.monday === true) writeStream(dir, PAGE, "source-5", "source", speechLike(4, 180, 6000), MONDAY + 5_000);
  const said = v.said ?? [...ROOM_SAYS, ANNA_SAYS];
  const all = said.flatMap((s, n) => captions(s, 10 + n)).sort((a, b) => (a.t as number) - (b.t as number));
  // What was said on Monday reaches the daemon on Monday.
  const [items, later] = [all.filter((i) => (i.t as number) < MONDAY), all.filter((i) => (i.t as number) >= MONDAY)];
  const event = (t: number, name: string, data: Record<string, unknown>) => ({ page: PAGE, t, name, data });
  const leaveS = v.leaveS === undefined ? 60 : v.leaveS;
  const events = [
    event(T0, "call.joined", { code: "abc-defg-hij", title: "Meet – Room sync", selfName: "Vadim Test" }),
    event(T0 + 100, "roster", { names: ["Vadim Test", "Room 5A", "Anna Test"], ...(v.rosterSelf ?? true ? { self: USER } : {}) }),
    event(T0 + 100, "meet.device", { d: ROOM, name: "Room 5A", state: 1 }),
    event(T0 + 100, "meet.device", { d: ANNA, name: "Anna Test", state: 1 }),
    ...(v.userDevice ? [event(T0 + 100, "meet.device", { d: USER, name: "Vadim Test", state: 1 })] : []),
    event(T0 + 200, "meet.captions_sub", { state: "live", label: "captions", id: 125, sub: 1 }),
    ...(items.length > 0 ? [event(T0 + 50_000, "meet.captions", { items })] : []),
    ...(leaveS === null ? [] : [event(T0 + leaveS * 1000, "call.ended", { reason: "user" })]),
    ...(v.monday ? [
      event(MONDAY, "call.joined", { code: "abc-defg-hij", title: "Meet – Room sync", selfName: "Vadim Test" }),
      ...(later.length > 0 ? [event(MONDAY + 50_000, "meet.captions", { items: later })] : []),
      event(MONDAY + 60_000, "call.ended", { reason: "user" }),
    ] : []),
  ];
  writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return dir;
}

const NOTHING: SttResponse = { text: "", language: "ru", segments: [], words: [], requestId: null };

async function run(name: string, v: Variant = {}): Promise<{ result: PipelineResult; sent: number; logs: string[] }> {
  let sent = 0;
  const logs: string[] = [];
  const result = await processCall(makeCall(name, v), {
    apiKey: "", selfName: "Vadim Test", language: "ru", log: (l) => logs.push(l),
    transcribe: async () => { sent++; return NOTHING; },
  });
  return { result, sent, logs };
}

const turnsOf = (r: PipelineResult) => r.transcript!.turns.map((t) => [Math.round(t.startTime), t.speakerName, t.stream, t.via, t.text]);
const ROOM_AND_ANNA = [
  [9, "Room 5A", "captions", "captions", "Коллеги, давайте начинать."],
  [19, "Anna Test", "captions", "captions", "Отчёты загружены полностью."],
  [29, "Room 5A", "captions", "captions", "Бюджет квартала утвердили вчера."],
];

test("Meet's companion mode: the call ends at its leave and is published from the captions, named after their devices", async () => {
  // Before, the lobby's preview (the only audio) ended the call before its join: "empty", "no audio".
  const { result, sent, logs } = await run("companion", { lobby: true });
  expect(result.status).toBe("published");
  expect(turnsOf(result)).toEqual(ROOM_AND_ANNA);
  expect(result.transcript!.speakers.map((s) => s.name)).toEqual(["Vadim Test", "Room 5A", "Anna Test"]);
  expect(result.transcript!.participants.map((p) => p.name)).toEqual(["Vadim Test", "Room 5A", "Anna Test"]);
  expect(result.transcript).toMatchObject({ title: "Room sync", duration: 1, meetingDate: new Date(T0).toISOString(), gaps: [] });
  expect(result.debug).toMatchObject({ callStartMs: T0, callEndMs: T0 + 65_000, callEnd: { by: "leave" }, noAudio: true, channelNotes: [] });
  expect(result.debug.captionOnly).toMatchObject({ turns: 3, devices: { [ROOM]: { kept: 2 }, [ANNA]: { kept: 1 } } });
  // Nothing was read or sent: the lobby's audio is no stream of the call's.
  expect([sent, result.usedStreams, result.noAudio]).toEqual([0, [], true]);
  expect(logs).toContain("no stream carried audio in the call (1 stream(s) in the directory): its transcript is what Meet's captions say");
});

test("the lobby's preview running a moment past the join is still no audio of the call", async () => {
  // Its last batch began before the join (the page reads the microphone in 2 s batches) and ends a second after it.
  // Before, it made the call one with audio, ended with that batch: "empty".
  const { result, sent } = await run("companion-late-preview", { lobby: 1 });
  expect(result.status).toBe("published");
  expect(turnsOf(result)).toEqual(ROOM_AND_ANNA);
  expect(result.debug).toMatchObject({ callEndMs: T0 + 65_000, callEnd: { by: "leave" }, noAudio: true });
  expect([sent, result.usedStreams]).toEqual([0, []]);
});

test("a phone for audio: no stream at all, and the user's own device's captions are the user's words", async () => {
  // Before, Math.max() of no streams ended the call at -Infinity: "empty", "no audio".
  const own = await run("phone", { said: [...ROOM_SAYS, ANNA_SAYS, USER_SAYS], rosterSelf: true });
  expect(own.result.status).toBe("published");
  expect(turnsOf(own.result)).toEqual([...ROOM_AND_ANNA, [39, "Vadim Test", "captions", "captions", "Спасибо всем большое."]]);
  expect(own.result.transcript!.turns.at(-1)!.speakerId).toBe(0);
  // Known only by its name on Meet's channel (a page that did not mark the user's tile): the user's too.
  const named = await run("phone-named", { said: [ANNA_SAYS, USER_SAYS], rosterSelf: false, userDevice: true });
  expect(turnsOf(named.result).map(([, name, , , text]) => [name, text])).toEqual([["Anna Test", "Отчёты загружены полностью."], ["Vadim Test", "Спасибо всем большое."]]);
  expect([own.sent, named.sent]).toEqual([0, 0]);
});

test("without audio, a device nobody could name keeps its words under a label of its own, in the order they first spoke", async () => {
  const STRANGER = "spaces/s/devices/9", GUEST = "spaces/s/devices/8";
  const said = [{ device: GUEST, from: 5, words: ["Добрый", "день", "всем."] }, ANNA_SAYS, { device: STRANGER, from: 30, words: ["Меня", "не", "слышно?"] }, { device: GUEST, from: 45, words: ["Всё", "слышно", "хорошо."] }];
  const { result } = await run("unnamed", { said });
  expect(turnsOf(result).map(([, name, , , text]) => [name, text])).toEqual([
    ["Speaker 1", "Добрый день всем."], ["Anna Test", "Отчёты загружены полностью."], ["Speaker 2", "Меня не слышно?"], ["Speaker 1", "Всё слышно хорошо."],
  ]);
  expect(result.transcript!.participants.map((p) => p.name)).toEqual(["Vadim Test", "Room 5A", "Anna Test"]);
  expect(result.debug.captionOnly).toMatchObject({ devices: { [GUEST]: { name: "Speaker 1", kept: 2 }, [STRANGER]: { name: "Speaker 2", kept: 1 } } });
});

test("without audio, a one-word answer is kept: no real audio is next to it", async () => {
  // Found in review 2026-09-29: the caption-only rule for a word next to real audio (at least two words in a row) also
  // ran here, and every "Нет." or "Да." of the call was dropped.
  const said = [{ device: ROOM, from: 10, words: ["Решаем", "переносить", "релиз?"] }, { device: ANNA, from: 15, words: ["Нет."] }, { device: ROOM, from: 20, words: ["Хорошо,", "оставляем."] }];
  const { result } = await run("one-word", { said });
  expect(turnsOf(result).map(([, name, , , text]) => [name, text])).toEqual([["Room 5A", "Решаем переносить релиз?"], ["Anna Test", "Нет."], ["Room 5A", "Хорошо, оставляем."]]);
  expect(result.debug.captionOnly).toMatchObject({ devices: { [ANNA]: { words: 1, silent: 1, runs: 1, kept: 1 } } });
});

test("streams of exact silence only: the captions are published whether or not the user's own device is known", async () => {
  // Before, without the user's device known no caption text was taken, and the call came out "empty".
  const { result, sent } = await run("silence", { silence: true, rosterSelf: false });
  expect(result.status).toBe("published");
  expect(turnsOf(result)).toEqual(ROOM_AND_ANNA);
  expect(result.debug).toMatchObject({ noAudio: true, callEndMs: T0 + 65_000 });
  expect([sent, result.usedStreams]).toEqual([0, []]);
});

test("with neither audio nor captions the call is still empty, and says why", async () => {
  const { result } = await run("nothing", { said: [] });
  expect(result.status).toBe("empty");
  expect(result.transcript).toBeNull();
  expect(result.debug).toMatchObject({ noAudio: true, reason: "no audio, and no caption words to keep", callEndMs: T0 + 65_000, captionOnly: { turns: 0 } });
});

test("without a leave the call ends a minute after its last caption; a leave the next day does not stretch it", async () => {
  const lastCaption = T0 + 30_000 + 3 * 1000 + 300; // the room's last partial
  const open = await run("no-leave", { leaveS: null });
  expect(open.result.debug).toMatchObject({ callEndMs: lastCaption + 60_000, callEnd: { by: "last_activity" }, noAudio: true });
  expect(turnsOf(open.result)).toEqual(ROOM_AND_ANNA);
  // The lid closed after the meeting and the tab reported the leave on waking: a service awake then would have
  // finished the call for silence ten minutes after its last caption, where it ends here too.
  const woke = await run("left-next-day", { leaveS: 20 * 3600 });
  expect(woke.result.debug).toMatchObject({ callEndMs: lastCaption + 60_000, callEnd: { by: "last_activity" } });
  expect(woke.result.transcript!.duration).toBe(2); // 93 s, not 20 h
  // Left within ten minutes of the last caption: at the leave.
  const late = await run("left-later", { leaveS: 600 });
  expect(late.result.debug).toMatchObject({ callEndMs: T0 + 605_000, callEnd: { by: "leave" } });
});

test("a part cut where the lid closed has audio only if its own stretch has: the meeting after the wake gives it none", async () => {
  // Companion mode on Friday (the microphone's exact silence), the lid closed without a leave, and the same tab rejoined
  // with audio on Monday before the Friday call was finished. Before, Monday's voice made Friday a call with audio: its
  // captions were taken only from the devices of other people, never the user's own words.
  const { result, sent } = await run("friday", { silence: true, leaveS: null, said: [...ROOM_SAYS, ANNA_SAYS, USER_SAYS], monday: true });
  expect(result.status).toBe("published");
  expect(turnsOf(result)).toEqual([...ROOM_AND_ANNA, [39, "Vadim Test", "captions", "captions", "Спасибо всем большое."]]);
  expect(result.debug).toMatchObject({ callEndMs: T0 + 90_000, callEnd: { by: "page_gap", next: { from: MONDAY, byJoin: true } }, noAudio: true });
  expect([sent, result.usedStreams, result.noAudio]).toEqual([0, [], true]);
});

test("the lid closed after a meeting without audio and the tab rejoined days later: the meeting is a part of its own, streams or none", async () => {
  // Found in review 2026-09-29: with a phone for audio both days (no stream at all) no hole could be seen, and Friday's
  // meeting was cut at 12 h, Monday's dated up to 12 h before its join. With audio only on Monday, the hole was measured
  // from Friday's join, and Friday's part ended where it began: "empty".
  const lastCaption = T0 + 30_000 + 3 * 1000 + 300; // the room's last partial
  for (const monday of ["phone", true] as const) {
    const { result, sent, logs } = await run(`friday-${monday}`, { leaveS: null, said: [...ROOM_SAYS, ANNA_SAYS, MONDAY_SAYS], monday });
    const iso = (t: number) => new Date(t).toISOString();
    expect([monday, logs]).toEqual([monday, expect.arrayContaining([`the call ends at ${iso(lastCaption + 60_000)}: no stream sent anything for ${Math.round((MONDAY - lastCaption) / 60_000)} min after ${iso(lastCaption)} (the laptop slept); it goes on as the next part from ${iso(MONDAY)}`])]);
    expect([monday, result.status, turnsOf(result)]).toEqual([monday, "published", ROOM_AND_ANNA]);
    expect([monday, result.debug]).toMatchObject([monday, {
      callEndMs: lastCaption + 60_000, callEnd: { by: "page_gap", next: { at: lastCaption + 60_000, from: MONDAY, byJoin: true } }, noAudio: true,
    }]);
    expect([monday, result.transcript!.duration, sent, result.usedStreams]).toEqual([monday, 2, 0, []]);
  }
});

test("a call with any audio in it goes the usual way: its channels are laid out and transcribed, as before", async () => {
  const { result, sent } = await run("some-audio", { voicedAtS: 5, silence: true });
  expect(sent).toBeGreaterThan(0);
  expect(result.noAudio).toBeUndefined();
  expect(result.debug.noAudio).toBeUndefined();
  expect(result.usedStreams).toEqual(["self-2", "source-4"]);
  // At its leave, as before (its streams run on for half a minute after it).
  expect(result.debug).toMatchObject({ callEndMs: T0 + 65_000, callEnd: { by: "leave" } });
});

test("a call without audio, then another meeting joined in the same tab: that meeting's audio and people are not its", async () => {
  // Companion mode in the first meeting, then Meet moved the tab on to a meeting with audio (parts.ts meetingChange).
  // Judged over the whole directory, the next meeting's voice made the first one a call with audio: its captions were
  // taken only from other people's devices, and it ran on to the next meeting's last voice.
  const B = T0 + 120_000;
  const variant = async (name: string, leaveS: number | null) => {
    const dir = makeCall(name, { lobby: true, leaveS });
    const event = (t: number, n: string, data: Record<string, unknown>) => JSON.stringify({ page: PAGE, t, name: n, data });
    appendFileSync(join(dir, "events.jsonl"), `${[
      event(B - 1_000, "meet.device", { d: "spaces/b/devices/7", name: "Boris Test", state: 1 }),
      event(B, "call.joined", { code: "xyz-abcd-efg", title: "Meet – Design review", selfName: "Vadim Test" }),
      event(B + 500, "roster", { names: ["Vadim Test", "Boris Test"] }),
    ].join("\n")}\n`);
    writeStream(dir, PAGE, "source-6", "source", speechLike(20, 150, 6000), B); // Boris, from the join on
    let sent = 0;
    const result = await processCall(dir, { apiKey: "", selfName: "Vadim Test", language: "ru", transcribe: async () => { sent++; return NOTHING; } });
    return { result, sent };
  };
  const left = await variant("companion-then-other", 60);
  expect([left.result.status, turnsOf(left.result)]).toEqual(["published", ROOM_AND_ANNA]);
  expect(left.result.transcript!.participants.map((p) => p.name)).toEqual(["Vadim Test", "Room 5A", "Anna Test"]);
  expect([left.sent, left.result.usedStreams, left.result.noAudio]).toEqual([0, [], true]);
  expect(left.result.debug).toMatchObject({
    callEndMs: T0 + 65_000, callEnd: { by: "leave", next: { at: T0 + 65_000, from: B, byJoin: true, newMeeting: true } }, noAudio: true,
  });
  // With no leave of its own (Meet moved on at once), it ends at that join, not at the next meeting's last voice.
  const moved = await variant("companion-moved-on", null);
  expect([moved.result.status, turnsOf(moved.result), moved.result.noAudio]).toEqual(["published", ROOM_AND_ANNA, true]);
  expect(moved.result.debug).toMatchObject({ callEndMs: B, callEnd: { by: "new_meeting", next: { at: B, from: B, newMeeting: true } } });
});

test("a tab in companion mode presenting a video: the presentation is transcribed, the people are Meet's captions", async () => {
  // The user's shared tab audio (a `share` stream) is no one's voice: the call is still one without audio of its
  // people, published from their captions, and the presentation is a channel of its own beside them. Its voice never
  // hides the captions said while it played.
  const dir = makeCall("companion-presenting", { lobby: true });
  writeStream(dir, PAGE, "source-8", "source", speechLike(40, 150, 6000), T0 + 5_000);
  const index = join(dir, "source-8.jsonl");
  writeFileSync(index, `${readFileSync(index, "utf8").trim().split("\n").map((l) => JSON.stringify({ ...JSON.parse(l), share: true })).join("\n")}\n`);
  let sent = 0;
  const presentation = async (pcm: Int16Array): Promise<SttResponse> => {
    sent++;
    const len = pcm.length / SR;
    const text = " Демонстрация нового продукта";
    const words = text.trim().split(" ").map((word, i, all) => ({ start: (len * i) / all.length, end: (len * (i + 1)) / all.length, word: ` ${word}` }));
    return { text, language: "ru", segments: [{ start: 0, end: len, text }], words, requestId: null };
  };
  const result = await processCall(dir, { apiKey: "", selfName: "Vadim Test", language: "ru", transcribe: presentation });
  expect(result.status).toBe("published");
  expect([result.noAudio, result.usedStreams, result.debug.coveredStreams]).toEqual([true, ["source-8"], []]);
  expect(result.debug).toMatchObject({ callEndMs: T0 + 65_000, callEnd: { by: "leave" }, noAudio: true });
  expect(turnsOf(result).filter((t) => t[2] === "captions")).toEqual(ROOM_AND_ANNA);
  const shown = result.transcript!.turns.filter((t) => t.stream === "share");
  expect([sent > 0, shown.length > 0, shown.every((t) => t.speakerName === "Presentation")]).toEqual([true, true, true]);
  expect(result.transcript!.participants.map((p) => p.name)).toEqual(["Vadim Test", "Room 5A", "Anna Test"]);
});

test("a call with neither audio nor captions, only chat, is published from its messages", async () => {
  // `run` builds the directory itself, so this test builds it once by hand and calls processCall directly.
  const dir = makeCall("chat-only", { said: [] });
  appendFileSync(join(dir, "events.jsonl"), `${[
    { page: PAGE, t: T0 + 20_000, name: "meet.chat", data: { items: [{ i: "c1", d: ANNA, x: "Can you hear me? My microphone is broken.", t: null }] } },
    { page: PAGE, t: T0 + 25_000, name: "meet.chat", data: { items: [{ i: "c2", d: USER, x: "No. Let us reschedule to tomorrow.", t: null }] } },
  ].map((e) => JSON.stringify(e)).join("\n")}\n`);
  let sent = 0;
  const result = await processCall(dir, { apiKey: "", selfName: "Vadim Test", language: "ru", transcribe: async () => { sent++; return NOTHING; } });
  expect(result.status).toBe("published");
  expect(turnsOf(result)).toEqual([
    [20, "Anna Test", "chat", "chat", "Can you hear me? My microphone is broken."],
    [25, "Vadim Test", "chat", "chat", "No. Let us reschedule to tomorrow."],
  ]);
  expect([sent, result.noAudio]).toEqual([0, true]);
  expect(result.debug.chat).toEqual({ channel: 2, dom: 0, matched: 0, outside: 0, turns: 2 });
});
