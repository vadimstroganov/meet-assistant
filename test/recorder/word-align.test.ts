import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeTranscribe, writeSyntheticCall } from "../../bench/synthetic";
import { normText, unnamedKey, type CapEvent, type Turn } from "../../src/recorder/attribution";
import { processCall } from "../../src/recorder/pipeline";
import {
  ALIGN, alignChannel, alignChannels, captionTokens, claimedCaptions, micTokens, nameByPhrases, nameSelfStream, NAMING, NARROW, phraseSpeaker,
  phraseStarts, remotePhrases, ROOM, wordSim, wordsOfText, type AlignedWord, type CapToken, type SttWord, type WordMatch,
} from "../../src/recorder/word-align";

const T0 = 1_750_000_000_000;
const cap = (t: number, k: string, s: string, p: number, a: string): CapEvent => ({ t: T0 + t, k, s, p, a });
const word = (w: string, t0: number, t1: number): SttWord => ({ w, t0: T0 + t0, t1: T0 + t1 });
const token = (spk: string, w: string, t: number, extra: Partial<CapToken> = {}): CapToken =>
  ({ t: T0 + t, spk, w, key: `${spk}-${t}`, final: true, line: 10, self: false, ...extra });

// ---------- caption tokens ----------------------------------------------------------------------------------------

test("caption tokens: final words, words a revision rewrote, grown words once, the user's words marked", () => {
  const tokens = captionTokens([
    cap(0, "l1", "Anna", 0, "А кому ты"),
    cap(500, "l1", "Anna", 0, "Понятно. Хорошо."), // Meet rewrote the whole line: the first words were said all the same
    cap(100, "l2", "Boris", 0, "подруг"),
    cap(300, "l2", "Boris", 6, "и"), // a word that grew is one word, not two
    cap(200, "l3", "Vadim Test", 0, "привет"),
  ], new Set(["Vadim Test"]));
  const of = (spk: string) => tokens.filter((c) => c.spk === spk).map((c) => [c.w, c.t - T0, c.final, c.line]);
  // A revised position keeps the time it was first seen, as captionWords does.
  expect(of("Anna")).toEqual([["понятно", 0, true, 2], ["а", 0, false, 2], ["кому", 0, false, 2], ["ты", 0, false, 2], ["хорошо", 500, true, 2]]);
  expect(of("Boris")).toEqual([["подруги", 100, true, 1]]);
  expect(tokens.find((c) => c.spk === "Vadim Test")).toMatchObject({ w: "привет", self: true });
  expect(tokens.filter((c) => c.spk !== "Vadim Test").every((c) => !c.self)).toBe(true);
  expect(tokens.map((c) => c.t)).toEqual([...tokens.map((c) => c.t)].sort((a, b) => a - b));
});

test("word similarity: exact for short words and numbers, spelling differences in long ones", () => {
  expect(wordSim("да", "да")).toBe(1);
  expect(wordSim("да", "до")).toBe(0);
  expect(wordSim("вам", "там")).toBe(0);
  expect(wordSim("2000", "2000")).toBe(1);
  expect(wordSim("2000", "200")).toBe(0);
  expect(wordSim("андрей", "андре")).toBeCloseTo(5 / 6, 5);
  expect(wordSim("волим", "уволим")).toBeCloseTo(5 / 6, 5);
  expect(wordSim("пошарю", "пока")).toBe(0); // half the letters in common is chance
});

// ---------- alignment ---------------------------------------------------------------------------------------------

const WINDOW = { lagMs: 0, beforeMs: 1_000, afterMs: 1_500 };

test("alignment keeps both sides in order: a repeated word goes to the caption word of its own moment", () => {
  // Both caption words are in reach of both Whisper words; only the ordered pairing uses both.
  const words = [word("Да.", 1000, 1200), word("Да.", 2000, 2200)];
  const caps = [token("Anna", "да", 1300), token("Boris", "да", 2300)];
  const m = alignChannel(words, caps, WINDOW);
  expect(m.map((x) => x?.spk)).toEqual(["Anna", "Boris"]);
  expect(m.map((x) => x?.alternatives)).toEqual([["Boris"], ["Anna"]]);
});

test("alignment: a word another speaker also said in the window is ambiguous; outside the window it is not", () => {
  const words = [word("Подруги.", 1300, 1800)];
  const near = alignChannel(words, [token("Boris", "подруги", 1800), token("Anna", "подруги", 2500)], WINDOW);
  expect(near[0]).toMatchObject({ spk: "Boris", sim: 1, alternatives: ["Anna"] });
  const far = alignChannel(words, [token("Boris", "подруги", 1800), token("Anna", "подруги", 5000)], WINDOW);
  expect(far[0]).toMatchObject({ spk: "Boris", alternatives: [] });
  // A short word scores less than a long one; nothing in reach, no match.
  expect(alignChannel([word("да", 1000, 1100)], [token("Anna", "да", 1200)], WINDOW)[0]!.score).toBeCloseTo(0.4, 5);
  expect(alignChannel([word("да", 1000, 1100)], [token("Anna", "да", 9000)], WINDOW)[0]).toBeNull();
});

test("the offset is measured from confident matches, then the narrow window keeps another speaker's word out", () => {
  // Anna speaks 40 distinct long words on one channel, her captions 400 ms behind; Boris interjects "подруги", and
  // Anna's own caption holds the same word 2.3 s later: in reach of the wide window, not of the narrow one.
  const words: SttWord[] = [], caps: CapToken[] = [];
  for (let k = 0; k < 40; k += 1) {
    words.push(word(`номер${k}`, k * 1000, k * 1000 + 300));
    caps.push(token("Anna", `номер${k}`, k * 1000 + 150 + 400));
  }
  words.push(word("Подруги.", 50_000, 50_400));
  caps.push(token("Boris", "подруги", 50_600), token("Anna", "подруги", 52_500));
  caps.sort((a, b) => a.t - b.t);
  const seg = { stream: "source-2", t0: T0, t1: T0 + 50_400, text: "", words };
  const wide = alignChannels([seg], caps, { lagMs: 0, beforeMs: 2_000, afterMs: 4_000, minMatches: 1_000, narrowBeforeMs: 1_000, narrowAfterMs: 1_500 });
  expect(wide.offset).toMatchObject({ measured: false, centerMs: 0 });
  expect(wide.aligned.get("source-2")!.at(-1)!.match!.alternatives.length).toBe(1);
  const narrow = alignChannels([seg], caps, { lagMs: 0, beforeMs: 2_000, afterMs: 4_000, minMatches: 30, narrowBeforeMs: 1_000, narrowAfterMs: 1_500 });
  expect(narrow.offset).toEqual({ centerMs: 400, matches: 40, measured: true });
  expect(narrow.aligned.get("source-2")!.at(-1)!.match).toMatchObject({ spk: "Boris", alternatives: [] });
});

// ---------- phrases -----------------------------------------------------------------------------------------------

const match = (spk: string, w: string, extra: Partial<WordMatch> = {}): WordMatch =>
  ({ j: 0, spk, self: false, w, t: T0, final: true, line: 10, sim: 1, score: Math.min(1, w.length / 5), alternatives: [], ...extra });
const aw = (w: string, t0: number, m: WordMatch | null): AlignedWord => ({ word: word(w, t0, t0 + 200), match: m });

test("phrases are cut at pauses a speaker change needs", () => {
  const ws = [word("a", 0, 200), word("b", 300, 500), word("c", 1300, 1500), word("d", 1700, 1900)];
  expect(phraseStarts(ws, 700)).toEqual([0, 2]);
  expect(phraseStarts(ws, 900)).toEqual([0]);
});

test("a phrase's speaker: enough evidence of one person, chance matches and echoes dropped, two people nobody", () => {
  const anna = [aw("Подруги", 0, match("Anna", "подруги"))];
  expect(phraseSpeaker(anna)).toBe("Anna");
  // One short word in someone's long caption line is not enough; in a caption line of its own it is.
  expect(phraseSpeaker([aw("Да", 0, match("Anna", "да"))])).toBeNull();
  expect(phraseSpeaker([aw("Да", 0, match("Anna", "да", { line: 1 }))])).toBe("Anna");
  // A weak match of someone else in the phrase is chance.
  expect(phraseSpeaker([...anna, aw("да", 300, match("Boris", "да"))])).toBe("Anna");
  // Someone repeating the speaker's words mid-phrase (Boris between two stretches of Anna) is an echo.
  expect(phraseSpeaker([aw("почему", 0, match("Anna", "почему")), aw("согласен", 300, match("Boris", "согласен")),
    aw("вторым", 600, match("Anna", "вторым"))])).toBe("Anna");
  // Two people each with real evidence in one phrase: nobody.
  expect(phraseSpeaker([...anna, aw("давайте", 300, match("Boris", "давайте"))])).toBeNull();
  // Ambiguous matches and the user's own caption words name nobody.
  expect(phraseSpeaker([aw("Подруги", 0, match("Anna", "подруги", { alternatives: ["Boris"] }))])).toBeNull();
  expect(phraseSpeaker([aw("Привет", 0, match("Vadim Test", "привет", { self: true }))])).toBeNull();
  expect(NAMING).toEqual({ minSwitchMs: 700, minEvidence: 1, shortLine: 2 });
});

const turn = (stream: string, t0: number, t1: number, text: string, name: string | null): Turn =>
  ({ stream, t0: T0 + t0, t1: T0 + t1, text, name, via: name === null ? "unknown" : "captions", conf: name === null ? 0 : 0.8 });

test("turns take their phrases' names: unnamed ones named or split, a contradicted name replaced, the rest kept", () => {
  const S = "source-3";
  const aligned = new Map<string, AlignedWord[]>([[S, [
    // Anna's named turn, then her unmatched "ну вот" 300 ms later: one phrase, hers.
    aw("Смотрите,", 0, match("Anna", "смотрите")), aw("отчеты", 300, match("Anna", "отчеты")),
    aw("Ну", 800, null), aw("вот.", 1000, null),
    // An unnamed turn of two phrases: Boris, then (after 1 s) Anna.
    aw("Подруги?", 3000, match("Boris", "подруги")), aw("Подруги.", 4200, match("Anna", "подруги")),
    // A turn named Boris whose words are Anna's.
    aw("Правильно.", 7000, match("Anna", "правильно")),
    // An unnamed turn with no matches.
    aw("Эм...", 9000, null),
    // An unnamed turn with evidence whose text has a word without timing.
    aw("Большое", 11_000, match("Boris", "большое")),
  ]]]);
  const turns = [
    turn(S, 0, 500, "Смотрите, отчеты", "Anna"), turn(S, 800, 1200, "Ну вот.", null),
    turn(S, 3000, 4400, "Подруги? Подруги.", null), turn(S, 7000, 7200, "Правильно.", "Boris"),
    turn(S, 9000, 9200, "Эм...", null), turn(S, 11_000, 11_200, "Большое спасибо.", null),
  ];
  const out = nameByPhrases(turns, aligned);
  expect(out.map((t) => [t.text, t.name, t.via])).toEqual([
    ["Смотрите, отчеты", "Anna", "captions"],
    ["Ну вот.", "Anna", "words"],
    ["Подруги?", "Boris", "words"],
    ["Подруги.", "Anna", "words"],
    ["Правильно.", "Anna", "words"],
    ["Эм...", null, "unknown"],
    ["Большое спасибо.", null, "unknown"],
  ]);
  expect(out[2]).toMatchObject({ t0: T0 + 3000, t1: T0 + 3200 });
  // A turn on a stream without words stays as it is.
  expect(nameByPhrases([turn("source-9", 0, 100, "Да.", null)], aligned)).toEqual([turn("source-9", 0, 100, "Да.", null)]);
});

// A device nobody could name (attribution.ts unnamedKey): its caption words take part like anyone's, and name nobody.
test("a device nobody could name: its phrase is nobody's, whatever its turn's name; in a named speaker's phrase, nobody's either", () => {
  const S = "source-2", BORIS = unnamedKey("spaces/s/devices/3");
  const aligned = new Map<string, AlignedWord[]>([[S, [
    aw("Хорошо.", 0, match(BORIS, "хорошо")),
    // Anna 1.3 s later, and Boris again with less than a speaker change's pause after her: one phrase of two people.
    aw("Хорошо,", 1500, match("Anna", "хорошо")), aw("решено.", 1800, match("Anna", "решено")),
    aw("Сервер", 2300, match(BORIS, "сервер")), aw("упал.", 2600, match(BORIS, "упал")),
  ]]]);
  expect(phraseSpeaker(aligned.get(S)!.slice(0, 1))).toBe(BORIS);
  expect(phraseSpeaker(aligned.get(S)!.slice(1))).toBeNull();
  const out = nameByPhrases([turn(S, 0, 200, "Хорошо.", "Anna"), turn(S, 1500, 2000, "Хорошо, решено.", "Anna"), turn(S, 2300, 2800, "Сервер упал.", null)], aligned);
  expect(out.map((t) => [t.text, t.name, t.via])).toEqual([
    ["Хорошо.", null, "unknown"], // the segments gave it Anna's name; its words are Boris's
    ["Хорошо, решено.", "Anna", "captions"], // the phrase names nobody: the turns keep their names
    ["Сервер упал.", null, "unknown"],
  ]);
  // Nobody is on a remote channel by it.
  expect(remotePhrases(aligned)).toEqual(new Map());
});

// The pipeline names from the call's structure first (attribution.ts nameFromContext) and from the words last: the
// words' name wins where they give one, and the structure's stands, via and all, where they say nothing.
test("a name from the call's structure stands where the words say nothing, and yields where they name someone", () => {
  const S = "source-2";
  const aligned = new Map<string, AlignedWord[]>([[S, [
    aw("Эм...", 0, null),
    aw("Правильно.", 3000, match("Boris", "правильно")),
    aw("Да,", 6000, match("Anna", "да", { line: 1 })), aw("да.", 6200, match("Anna", "да", { line: 1, alternatives: ["Boris"] })),
  ]]]);
  const context = (t0: number, t1: number, text: string, name: string): Turn => ({ ...turn(S, t0, t1, text, name), via: "context", conf: 0.5 });
  const out = nameByPhrases([context(0, 200, "Эм...", "Anna"), context(3000, 3200, "Правильно.", "Anna"), context(6000, 6400, "Да, да.", "Anna")], aligned);
  expect(out.map((t) => [t.text, t.name, t.via])).toEqual([
    ["Эм...", "Anna", "context"], // no word evidence: the structure's name stands
    ["Правильно.", "Boris", "words"], // Boris's caption words: the words have the last say
    ["Да, да.", "Anna", "context"], // the words agree with it
  ]);
});

// ---------- the user's microphone ---------------------------------------------------------------------------------

test("the microphone's caption words: the user's own under the user's name, the ones a remote channel matched left out", () => {
  const caps = [token("Anna", "отчеты", 1000), token("Vadim Test", "привет", 1500, { self: true }), token("Maksim", "бюджет", 2000),
    token("Anna", "квартал", 2500), token(unnamedKey("spaces/s/devices/3"), "сервер", 3000)];
  const remote = new Map<string, AlignedWord[]>([["source-2", [
    aw("Отчеты", 900, match("Anna", "отчеты", { j: 0 })),
    aw("Квартал", 2400, match("Anna", "квартал", { j: 3, alternatives: ["Maksim"] })), // ambiguous: still claimed
    aw("Привет", 1400, match("Vadim Test", "привет", { j: 1, self: true })), // the user's own word: claims nothing
  ]]]);
  expect([...claimedCaptions(remote)].sort()).toEqual([0, 3]);
  // The phrase her unambiguous match names; the ambiguous match and the user's own word name nobody.
  expect(remotePhrases(remote)).toEqual(new Map([["Anna", 1]]));
  // A device nobody could name has no words here: a phrase of the microphone they named would go to nobody.
  expect(micTokens(caps, claimedCaptions(remote), "Vadim Test").map((c) => [c.spk, c.w, c.self])).toEqual([["Vadim Test", "привет", false], ["Maksim", "бюджет", false]]);
});

const selfTurn = (t0: number, t1: number, text: string): Turn => ({ stream: "self", t0: T0 + t0, t1: T0 + t1, text, name: "Vadim Test", via: "self", conf: 1 });

test("a room-mate named on enough of the microphone's phrases takes them; the rest stays the user's", () => {
  const me = (w: string) => match("Vadim Test", w);
  const mk = (w: string) => match("Maksim Test", w);
  const phrases: [number, [string, WordMatch | null][]][] = [
    [0, [["Привет,", me("привет")], ["коллеги.", me("коллеги")]]],
    [3000, [["Бюджет", mk("бюджет")], ["квартала", mk("квартала")]]],
    [6000, [["Сдвинем", mk("сдвинем")], ["сроки.", null]]],
    [9000, [["Проверим", mk("проверим")], ["отчеты.", mk("отчеты")]]],
    [12_000, [["Согласен,", me("согласен")], ["наверное.", mk("наверное")]]], // both of them: nobody, so the user
    [15_000, [["Хорошо.", null]]],
  ];
  const aligned = (keep: (t0: number) => boolean) => new Map([["self", phrases.filter(([t0]) => keep(t0))
    .flatMap(([t0, ws]) => ws.map(([w, m], k) => aw(w, t0 + k * 300, m)))]]);
  const turns = (keep: (t0: number) => boolean) => phrases.filter(([t0]) => keep(t0))
    .map(([t0, ws]) => selfTurn(t0, t0 + (ws.length - 1) * 300 + 200, ws.map(([w]) => w).join(" ")));
  const all = () => true;
  const r = nameSelfStream(turns(all), aligned(all), "Vadim Test", new Map());
  expect(r.phrases).toEqual({ "Maksim Test": 3 });
  expect(r.named).toEqual(["Maksim Test"]);
  expect(r.turns.map((t) => [t.text, t.name, t.via])).toEqual([
    ["Привет, коллеги.", "Vadim Test", "self"],
    ["Бюджет квартала", "Maksim Test", "words"],
    ["Сдвинем сроки.", "Maksim Test", "words"],
    ["Проверим отчеты.", "Maksim Test", "words"],
    ["Согласен, наверное.", "Vadim Test", "self"],
    ["Хорошо.", "Vadim Test", "self"],
  ]);
  expect(r.turns[1]).toMatchObject({ t0: T0 + 3000, t1: T0 + 3500, conf: 0.7 });
  // Two phrases are not enough, and nobody the remote channels name as often is named: the turns come back as they were.
  const two = (t0: number) => t0 !== 9000;
  const fewer = nameSelfStream(turns(two), aligned(two), "Vadim Test", new Map());
  expect(fewer).toEqual({ turns: turns(two), phrases: { "Maksim Test": 2 }, named: [] });
  expect(nameSelfStream(turns(all), aligned(all), "Vadim Test", new Map([["Maksim Test", 3]])).turns).toEqual(turns(all));
  expect(ROOM).toEqual({ minPhrases: 3 });
});

test("the user's own caption words in a phrase that names the room-mate stay the user's: the phrase is cut between them", () => {
  const me = (w: string, extra: Partial<WordMatch> = {}) => match("Vadim Test", w, extra);
  const mk = (w: string) => match("Maksim Test", w);
  // Each word starts at the given ms and lasts 200 ms: no pause inside a phrase reaches minSwitchMs.
  const phrases: [string, WordMatch | null, number][][] = [
    [["Бюджет", mk("бюджет"), 0], ["квартала.", mk("квартала"), 300]],
    [["Сдвинем", mk("сдвинем"), 3000], ["сроки.", mk("сроки"), 3300]],
    [["Проверим", mk("проверим"), 6000], ["отчеты.", mk("отчеты"), 6300]],
    // Between: the user's "согласен полностью" between two stretches of Maksim's, which alone would take it as his echo.
    // The pauses are all alike: the unmatched words on either side ("так", "ну") stay the user's.
    [["Давайте", mk("давайте"), 9000], ["так,", null, 9300], ["согласен", me("согласен"), 9600], ["полностью.", me("полностью"), 9900],
      ["Ну", null, 10_200], ["перенесем", mk("перенесем"), 10_500], ["демо.", mk("демо"), 10_800]],
    // Weak: the user's one word, near "Смотрю." (a caption line of its own) and so under minEvidence, right after
    // Maksim's question. The cut goes at the longest pause between his last matched word and the user's.
    [["Презентацию", mk("презентацию"), 13_000], ["готовим", mk("готовим"), 13_300], ["завтра?", null, 13_600],
      ["Да,", null, 14_300], ["я", null, 14_600], ["посмотрю.", me("смотрю", { sim: 0.75, score: 0.75, line: 1 }), 14_900]],
    // A part of Maksim's too weak to name him on its own ("да" in a long line) stays the user's too.
    [["Отлично,", mk("отлично"), 17_000], ["так", me("так"), 17_300], ["да.", mk("да"), 17_600]],
  ];
  const aligned = new Map([["self", phrases.flatMap((ws) => ws.map(([w, m, t0]) => aw(w, t0, m)))]]);
  const turns = phrases.map((ws) => selfTurn(ws[0]![2], ws.at(-1)![2] + 200, ws.map(([w]) => w).join(" ")));
  const r = nameSelfStream(turns, aligned, "Vadim Test", new Map());
  expect(r.turns.map((t) => [t.text, t.name, t.via])).toEqual([
    ["Бюджет квартала.", "Maksim Test", "words"],
    ["Сдвинем сроки.", "Maksim Test", "words"],
    ["Проверим отчеты.", "Maksim Test", "words"],
    ["Давайте", "Maksim Test", "words"],
    ["так, согласен полностью. Ну", "Vadim Test", "self"],
    ["перенесем демо.", "Maksim Test", "words"],
    ["Презентацию готовим завтра?", "Maksim Test", "words"],
    ["Да, я посмотрю.", "Vadim Test", "self"],
    ["Отлично,", "Maksim Test", "words"],
    ["так да.", "Vadim Test", "self"],
  ]);
  expect(r.turns[7]).toMatchObject({ t0: T0 + 14_300, t1: T0 + 15_100, conf: 1 });
  // A phrase cut this way still counts for Maksim: his own part of it names him.
  expect(r.phrases).toEqual({ "Maksim Test": 6 });
  expect(r.named).toEqual(["Maksim Test"]);
});

test("remote speech the microphone heard as echo is not named after its speaker, who is on a remote channel", () => {
  // Irina talks on source-2 three times. Whisper on her channel got only the first word of each phrase right; the
  // microphone heard her through the user's speakers and got the other two: those caption words are unclaimed.
  const said = [["отчеты", "квартал", "бюджет"], ["релизы", "сроки", "задачи"], ["дизайн", "клиент", "сервер"]];
  const caps: CapToken[] = [], remote: SttWord[] = [], mic: SttWord[] = [];
  said.forEach((ws, p) => ws.forEach((w, k) => {
    const t = p * 5000 + k * 500;
    caps.push(token("Irina Test", w, t + 400, { key: `irina-${p}`, line: 3 }));
    remote.push(word(k === 0 ? w : "ммм", t, t + 400));
    if (k > 0) mic.push(word(w, t + 30, t + 430));
  }));
  const opts = { lagMs: 400, ...ALIGN, ...NARROW };
  const onRemote = alignChannels([{ stream: "source-2", t0: T0, t1: T0 + 11_000, text: "", words: remote }], caps, opts).aligned;
  expect(remotePhrases(onRemote)).toEqual(new Map([["Irina Test", 3]]));
  const heard = alignChannels([{ stream: "self", t0: T0, t1: T0 + 11_000, text: "", words: mic }], micTokens(caps, claimedCaptions(onRemote), "Vadim Test"), opts).aligned;
  const turns = said.map((ws, p) => selfTurn(p * 5000 + 530, p * 5000 + 1430, `${ws[1]} ${ws[2]}`));
  // Her words name all three phrases: without the rule the echo would become a second copy of her speech.
  expect(nameSelfStream(turns, heard, "Vadim Test", new Map()).named).toEqual(["Irina Test"]);
  const guarded = nameSelfStream(turns, heard, "Vadim Test", remotePhrases(onRemote));
  expect(guarded).toEqual({ turns, phrases: { "Irina Test": 3 }, named: [] });
});

test("a room-mate's word a remote channel matched by chance does not rule them out: phrases are weighed, not words", () => {
  // Anna (remote, source-2) asks "Сделаем в четверг, да?", and her caption line drops the "да"; Maksim, in the user's
  // room, answers "Да, давай." right after, and his caption's "да" is the only one in reach of hers. Later Anna's lone
  // "Да." her captions missed comes right before Maksim's own. Both match Maksim's captions with nobody else in the
  // window; the first names nobody inside Anna's phrase, the second names a phrase of its own.
  const caps: CapToken[] = [], remote: SttWord[] = [], mic: SttWord[] = [];
  const say = (into: SttWord[], ws: string[], from: number) => ws.forEach((w, k) => into.push(word(w, from + k * 400, from + k * 400 + 350)));
  const caption = (spk: string, key: string, ws: string[], from: number) =>
    ws.forEach((w, k) => caps.push(token(spk, w, from + k * 400 + 400, { key, line: ws.length })));
  say(remote, ["Отчеты", "загружены", "полностью."], 0);
  caption("Anna Test", "a1", ["отчеты", "загружены", "полностью"], 0);
  say(remote, ["Сделаем", "в", "четверг,", "да?"], 5000);
  caption("Anna Test", "a2", ["сделаем", "в", "четверг"], 5000);
  say(mic, ["Да,", "давай."], 6950);
  caption("Maksim Test", "m1", ["да", "давай"], 6950);
  say(remote, ["Да."], 12_000);
  say(mic, ["Да."], 12_700);
  caption("Maksim Test", "m2", ["да"], 12_700);
  // Maksim's own phrases, heard far off in the user's microphone and captioned by his laptop.
  [["Бюджет", "квартала", "утвердили."], ["Сроки", "релиза", "сдвигаются."], ["Дизайн", "макетов", "готов."]].forEach((ws, p) => {
    say(mic, ws, 20_000 + p * 5000);
    caption("Maksim Test", `m${p + 3}`, ws.map((w) => normText(w)), 20_000 + p * 5000);
  });
  caps.sort((a, b) => a.t - b.t);
  const opts = { lagMs: 400, ...ALIGN, ...NARROW };
  const onRemote = alignChannels([{ stream: "source-2", t0: T0, t1: T0 + 13_000, text: "", words: remote }], caps, opts).aligned;
  expect(onRemote.get("source-2")!.filter((x) => x.match?.spk === "Maksim Test").map((x) => [x.word.w, x.match!.alternatives])).toEqual([["да?", []], ["Да.", []]]);
  expect(remotePhrases(onRemote)).toEqual(new Map([["Anna Test", 1], ["Maksim Test", 1]]));
  const heard = alignChannels([{ stream: "self", t0: T0, t1: T0 + 33_000, text: "", words: mic }], micTokens(caps, claimedCaptions(onRemote), "Vadim Test"), opts).aligned;
  const turns = phraseStarts(mic, NAMING.minSwitchMs).map((from, n, starts) => {
    const ws = mic.slice(from, starts[n + 1] ?? mic.length);
    return selfTurn(ws[0]!.t0 - T0, ws.at(-1)!.t1 - T0, ws.map((w) => w.w).join(" "));
  });
  const r = nameSelfStream(turns, heard, "Vadim Test", remotePhrases(onRemote));
  expect(r.phrases).toEqual({ "Maksim Test": 4 });
  expect(r.named).toEqual(["Maksim Test"]);
  expect(r.turns.map((t) => [t.text, t.name])).toEqual([
    ["Да, давай.", "Maksim Test"],
    ["Да.", "Vadim Test"], // its caption word went to Anna's channel
    ["Бюджет квартала утвердили.", "Maksim Test"],
    ["Сроки релиза сдвигаются.", "Maksim Test"],
    ["Дизайн макетов готов.", "Maksim Test"],
  ]);
  // Named on the remote channels as often as in the microphone (the echo above), a person is on one; less often, not.
  expect(nameSelfStream(turns, heard, "Vadim Test", new Map([["Maksim Test", 3]])).named).toEqual(["Maksim Test"]);
  expect(nameSelfStream(turns, heard, "Vadim Test", new Map([["Maksim Test", 4]])).named).toEqual([]);
});

test("the pipeline hands every remote segment's words to the names step; without captions no name changes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gmc2-words-"));
  try {
    writeSyntheticCall(dir);
    const r = await processCall(dir, { apiKey: "", selfName: "Probe Self", language: "ru", transcribe: fakeTranscribe() });
    const { words, unnamed } = r.debug.names as { words: Record<string, unknown>; unnamed: Record<string, number> };
    const remote = r.transcript!.turns.filter((t) => t.stream !== "self");
    expect(remote.length).toBeGreaterThan(0);
    expect(words).toMatchObject({ captionTokens: 0, rewritten: 0, own: 0, turns: 0 });
    expect(unnamed).toEqual({ segments: 0, context: 0, words: 0 });
    expect(words.segments).toBe(remote.length);
    expect(words.offset).toMatchObject({ measured: false, matches: 0 });
    expect(r.transcript!.turns.some((t) => t.via === "words")).toBe(false);
    expect(r.debug.names).toMatchObject({ self: null });
    expect(r.debug.captionOnly).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the words of a segment follow a filter's cut", () => {
  const ws = [{ word: " Спасибо." }, { word: " Продолжение" }, { word: " следует..." }, { word: " Да." }];
  expect(wordsOfText("Спасибо. Да.", ws, (w) => w.word)).toEqual([ws[0], ws[3]]);
  expect(wordsOfText("Пока-пока", [{ word: " Пока-пока." }], (w) => w.word)).toEqual([{ word: " Пока-пока." }]);
  expect(wordsOfText("Совсем другое", ws, (w) => w.word)).toBeNull();
});
