// A laptop whose clock is a few seconds off Meet's: Meet dates each caption revision of its "captions" channel itself,
// and the page keeps that time (meet-channels.ts), while the audio is on the laptop's clock. processCall end to end on
// a synthetic call of three remote speakers taking irregular turns, and a line only the captions carry: the captions
// are put back on the page's clock (channel-captions.ts captionClock), and the call reads as on a clock in step.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SR, T0, speechLike, writeStream } from "../../bench/synthetic";
import type { CaptionClock } from "../../src/recorder/channel-captions";
import { processCall, type PipelineResult } from "../../src/recorder/pipeline";
import type { SttResponse } from "../../src/recorder/stt/deepinfra";

const root = mkdtempSync(join(tmpdir(), "gmc2-caption-clock-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PAGE = "caption-clock";
const SECONDS = 60;
const USER = "spaces/s/devices/1", ANNA = "spaces/s/devices/2", BORIS = "spaces/s/devices/3", CLARA = "spaces/s/devices/4";
const NAMES: Record<string, string> = { [ANNA]: "Anna Test", [BORIS]: "Boris Test", [CLARA]: "Clara Test" };
type Phrase = { from: number; to: number; who: string; words: string[] };
const phrase = ([from, to, who, text]: readonly [number, number, string, string]): Phrase => ({ from, to, who, words: text.split(" ") });
// Who says what, when (call seconds), all on the remote channel: turns of any length, 0.3-1.5 s apart.
const SAYS: Phrase[] = ([
  [2, 7, ANNA, "Отчеты загружены полностью вчера вечером проверьте пожалуйста"],
  [7.6, 9.4, BORIS, "Хорошо посмотрю сегодня"],
  [10, 16, CLARA, "Бюджет квартала утвердили без правок финансисты довольны результатом"],
  [16.5, 18, ANNA, "Отлично спасибо большое"],
  [18.5, 19, CLARA, "Угу."], // a filler: kept only where a caption carries it (pipeline.ts captionSays)
  [19.5, 25, BORIS, "Сервер упал дважды за неделю нужно разобраться срочно"],
  [25.4, 28, CLARA, "Логи сохранены посмотрите мониторинг"],
  [28.8, 34, ANNA, "Сроки релиза сдвигаются минимум на месяц согласуйте клиентом"],
  [34.5, 36, BORIS, "Понятно принято"],
  [37, 43, CLARA, "Дизайн макетов готов к показу заказчику завтра утром"],
  [43.3, 46, ANNA, "Клиент просит скидку десять процентов"],
  [46.8, 52, BORIS, "Скидку обсудим отдельно после согласования бюджета"],
  [52.5, 55, CLARA, "Договорились тогда встречаемся четверг"],
] as const).map(phrase);
// Clara again, 2 s after her last line, and Meet sent no audio of it: only her captions have it (caption-only.ts).
const CAPTIONED_ONLY = phrase([57, 59, CLARA, "Всем спасибо до встречи"]);

// The provider stand-in: each stretch of sound gets the next phrase, its words spread evenly over it.
async function transcribe(pcm: Int16Array): Promise<SttResponse> {
  const F = 320;
  const stretches: [number, number][] = [];
  let first = -1, last = -1;
  for (let f = 0; (f + 1) * F <= pcm.length; f++) {
    let p = 0;
    for (let i = f * F; i < (f + 1) * F; i++) p = Math.max(p, Math.abs(pcm[i]!));
    if (p > 500) {
      if (first < 0) first = f;
      last = f;
    } else if (first >= 0 && f - last > 10) {
      stretches.push([(first * F) / SR, ((last + 1) * F) / SR]);
      first = -1;
    }
  }
  if (first >= 0) stretches.push([(first * F) / SR, ((last + 1) * F) / SR]);
  const segments: SttResponse["segments"] = [], words: SttResponse["words"] = [];
  stretches.forEach(([start, end], k) => {
    const ws = SAYS[k]?.words ?? ["???"], step = (end - start) / ws.length;
    ws.forEach((w, i) => words.push({ word: ` ${w}`, start: start + i * step, end: start + (i + 0.9) * step }));
    segments.push({ start, end, text: ` ${ws.join(" ")}`, avg_logprob: -0.2, no_speech_prob: 0.01, compression_ratio: 1.1 });
  });
  return { text: segments.map((s) => s.text).join(""), language: "ru", segments, words, requestId: null };
}

// What the page stored of a phrase's captions: a partial per word dated 300 ms after the word, then the final one,
// each reaching the page 250 ms after Meet dated it and sent with the next flush (every whole second). `skew(ms)` is
// Meet's clock minus the laptop's `ms` into the call: Meet's time is what the page keeps for a revision, the flush is on
// the laptop's. Untagged, as an extension stored them before the tag (`o`): a call recorded then reads right when it is
// finished again.
function revisions(p: Phrase, u: number, skew: (ms: number) => number): { flush: number; item: Record<string, unknown> }[] {
  const step = ((p.to - p.from) * 1000) / p.words.length, at = (ms: number) => T0 + p.from * 1000 + ms;
  const dated = p.words.map((_, k) => ({ v: k + 1, x: p.words.slice(0, k + 1).join(" "), t: at(k * step + 300) }));
  dated.push({ v: p.words.length + 1, x: p.words.join(" "), f: 1, t: at((p.words.length - 1) * step + 200) } as never);
  return dated.map((r) => ({
    flush: T0 + Math.ceil((r.t + 250 - T0) / 1000) * 1000,
    item: { s: "meet", d: p.who, u, ...r, t: r.t + skew(r.t - T0) },
  }));
}

// The call as sections of audio, each from `at` ms after T0 for `seconds`, with the phrases heard in it and the ones its
// captions carry; the user joins again at the start of every section after the first one.
interface Section { at: number; seconds: number; heard: Phrase[]; captioned: Phrase[] }
const WHOLE: Section[] = [{ at: 0, seconds: SECONDS, heard: SAYS, captioned: [...SAYS, CAPTIONED_ONLY] }];

async function run(name: string, skew: number | ((ms: number) => number), sections = WHOLE): Promise<PipelineResult> {
  const dir = join(root, name);
  mkdirSync(dir);
  const skewAt = typeof skew === "number" ? () => skew : skew;
  const event = (t: number, name: string, data: Record<string, unknown>) => ({ type: "event", page: PAGE, t, name, data });
  const joined = (t: number) => event(t, "call.joined", { code: "abc-defg-hij", title: "Meet – Clock", selfName: "Vadim Test" });
  const events = [
    joined(T0 - 200),
    event(T0 - 100, "roster", { names: ["Vadim Test", ...Object.values(NAMES)], self: USER }),
    ...Object.entries(NAMES).map(([d, n]) => event(T0 - 100, "meet.device", { d, name: n, state: 1 })),
    event(T0, "meet.captions_sub", { state: "live", label: "captions", id: 7, sub: 1 }),
  ];
  let u = 20;
  for (const [n, s] of sections.entries()) {
    const self = new Int16Array(s.seconds * SR), remote = new Int16Array(s.seconds * SR);
    for (const p of s.heard) remote.set(speechLike(p.to - p.from, 170, 5000), Math.round((p.from - s.at / 1000) * SR));
    writeStream(dir, PAGE, "self-1", "self", self, T0 + s.at, "zero");
    writeStream(dir, PAGE, "source-2", "source", remote, T0 + s.at, "zero");
    if (n > 0) events.push(joined(T0 + s.at - 100));
    const flushes = new Map<number, Record<string, unknown>[]>();
    for (const p of s.captioned) for (const { flush, item } of revisions(p, u++, skewAt)) flushes.set(flush, [...flushes.get(flush) ?? [], item]);
    events.push(...[...flushes].sort((a, b) => a[0] - b[0]).map(([t, items]) => event(t, "meet.captions", { items })));
  }
  const last = sections.at(-1)!;
  events.push(event(T0 + last.at + last.seconds * 1000 - 1000, "call.ended", {}));
  writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
  const lines: string[] = [];
  const result = await processCall(dir, { apiKey: "", selfName: "Vadim Test", language: "ru", transcribe, log: (m) => lines.push(m) });
  logs.set(result, lines);
  return result;
}

const logs = new WeakMap<PipelineResult, string[]>();
const captionLogs = (r: PipelineResult) => logs.get(r)!.filter((m) => m.startsWith("captions:"));
const turnsOf = (r: PipelineResult) => r.transcript!.turns.map((t) => [t.startTime, t.endTime, t.speakerName, t.stream, t.text]);
const clockOf = (r: PipelineResult) => (r.debug.names as { channel: { clock: CaptionClock } }).channel.clock;
let inStepRun: Promise<PipelineResult> | undefined;
const inStep = () => (inStepRun ??= run("in-step", 0));

test("on a clock in step with Meet's, the captions are read as stored and name every turn", async () => {
  const result = await inStep();
  expect(result.transcript!.turns.map((t) => [t.speakerName, t.stream, t.text])).toEqual([
    ...SAYS.map((p) => [NAMES[p.who], "source-2", p.words.join(" ")]),
    ["Clara Test", "captions", CAPTIONED_ONLY.words.join(" ")],
  ]);
  expect(clockOf(result).moved).toEqual([]);
  expect(captionLogs(result)).toEqual([]);
});

// Meet's times move by the offset measured less a revision's usual delivery: a tenth of this call's flushes came
// 300 ms after their freshest revision, as they do on a clock in step, so the call reads exactly as the one above.
test("a laptop clock 2 s fast of Meet's reads as on a clock in step", async () => {
  const result = await run("fast", -2000);
  expect(turnsOf(result)).toEqual(turnsOf(await inStep()));
  expect(clockOf(result).moved.map((m) => m.shiftMs)).toEqual([2000]);
  // An offset measured, which a delivery slower than a second shows as well: the log does not blame the clock alone.
  const iso = (ms: number) => new Date(T0 + ms).toISOString();
  expect(captionLogs(result)).toEqual([
    `captions: from ${iso(3000)} to ${iso(60_000)} Meet's caption times are 2.0 s off the page's arrival times (clock or delivery), moved onto the page's clock`,
  ]);
});

test("a laptop clock 4 s slow of Meet's reads as on a clock in step", async () => {
  const result = await run("slow", 4000);
  expect(turnsOf(result)).toEqual(turnsOf(await inStep()));
  expect(clockOf(result).moved.map((m) => m.shiftMs)).toEqual([-4000]);
});

// NTP steps the clock into sync 12 s into the call (after a resume, a VPN connecting): one offset for the call would move
// the captions of the synced rest by the first stretch's 3 s, and misname or merge most of its turns.
test("a laptop clock 3 s slow of Meet's that is stepped into sync mid-call reads as on a clock in step", async () => {
  const result = await run("stepped", (ms) => (ms < 12_000 ? 3000 : 0));
  expect(turnsOf(result)).toEqual(turnsOf(await inStep()));
  // Only the flushes before the step move, by the 3 s give or take a revision's delivery.
  const [moved, ...more] = clockOf(result).moved;
  expect([Math.round(moved!.shiftMs / 1000), more]).toEqual([-3, []]);
  expect(moved!.to).toBeLessThanOrEqual(T0 + 13_000);
});

// Cut in two by an hour with nothing from the page (the laptop slept), and the user joining again: the first part alone
// holds 16 flushes of captions, too few to measure Meet's clock on, and is read on the clock measured over the whole
// directory, the one where it ends is read on too.
const LATER = 3_679_000; // ms after T0: the second part, with the rest of SAYS from 19 s on
const rest = SAYS.slice(5).map((p) => ({ ...p, from: p.from + LATER / 1000 - 19, to: p.to + LATER / 1000 - 19 }));
const PARTS: Section[] = [
  { at: 0, seconds: 20, heard: SAYS.slice(0, 5), captioned: SAYS.slice(0, 5) },
  { at: LATER, seconds: 40, heard: rest, captioned: rest },
];

test("a first part too short to measure the clock on is read on the whole call's", async () => {
  const [inStepParts, fast] = [await run("parts-in-step", 0, PARTS), await run("parts-fast", -2000, PARTS)];
  expect(fast.next).toEqual({ at: T0 + 20_000, from: T0 + LATER - 100, byJoin: true });
  expect(fast.transcript!.turns.map((t) => [t.speakerName, t.text])).toEqual(SAYS.slice(0, 5).map((p) => [NAMES[p.who], p.words.join(" ")]));
  expect(turnsOf(fast)).toEqual(turnsOf(inStepParts));
  expect(clockOf(fast).moved.map((m) => [m.from, m.shiftMs])).toEqual([[T0 + 3000, 2000]]);
});
