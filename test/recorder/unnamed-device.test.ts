// A remote participant whose device nobody could name (Meet's collections entry unread, no tile with its id) beside one
// named remote: processCall end to end on a synthetic call. The unnamed device's caption revisions say someone else
// talked, so what it said stays unnamed ("Speaker N") instead of going to the one named caption speaker
// (attribution.ts attributeRemote).
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SR, T0, speechLike, writeStream } from "../../bench/synthetic";
import { processCall, type PipelineResult } from "../../src/recorder/pipeline";
import type { SttResponse } from "../../src/recorder/stt/deepinfra";

// Whole calls through processCall, several per test: a shared CI runner is several times slower than a laptop.
setDefaultTimeout(30_000);

const root = mkdtempSync(join(tmpdir(), "gmc2-unnamed-device-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PAGE = "unnamed-device";
const SECONDS = 40;
const USER = "spaces/s/devices/1", ANNA = "spaces/s/devices/2", BORIS = "spaces/s/devices/3";
type Phrase = { from: number; to: number; words: string[] };
// Who says what, when (call seconds). Anna and Boris share the remote channel; the user talks over Anna's second phrase.
const ANNA_SAYS: Phrase[] = [
  { from: 3, to: 6, words: ["Отчеты", "загружены", "полностью", "вчера", "вечером."] },
  { from: 10, to: 13, words: ["Бюджет", "квартала", "утвердили", "без", "правок."] },
];
const BORIS_SAYS: Phrase[] = [
  { from: 20, to: 23, words: ["Я", "против", "переноса", "релиза", "категорически."] },
  { from: 30, to: 33, words: ["Сервер", "упал", "дважды", "за", "неделю."] },
];
const USER_SAYS: Phrase = { from: 11, to: 16, words: ["Коллеги,", "я", "согласен", "с", "Анной,", "давайте", "так", "и", "сделаем", "до", "конца", "этой", "недели", "без", "задержек."] };
// A short answer of Boris's, and a line of Anna's that repeats it (Variant.repeats says when).
const BORIS_AGREES: Phrase = { from: 26, to: 27, words: ["Хорошо."] };
const annaRepeats = (from: number): Phrase => ({ from, to: from + 1.5, words: ["Хорошо,", "тогда", "решено."] });

// The provider stand-in: each stretch of sound in a request gets the next phrase of its channel (the loud one is the
// microphone; `remote` in time order), its words spread evenly over it.
const transcriber = (remote: Phrase[]) => async (pcm: Int16Array): Promise<SttResponse> => {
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
  const script = peak > 6500 ? [USER_SAYS] : remote;
  const segments: SttResponse["segments"] = [], words: SttResponse["words"] = [];
  stretches.forEach(([start, end], k) => {
    const ws = script[k]!.words, step = (end - start) / ws.length;
    ws.forEach((w, i) => words.push({ word: ` ${w}`, start: start + i * step, end: start + (i + 0.9) * step }));
    segments.push({ start, end, text: ` ${ws.join(" ")}`, avg_logprob: -0.2, no_speech_prob: 0.01, compression_ratio: 1.1 });
  });
  return { text: segments.map((s) => s.text).join(""), language: "ru", segments, words, requestId: null };
};

// A device's captions of what it heard: a partial per word, 300 ms after the word, then the final revision.
function captions(device: string, u: number, p: Phrase): Record<string, unknown>[] {
  const step = ((p.to - p.from) * 1000) / p.words.length, at = (s: number) => T0 + p.from * 1000 + s;
  const items = p.words.map((_, k) => ({ s: "meet", d: device, u, v: k + 1, x: p.words.slice(0, k + 1).join(" "), t: at(k * step + 300) }));
  items.push({ s: "meet", d: device, u, v: p.words.length + 1, x: p.words.join(" "), f: 1, t: at((p.words.length - 1) * step + 200) } as never);
  return items;
}

// Meet's CC in English on this Russian call: the words say nothing, only the captions' timing names anyone.
const SCREEN = [
  ["Reports", "loaded", "completely", "yesterday", "evening."], ["Budget", "quarter", "approved", "without", "edits."],
  ["I", "am", "against", "moving", "release."], ["Server", "fell", "twice", "a", "week."],
];
// The captions read off the screen, named by the speaker Meet shows: a word per revision, 300 ms after the word.
function screenCaptions(key: string, speaker: string, p: Phrase): Record<string, unknown>[] {
  const step = ((p.to - p.from) * 1000) / p.words.length;
  let text = "";
  return p.words.map((w, k) => {
    const a = `${text ? " " : ""}${w}`;
    const c = { t: T0 + p.from * 1000 + k * step + 300, k: key, s: speaker, p: text.length, a };
    text += a;
    return c;
  });
}

interface Variant {
  rosterSelf?: boolean; // the page knew which device is the user's
  screen?: boolean; // the channel named no device at all, and Meet's CC was on: the captions on the screen name everyone
  repeats?: number; // Boris also answers "Хорошо." (BORIS_AGREES), and Anna says it again at this second (annaRepeats)
}

async function run(name: string, v: Variant = {}): Promise<PipelineResult> {
  const dir = join(root, name);
  mkdirSync(dir);
  const anna = [...ANNA_SAYS, ...(v.repeats ? [annaRepeats(v.repeats)] : [])], boris = [...BORIS_SAYS, ...(v.repeats ? [BORIS_AGREES] : [])];
  const self = new Int16Array(SECONDS * SR), remote = new Int16Array(SECONDS * SR);
  self.set(speechLike(USER_SAYS.to - USER_SAYS.from, 110, 9000), USER_SAYS.from * SR);
  for (const p of [...anna, ...boris]) remote.set(speechLike(p.to - p.from, 170, 5000), p.from * SR);
  writeStream(dir, PAGE, "self-1", "self", self, T0, "zero");
  writeStream(dir, PAGE, "source-2", "source", remote, T0, "zero");
  const items = [
    ...captions(USER, 10, USER_SAYS),
    ...anna.flatMap((p, n) => captions(ANNA, 20 + n, p)),
    ...boris.flatMap((p, n) => captions(BORIS, 30 + n, p)),
  ].sort((a, b) => (a.t as number) - (b.t as number));
  const event = (t: number, name: string, data: Record<string, unknown>) => ({ type: "event", page: PAGE, t, name, data });
  // Boris is on the tiles by name, but no tile carries his device and the channel never named it.
  const events = [
    event(T0 - 200, "call.joined", { code: "abc-defg-hij", title: "Meet – Unnamed device", selfName: "Vadim Test" }),
    event(T0 - 100, "roster", { names: ["Vadim Test", "Anna Test", "Boris Test"], ...(v.rosterSelf ?? true ? { self: USER } : {}) }),
    ...(v.screen ? [
      ...ANNA_SAYS.flatMap((p, n) => screenCaptions(`a${n}`, "Anna Test", { ...p, words: SCREEN[n]! })),
      ...BORIS_SAYS.flatMap((p, n) => screenCaptions(`b${n}`, "Boris Test", { ...p, words: SCREEN[2 + n]! })),
    ].map((c) => event(c.t as number, "cap", c)) : [event(T0 - 100, "meet.device", { d: ANNA, name: "Anna Test", state: 1 })]),
    event(T0, "meet.captions_sub", { state: "live", label: "captions", id: 7, sub: 1 }),
    event(T0 + SECONDS * 1000 - 5000, "meet.captions", { items }),
    event(T0 + SECONDS * 1000 - 1000, "call.ended", {}),
  ];
  writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const transcribe = transcriber([...anna, ...boris].sort((a, b) => a.from - b.from));
  return processCall(dir, { apiKey: "", selfName: "Vadim Test", language: "ru", transcribe });
}

const turnsOf = (r: PipelineResult) => r.transcript!.turns.map((t) => [Math.round(t.startTime), t.speakerName, t.stream, t.via, t.text]);

test("what a device nobody could name said is not stamped with the one named remote's name", async () => {
  const result = await run("marked");
  expect(result.status).toBe("published");
  expect(turnsOf(result)).toEqual([
    [3, "Anna Test", "source-2", "roster", "Отчеты загружены полностью вчера вечером."],
    [10, "Anna Test", "source-2", "roster", "Бюджет квартала утвердили без правок."],
    [11, "Vadim Test", "self", "self", USER_SAYS.words.join(" ")],
    [20, "Speaker 1", "source-2", "unknown", "Я против переноса релиза категорически."],
    [30, "Speaker 1", "source-2", "unknown", "Сервер упал дважды за неделю."],
  ]);
  expect((result.debug.names as { channel: unknown }).channel).toMatchObject({ devices: { [ANNA]: "Anna Test" }, self: [USER], selfUnnamed: [] });
});

test("a short answer from a device nobody could name is not named after the one caption speaker who says it again", async () => {
  // Boris's "Хорошо." is all in Anna's line ten seconds later: the caption text alone would name it after her.
  const later = await run("repeats-later", { repeats: 36 });
  expect(turnsOf(later).filter(([, , stream]) => stream === "source-2")).toEqual([
    [3, "Anna Test", "source-2", "roster", "Отчеты загружены полностью вчера вечером."],
    [10, "Anna Test", "source-2", "roster", "Бюджет квартала утвердили без правок."],
    [20, "Speaker 1", "source-2", "unknown", "Я против переноса релиза категорически."],
    [26, "Speaker 1", "source-2", "unknown", "Хорошо."],
    [30, "Speaker 1", "source-2", "unknown", "Сервер упал дважды за неделю."],
    [36, "Anna Test", "source-2", "roster", "Хорошо, тогда решено."],
  ]);
  // Anna right after him, and Boris again half a second after her: her captions overlap his "Хорошо." and carry its
  // word, and his next words fall in her phrase. His own captions' words and timing keep all of it his.
  const atOnce = await run("repeats-at-once", { repeats: 28 });
  expect(turnsOf(atOnce).filter(([, , stream]) => stream === "source-2").slice(3)).toEqual([
    [26, "Speaker 1", "source-2", "unknown", "Хорошо."],
    [28, "Anna Test", "source-2", "captions", "Хорошо, тогда решено."],
    [30, "Speaker 1", "source-2", "unknown", "Сервер упал дважды за неделю."],
  ]);
  expect((atOnce.debug.names as { words: unknown }).words).toMatchObject({ unnamed: 11 }); // his caption words took part
});

test("the user's own device the page did not mark is the user talking, not someone nobody could name", async () => {
  // Without the roster's self the user's device has no name either; its captions follow the user's microphone.
  const result = await run("unmarked", { rosterSelf: false });
  expect((result.debug.names as { channel: unknown }).channel).toMatchObject({ self: [], selfUnnamed: [USER] });
  // Anna's phrase the user talked over is still hers alone, like the first; Boris's are still nobody's.
  expect(turnsOf(result).filter(([, , stream]) => stream === "source-2").map(([, name, , via]) => [name, via])).toEqual([
    ["Anna Test", "roster"], ["Anna Test", "roster"], ["Speaker 1", "unknown"], ["Speaker 1", "unknown"],
  ]);
});

test("with the captions read off the screen, the channel's devices nobody named are no one else: they are the people on it", async () => {
  const result = await run("screen", { screen: true });
  expect((result.debug.names as { captionsFrom: string }).captionsFrom).toBe("screen");
  expect(turnsOf(result).filter(([, , stream]) => stream === "source-2").map(([, name, , via]) => [name, via])).toEqual([
    ["Anna Test", "captions"], ["Anna Test", "captions"], ["Boris Test", "captions"], ["Boris Test", "captions"],
  ]);
});
