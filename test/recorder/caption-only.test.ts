// The text of speech only Meet's captions carry (src/recorder/caption-only.ts): utterances read in version order, and
// the runs of caption words no transcribed stream has voice around, as turns of their own.
import { expect, test } from "bun:test";
import type { Turn } from "../../src/recorder/attribution";
import { CAPTION_ONLY, captionOnlyTurns, captionUtterances, type CaptionOnlyOptions, type CaptionUtterance } from "../../src/recorder/caption-only";
import type { CaptionItem } from "../../src/recorder/channel-captions";

const T0 = 1_750_000_000_000;
const MAKSIM = "spaces/x/devices/410", SHARE = "spaces/x/devices/413", IRINA = "spaces/x/devices/403", USER = "spaces/x/devices/409";
const NAMES = new Map([[MAKSIM, "Maksim Test"], [SHARE, "Maksim Test"], [IRINA, "Irina Test"], [USER, "Vadim Test"]]);
const item = (d: string, u: number, v: number, t: number, x: string, final = false): CaptionItem =>
  ({ s: "meet", d, u, v, x, t: T0 + t, ...(final ? { f: 1 as const } : {}) });

// ---------- utterances --------------------------------------------------------------------------------------------

test("an utterance is read in version order: the final wins over a partial Meet dated later", () => {
  // The final (v 3) says when the words were said, 200 ms before the last partial (v 2) was updated.
  const [u] = captionUtterances([
    item(MAKSIM, 7, 1, 1000, "давай"),
    item(MAKSIM, 7, 3, 1700, "Давай так и сделаем.", true),
    item(MAKSIM, 7, 2, 1900, "давай так и сделаем в"),
  ], (d) => NAMES.get(d) ?? null);
  expect(u).toMatchObject({ device: MAKSIM, name: "Maksim Test", text: "Давай так и сделаем.", final: true });
  // A character keeps the time its position was first seen, whatever a later revision wrote there.
  expect(u!.words.map((w) => [w.w, w.t - T0, u!.text.slice(w.from, w.to)])).toEqual([
    ["давай", 1000, "Давай"], ["так", 1900, "так"], ["и", 1900, "и"], ["сделаем", 1900, "сделаем."],
  ]);
});

test("without a final revision the newest version's text stands; the final's own time dates nothing", () => {
  const [partial] = captionUtterances([item(MAKSIM, 1, 2, 2000, "раз два три"), item(MAKSIM, 1, 1, 2100, "раз два")], (d) => NAMES.get(d) ?? null);
  expect(partial).toMatchObject({ text: "раз два три", final: false });
  expect(partial!.words.map((w) => w.t - T0)).toEqual([2100, 2100, 2000]);
  // Characters that only the final carries take the last partial's time, not the final's.
  const [fin] = captionUtterances([item(MAKSIM, 1, 1, 1000, "раз"), item(MAKSIM, 1, 2, 1500, "раз два"), item(MAKSIM, 1, 3, 900, "Раз, два, три.", true)],
    (d) => NAMES.get(d) ?? null);
  expect(fin!.words.map((w) => [w.w, w.t - T0])).toEqual([["раз", 1000], ["два", 1500], ["три", 1500]]);
});

test("devices the caller does not name are left out; punctuation alone is not a word", () => {
  const utts = captionUtterances([
    item(MAKSIM, 1, 1, 1000, "так — хорошо", true),
    item(USER, 2, 1, 1000, "это я", true),
    item("spaces/x/devices/999", 3, 1, 1000, "кто это", true),
  ], (d) => (d === USER ? null : NAMES.get(d) ?? null));
  expect(utts.map((u) => [u.name, u.words.map((w) => w.w)])).toEqual([["Maksim Test", ["так", "хорошо"]]]);
});

// ---------- caption-only turns ------------------------------------------------------------------------------------

// One utterance of Maksim's (or of `device`): a word every second from `fromS` on, each shown 300 ms after it was
// said, then the final revision.
function utterance(text: string, fromS: number, opts: { device?: string; u?: number } = {}): CaptionUtterance {
  const d = opts.device ?? MAKSIM, u = opts.u ?? 1;
  const parts = text.split(" ");
  const revs = parts.map((_, k) => item(d, u, k + 1, fromS * 1000 + k * 1000 + 300, parts.slice(0, k + 1).join(" ")));
  revs.push(item(d, u, parts.length + 1, fromS * 1000 + (parts.length - 1) * 1000 + 200, text, true));
  return captionUtterances(revs, (x) => NAMES.get(x) ?? null)[0]!;
}

const voicedIn = (...spans: [number, number][]) => (a: number, b: number) => spans.some(([x, y]) => b >= T0 + x * 1000 && a <= T0 + y * 1000);
const options = (extra: Partial<CaptionOnlyOptions> = {}): CaptionOnlyOptions => ({
  lagMs: 300, callStartMs: T0, callEndMs: T0 + 120_000, voiced: () => false, audio: [], script: /\p{Script=Cyrillic}/u, ...extra,
});
const audioTurn = (t0: number, t1: number, text: string, name = "Vadim Test", stream = "self"): Turn =>
  ({ stream, t0: T0 + t0 * 1000, t1: T0 + t1 * 1000, text, name, via: "self", conf: 1 });

test("caption words nobody's audio carries become a turn with the captions' own text", () => {
  const u = utterance("Давайте перенесём релиз на пятницу.", 10);
  const r = captionOnlyTurns([u], options());
  expect(r.turns).toEqual([{ stream: "captions", t0: T0 + 10_000 - 300, t1: T0 + 14_000 + 300, text: "Давайте перенесём релиз на пятницу.", name: "Maksim Test", via: "captions", conf: 0.4 }]);
  expect(r.devices[MAKSIM]).toMatchObject({ name: "Maksim Test", utterances: 1, noFinal: 0, words: 5, silent: 5, runs: 1, kept: 1, keptWords: 5 });
  expect(CAPTION_ONLY).toMatchObject({ beforeMs: 1_500, afterMs: 1_000, minWords: 2 });
});

test("a word with voice anywhere in its stretch breaks the run; a single word left is not taken", () => {
  // Words at 10..14 s, each with the stretch [t - 1.5 s, t + 1 s]: voice at 10.8 s is in reach of the first three.
  const u = utterance("раз два три четыре пять", 10);
  const r = captionOnlyTurns([u], options({ voiced: voicedIn([10.8, 10.9]) }));
  expect(r.turns.map((t) => t.text)).toEqual(["четыре пять"]);
  expect(r.devices[MAKSIM]).toMatchObject({ silent: 2, runs: 1, kept: 1 });
  // Voice at 11.8 s reaches every word but the first and the last: two runs of one word each.
  const lone = captionOnlyTurns([u], options({ voiced: voicedIn([11.8, 11.9]) }));
  expect(lone.turns).toEqual([]);
  expect(lone.devices[MAKSIM]).toMatchObject({ silent: 2, runs: 0 });
});

test("a word whose stretch reaches outside the call is not taken", () => {
  // Words at 0.2, 1.2 and 2.2 s: the first two stretches start before the call.
  const r = captionOnlyTurns([utterance("раз два три", 0.2)], options());
  expect(r.turns).toEqual([]);
  expect(r.devices[MAKSIM]).toMatchObject({ outOfCall: 2, silent: 1, runs: 0 });
  // Words at 117.5, 118.5 and 119.5 s of a 120 s call: the last stretch ends after it.
  expect(captionOnlyTurns([utterance("раз два три", 117.5)], options()).devices[MAKSIM]).toMatchObject({ outOfCall: 1, silent: 2, kept: 1 });
});

test("a run an audio turn nearby already says is dropped; one it does not say stays", () => {
  const u = utterance("Давайте перенесём релиз на пятницу.", 10);
  // The microphone heard it (far off) and Whisper wrote it a little differently.
  const said = captionOnlyTurns([u], options({ audio: [audioTurn(15, 17, "давайте перенесем релиз на пятницу")] }));
  expect(said.turns).toEqual([]);
  expect(said.devices[MAKSIM]).toMatchObject({ runs: 1, dup: 1, kept: 0 });
  // Too far away, or other words: not the same speech.
  expect(captionOnlyTurns([u], options({ audio: [audioTurn(18, 19, "давайте перенесем релиз на пятницу")] })).turns.length).toBe(1);
  expect(captionOnlyTurns([u], options({ audio: [audioTurn(15, 17, "давайте обсудим бюджет")] })).turns.length).toBe(1);
  // Trigrams alone are not enough (0.69 of them here), half the run's words must be there too (one of three).
  expect(captionOnlyTurns([utterance("перенесли релизы пятничные", 10)], options({ audio: [audioTurn(12, 13, "перенесли релиз пятница")] })).turns.length).toBe(1);
});

test("the same person's companion device with the same speech: the longer run stays", () => {
  const own = utterance("Давайте перенесём релиз на пятницу.", 10);
  const share = utterance("перенесём релиз на пятницу", 11, { device: SHARE, u: 5 });
  const r = captionOnlyTurns([own, share], options());
  expect(r.turns.map((t) => t.text)).toEqual(["Давайте перенесём релиз на пятницу."]);
  expect(r.devices[SHARE]).toMatchObject({ runs: 1, companion: 1, kept: 0 });
  // Someone else saying the same words is not a companion.
  const irina = utterance("перенесём релиз на пятницу", 11, { device: IRINA, u: 5 });
  expect(captionOnlyTurns([own, irina], options()).turns.map((t) => t.name)).toEqual(["Maksim Test", "Irina Test"]);
});

test("a run not mostly in the call's script is not this call's speech", () => {
  const r = captionOnlyTurns([utterance("let's move the release", 10), utterance("обсудим Jira завтра", 20, { u: 2 })], options());
  expect(r.turns.map((t) => t.text)).toEqual(["обсудим Jira завтра"]);
  expect(r.devices[MAKSIM]).toMatchObject({ runs: 2, language: 1, kept: 1 });
});

test("runs of one person close together merge, but not across someone's audio turn between them", () => {
  const a = utterance("раз два", 10), b = utterance("три четыре", 12.5, { u: 2 });
  expect(captionOnlyTurns([a, b], options()).turns.map((t) => t.text)).toEqual(["раз два три четыре"]);
  // Irina's short answer between the two runs: three turns, in the order they were said.
  const between = audioTurn(11.4, 11.7, "да", "Irina Test", "source-2");
  const r = captionOnlyTurns([a, b], options({ audio: [between], voiced: () => false }));
  expect(r.turns.map((t) => t.text)).toEqual(["раз два", "три четыре"]);
  expect(r.turns[0]!.t1).toBeLessThan(between.t1);
  expect(r.turns[1]!.t0).toBeGreaterThan(between.t0);
});
