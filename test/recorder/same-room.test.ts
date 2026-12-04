// A colleague in the user's room, on a laptop of their own that Meet joined with the user's ("adaptive audio"): Meet
// does not send the user that laptop's audio, so the colleague is heard only far off in the user's microphone, and not
// at all while Meet stops sending it. processCall end to end on a synthetic call: the microphone's phrases the colleague's
// captions name go to the colleague (word-align.ts nameSelfStream), and caption words no stream has voice around
// become turns of their own (caption-only.ts).
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SR, T0, speechLike, writeStream } from "../../bench/synthetic";
import { processCall, type PipelineResult } from "../../src/recorder/pipeline";
import type { SttResponse } from "../../src/recorder/stt/deepinfra";

// Whole calls through processCall, several per test: a shared CI runner is several times slower than a laptop.
setDefaultTimeout(30_000);

const root = mkdtempSync(join(tmpdir(), "gmc2-same-room-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PAGE = "same-room";
const SECONDS = 60;
const USER = "spaces/s/devices/1", ANNA = "spaces/s/devices/2", MAKSIM = "spaces/s/devices/3";
type Phrase = { from: number; to: number; words: string[] };
// Who says what, when (call seconds). The user's microphone hears the user and, far off, Maksim; Anna is remote.
const USER_SAYS: Phrase[] = [{ from: 12, to: 14, words: ["Коллеги,", "давайте", "начинать."] }, { from: 50, to: 52, words: ["Спасибо", "всем", "большое."] }];
const MAKSIM_HEARD: Phrase[] = [
  { from: 18, to: 20, words: ["Бюджет", "квартала", "утвердили."] },
  { from: 23, to: 25, words: ["Сроки", "релиза", "сдвигаются."] },
  { from: 28, to: 30, words: ["Дизайн", "макетов", "готов."] },
];
const ANNA_SAYS: Phrase[] = [{ from: 3, to: 6, words: ["Отчеты", "загружены", "полностью."] }];
// Said while Meet sent nothing of the room: only Maksim's captions have it.
const MAKSIM_ONLY_CAPTIONED = { from: 36, words: ["Давайте", "перенесём", "демо", "на", "пятницу."] };
// The user's answer right after Maksim's last phrase, with no pause between them; the user's device captioned only
// part of it, "Смотрю." (as on the call that showed the case).
const USER_REPLIES: Phrase = { from: 30, to: 32, words: ["Да,", "посмотрю."] };
// Anna moves on, and her captions drop her last word; Maksim agrees right after, in the room. Anna's "отлично" on her
// channel matches his caption with nobody else's in reach: a chance match, not Maksim on a remote channel.
const ANNA_MOVES_ON: Phrase = { from: 44, to: 46, words: ["Двигаемся", "дальше,", "отлично."] };
const MAKSIM_AGREES: Phrase = { from: 46.5, to: 47.5, words: ["Отлично."] };

// The provider stand-in: each stretch of sound in a request gets the next phrase of its channel (the loud one is the
// microphone; phrases with no pause between them are one stretch), its words spread evenly over it.
function transcribe(calls: Int16Array[], v: Variant): (pcm: Int16Array) => Promise<SttResponse> {
  const mic: Phrase[] = [];
  const remote = [...ANNA_SAYS, ...(v.chance ? [ANNA_MOVES_ON] : [])];
  for (const p of [...USER_SAYS, ...MAKSIM_HEARD, ...(v.reply ? [USER_REPLIES] : []), ...(v.chance ? [MAKSIM_AGREES] : [])].sort((a, b) => a.from - b.from)) {
    const last = mic.at(-1);
    if (last && last.to === p.from) mic.splice(-1, 1, { from: last.from, to: p.to, words: [...last.words, ...p.words] });
    else mic.push(p);
  }
  return async (pcm) => {
    calls.push(pcm);
    const F = 320;
    const stretches: [number, number][] = [];
    let first = -1, last = -1, peak = 0;
    for (let f = 0; (f + 1) * F <= pcm.length; f++) {
      let p = 0;
      for (let i = f * F; i < (f + 1) * F; i++) p = Math.max(p, Math.abs(pcm[i]!));
      peak = Math.max(peak, p);
      if (p > 500) {
        if (first < 0) first = f;
        last = f;
      } else if (first >= 0 && f - last > 10) {
        stretches.push([(first * F) / SR, ((last + 1) * F) / SR]);
        first = -1;
      }
    }
    if (first >= 0) stretches.push([(first * F) / SR, ((last + 1) * F) / SR]);
    const script = peak > 6500 ? mic : remote;
    const segments: SttResponse["segments"] = [], words: SttResponse["words"] = [];
    stretches.forEach(([start, end], k) => {
      const ws = script[k]!.words, step = (end - start) / ws.length;
      ws.forEach((w, i) => words.push({ word: ` ${w}`, start: start + i * step, end: start + (i + 0.9) * step }));
      segments.push({ start, end, text: ` ${ws.join(" ")}`, avg_logprob: -0.2, no_speech_prob: 0.01, compression_ratio: 1.1 });
    });
    return { text: segments.map((s) => s.text).join(""), language: "ru", segments, words, requestId: null };
  };
}

// A device's captions of what it heard: a partial per word, 300 ms after the word, then the final revision.
function captions(device: string, u: number, from: number, to: number, ws: string[]): Record<string, unknown>[] {
  const step = ((to - from) * 1000) / ws.length, at = (s: number) => T0 + from * 1000 + s;
  const items = ws.map((_, k) => ({ s: "meet", d: device, u, v: k + 1, x: ws.slice(0, k + 1).join(" "), t: at(k * step + 300) }));
  items.push({ s: "meet", d: device, u, v: ws.length + 1, x: ws.join(" "), f: 1, t: at((ws.length - 1) * step + 200) } as never);
  return items;
}

interface Variant {
  maksimCaptions?: number; // how many of the far-off phrases Maksim's device captioned
  userCaptions?: boolean; // the user's own device's captions
  rosterSelf?: boolean; // the page knew which device is the user's
  audio?: boolean; // anyone's audio at all
  anna?: boolean; // Anna's captions
  reply?: boolean; // the user answers Maksim's last phrase with no pause (USER_REPLIES)
  chance?: boolean; // Anna's last word matches Maksim's caption by chance (ANNA_MOVES_ON, MAKSIM_AGREES)
}

function makeCall(name: string, v: Variant = {}): string {
  const dir = join(root, name);
  mkdirSync(dir);
  const self = new Int16Array(SECONDS * SR), remote = new Int16Array(SECONDS * SR);
  if (v.audio ?? true) {
    for (const p of USER_SAYS) self.set(speechLike(p.to - p.from, 110, 9000), p.from * SR);
    for (const p of MAKSIM_HEARD) self.set(speechLike(p.to - p.from, 130, 9000), p.from * SR);
    for (const p of ANNA_SAYS) remote.set(speechLike(p.to - p.from, 170, 5000), p.from * SR);
    if (v.reply) self.set(speechLike(USER_REPLIES.to - USER_REPLIES.from, 110, 9000), USER_REPLIES.from * SR);
    if (v.chance) {
      remote.set(speechLike(ANNA_MOVES_ON.to - ANNA_MOVES_ON.from, 170, 5000), ANNA_MOVES_ON.from * SR);
      self.set(speechLike(MAKSIM_AGREES.to - MAKSIM_AGREES.from, 130, 9000), MAKSIM_AGREES.from * SR);
    }
  }
  writeStream(dir, PAGE, "self-1", "self", self, T0, "zero");
  writeStream(dir, PAGE, "source-2", "source", remote, T0, "zero");
  const items = [
    ...(v.userCaptions ?? true ? USER_SAYS.flatMap((p, n) => captions(USER, 10 + n, p.from, p.to, p.words)) : []),
    ...(v.reply ? captions(USER, 12, USER_REPLIES.to - 1, USER_REPLIES.to, ["Смотрю."]) : []),
    ...(v.anna ?? true ? ANNA_SAYS.flatMap((p, n) => captions(ANNA, 20 + n, p.from, p.to, p.words)) : []),
    ...MAKSIM_HEARD.slice(0, v.maksimCaptions ?? 3).flatMap((p, n) => captions(MAKSIM, 30 + n, p.from, p.to, p.words)),
    ...captions(MAKSIM, 40, MAKSIM_ONLY_CAPTIONED.from, MAKSIM_ONLY_CAPTIONED.from + MAKSIM_ONLY_CAPTIONED.words.length, MAKSIM_ONLY_CAPTIONED.words),
    ...(v.chance ? [...captions(ANNA, 22, ANNA_MOVES_ON.from, ANNA_MOVES_ON.from + 1, ["Двигаемся", "дальше"]),
      ...captions(MAKSIM, 41, MAKSIM_AGREES.from, MAKSIM_AGREES.to, MAKSIM_AGREES.words)] : []),
  ].sort((a, b) => (a.t as number) - (b.t as number));
  const event = (t: number, name: string, data: Record<string, unknown>) => ({ type: "event", page: PAGE, t, name, data });
  const events = [
    event(T0 - 200, "call.joined", { code: "abc-defg-hij", title: "Meet – Same room", selfName: "Vadim Test" }),
    event(T0 - 100, "roster", { names: ["Vadim Test", "Anna Test", "Maksim Test"], ...(v.rosterSelf ?? true ? { self: USER } : {}) }),
    event(T0 - 100, "meet.device", { d: ANNA, name: "Anna Test", state: 1 }),
    event(T0 - 100, "meet.device", { d: MAKSIM, name: "Maksim Test", state: 1 }),
    event(T0, "meet.captions_sub", { state: "live", label: "captions_v2", id: 125, sub: 1 }),
    event(T0 + SECONDS * 1000 - 5000, "meet.captions", { items }),
    event(T0 + SECONDS * 1000 - 1000, "call.ended", {}),
  ];
  writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  return dir;
}

async function run(name: string, v: Variant = {}): Promise<{ result: PipelineResult; calls: Int16Array[] }> {
  const calls: Int16Array[] = [];
  const result = await processCall(makeCall(name, v), { apiKey: "", selfName: "Vadim Test", language: "ru", transcribe: transcribe(calls, v) });
  return { result, calls };
}

const turnsOf = (r: PipelineResult) => r.transcript!.turns.map((t) => [Math.round(t.startTime), t.speakerName, t.stream, t.via, t.text]);

test("the room-mate's phrases in the microphone and the words only the captions have both go to the room-mate", async () => {
  const { result } = await run("full");
  expect(result.status).toBe("published");
  expect(turnsOf(result)).toEqual([
    [3, "Anna Test", "source-2", "captions", "Отчеты загружены полностью."],
    [12, "Vadim Test", "self", "self", "Коллеги, давайте начинать."],
    [18, "Maksim Test", "self", "words", "Бюджет квартала утвердили."],
    [23, "Maksim Test", "self", "words", "Сроки релиза сдвигаются."],
    [28, "Maksim Test", "self", "words", "Дизайн макетов готов."],
    [36, "Maksim Test", "captions", "captions", "Давайте перенесём демо на пятницу."],
    [50, "Vadim Test", "self", "self", "Спасибо всем большое."],
  ]);
  // The call starts at the join, 0.2 s before the streams. Too few caption words to measure their lag: at the 700 ms
  // placeholder the words (shown 300 ms after them, 36..40 s) are placed 0.4 s early, and the turn reaches 0.3 s around.
  expect(result.transcript!.turns.find((t) => t.stream === "captions")).toMatchObject({ startTime: 35.5, endTime: 40.1 });
  expect(result.transcript!.speakers.map((s) => s.name)).toEqual(["Vadim Test", "Anna Test", "Maksim Test"]);
  const names = result.debug.names as { self: Record<string, unknown> };
  expect(names.self).toMatchObject({ phrases: { "Maksim Test": 3 }, named: ["Maksim Test"], onRemote: { "Anna Test": 1 }, turns: 3 });
  expect(result.debug.captionOnly).toMatchObject({ turns: 1, devices: {
    [MAKSIM]: { name: "Maksim Test", utterances: 4, silent: 5, runs: 1, kept: 1, keptWords: 5 },
    [ANNA]: { name: "Anna Test", utterances: 1, silent: 0, runs: 0 },
  } });
  expect(Object.keys((result.debug.captionOnly as { devices: object }).devices)).not.toContain(USER);
});

test("the user's answer with no pause after the room-mate's phrase stays the user's, though Meet captioned it only in part", async () => {
  const { result } = await run("reply", { reply: true });
  // One stretch of sound, one segment: "Дизайн макетов готов. Да, посмотрю." Maksim's words name the phrase, the
  // user's "посмотрю" (near "Смотрю.", too little to name anyone on its own) keeps the rest the user's.
  expect(turnsOf(result).filter(([, , stream]) => stream === "self")).toEqual([
    [12, "Vadim Test", "self", "self", "Коллеги, давайте начинать."],
    [18, "Maksim Test", "self", "words", "Бюджет квартала утвердили."],
    [23, "Maksim Test", "self", "words", "Сроки релиза сдвигаются."],
    [28, "Maksim Test", "self", "words", "Дизайн макетов готов."],
    [31, "Vadim Test", "self", "self", "Да, посмотрю."],
    [50, "Vadim Test", "self", "self", "Спасибо всем большое."],
  ]);
  expect((result.debug.names as { self: unknown }).self).toMatchObject({ phrases: { "Maksim Test": 3 }, named: ["Maksim Test"], turns: 3 });
});

test("one word on Anna's channel that matches the room-mate's caption by chance does not take his phrases from him", async () => {
  const { result } = await run("chance", { chance: true });
  // Anna's "отлично" claimed Maksim's caption word, so his own "Отлично." in the microphone has nothing left to name
  // it and stays the user's; his three phrases still name him, and the remote channel's words name none of his.
  expect(turnsOf(result).filter(([, , stream]) => stream === "self")).toEqual([
    [12, "Vadim Test", "self", "self", "Коллеги, давайте начинать."],
    [18, "Maksim Test", "self", "words", "Бюджет квартала утвердили."],
    [23, "Maksim Test", "self", "words", "Сроки релиза сдвигаются."],
    [28, "Maksim Test", "self", "words", "Дизайн макетов готов."],
    [47, "Vadim Test", "self", "self", "Отлично."],
    [50, "Vadim Test", "self", "self", "Спасибо всем большое."],
  ]);
  expect((result.debug.names as { self: unknown }).self).toMatchObject({ phrases: { "Maksim Test": 3 }, named: ["Maksim Test"], onRemote: { "Anna Test": 1 }, turns: 3 });
  expect(turnsOf(result).filter(([, , stream]) => stream === "source-2").map(([, name, , , text]) => [name, text])).toEqual([
    ["Anna Test", "Отчеты загружены полностью."],
    ["Anna Test", "Двигаемся дальше, отлично."],
  ]);
});

test("the audio's turns and the requests do not change; fewer than three phrases leave the microphone the user's", async () => {
  const full = await run("full-again");
  const two = await run("two-phrases", { maksimCaptions: 2 });
  expect(two.calls.map((c) => c.length)).toEqual(full.calls.map((c) => c.length));
  expect((two.result.debug.names as { self: unknown }).self).toMatchObject({ phrases: { "Maksim Test": 2 }, named: [], turns: 0 });
  const audio = (r: PipelineResult) => r.transcript!.turns.filter((t) => t.stream !== "captions").map((t) => [t.startTime, t.endTime, t.text, t.stream]);
  expect(audio(two.result)).toEqual(audio(full.result));
  expect(turnsOf(two.result).filter(([, , stream]) => stream === "self").map(([, name]) => name)).toEqual(Array(5).fill("Vadim Test"));
  // The words only the captions have do not depend on who the microphone's phrases went to.
  expect(turnsOf(two.result).filter(([, , stream]) => stream === "captions")).toEqual(turnsOf(full.result).filter(([, , stream]) => stream === "captions"));
});

test("without the user's own captions nothing competes for the user's words: the microphone is not named", async () => {
  const { result } = await run("no-own-captions", { userCaptions: false });
  expect((result.debug.names as { self: unknown }).self).toBeNull();
  expect(turnsOf(result).filter(([, , stream]) => stream === "self").map(([, name]) => name)).toEqual(Array(5).fill("Vadim Test"));
  expect(turnsOf(result).filter(([, , stream]) => stream === "captions").length).toBe(1);
});

test("without knowing the user's own devices no caption text is taken", async () => {
  const { result } = await run("no-roster-self", { userCaptions: false, rosterSelf: false });
  expect(result.debug.captionOnly).toBeNull();
  expect(result.transcript!.turns.some((t) => t.stream === "captions")).toBe(false);
});

test("a call only the captions heard is published, not empty", async () => {
  const { result, calls } = await run("captions-only", { audio: false, userCaptions: false, maksimCaptions: 0, anna: false });
  expect(calls).toEqual([]);
  expect(result.status).toBe("published");
  expect(turnsOf(result)).toEqual([[36, "Maksim Test", "captions", "captions", "Давайте перенесём демо на пятницу."]]);
});
