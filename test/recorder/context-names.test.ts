// nameFromContext: what the caption attribution left unnamed gets a name from the call's structure, only when exactly
// one person is left. Synthetic calls with lag 0; each caption word is one revision of its line.
import { expect, test } from "bun:test";
import { captionWords, nameFromContext, selfUnnamedDevices, type CapEvent, type ContextOptions, type Turn } from "../../src/recorder/attribution";
import { contextLag } from "../../src/recorder/word-align";

const T0 = 1_790_000_000_000;

/** A caption line: every word appended in its own revision at its time (ms after T0). */
function line(key: string, spk: string, words: [string, number][]): CapEvent[] {
  let text = "";
  return words.map(([w, t]) => {
    const p = text.length;
    const a = `${text ? " " : ""}${w}`;
    text += a;
    return { t: T0 + t, k: key, s: spk, p, a };
  });
}
/** Words spread evenly from `from` to `to` (ms after T0). */
const spread = (text: string, from: number, to: number): [string, number][] => {
  const ws = text.split(" ");
  return ws.map((w, i) => [w, from + ((to - from) * i) / Math.max(1, ws.length - 1)]);
};
const turn = (stream: string, from: number, to: number, text: string, name: string | null = null): Turn =>
  ({ stream, t0: T0 + from, t1: T0 + to, text, name, via: name ? "captions" : "unknown", conf: name ? 0.8 : 0 });

const LONG = "мы сейчас обсуждаем бюджет на следующий квартал и сроки релиза";
function run(turns: Turn[], caps: CapEvent[], extra: Partial<ContextOptions> = {}) {
  return nameFromContext(turns, caps, captionWords(caps), { lagMs: 0, selfLabels: new Set(), ...extra });
}

test("an interjection on another slot during someone's long named turn belongs to the other speaker captioned then", () => {
  const anna = turn("source-1", 0, 6000, LONG, "Anna Test");
  const da = turn("source-2", 2500, 3000, "Да, да.");
  const caps = [...line("a", "Anna Test", spread(LONG, 200, 5800)), ...line("b", "Boris Test", [["да", 2700], ["да", 2900]])];
  expect(run([anna, da], caps)).toMatchObject({ "only-active": 1 });
  expect(da).toMatchObject({ name: "Boris Test", via: "context", conf: 0.5 });
  expect(anna.name).toBe("Anna Test");
});

test("two speakers captioned about equally and nobody ruled out: the turn stays unnamed", () => {
  const da = turn("source-2", 2500, 3000, "Да.");
  const caps = [...line("a", "Anna Test", [["так", 2600], ["вот", 2800]]), ...line("b", "Boris Test", [["да", 2700], ["да", 2900]])];
  expect(run([da], caps)).toMatchObject({ "only-active": 0, dominant: 0 });
  expect(da.name).toBeNull();
});

test("one speaker with 4x the revisions of the next is the one", () => {
  const seg = turn("source-2", 2000, 3000, "Бюджет на квартал.");
  const anna = line("a", "Anna Test", spread("бюджет на квартал и на год вперед уже готов", 1600, 3400));
  const boris = (n: number) => line("b", "Boris Test", spread("ну да ну", 2200, 2800).slice(0, n));
  const a = { ...seg };
  run([a], [...anna, ...boris(2)]);
  expect(a).toMatchObject({ name: "Anna Test", via: "context" });
  const b = { ...seg };
  run([b], [...anna, ...boris(3)]); // 9 revisions against 3: not 4x
  expect(b.name).toBeNull();
});

test("a device nobody could name was talking: nobody is named there", () => {
  const anna = turn("source-1", 0, 6000, LONG, "Anna Test");
  const da = turn("source-2", 2500, 3000, "Да, да.");
  const caps = [...line("a", "Anna Test", spread(LONG, 200, 5800)), ...line("b", "Boris Test", [["да", 2700], ["да", 2900]])];
  run([anna, da], caps, { anonymous: [{ t: T0 + 2800, who: "spaces/x/devices/9" }] });
  expect(da.name).toBeNull();
});

test("a lone stray revision against the slot's own speaker names nobody; two revisions and no slot say otherwise do", () => {
  const lone = turn("source-2", 2500, 3000, "Ага.");
  const next = turn("source-2", 3400, 5000, "а дальше посмотрим", "Boris Test");
  run([lone, next], line("a", "Anna Test", [["так", 2600]]));
  expect(lone.name).toBeNull();
  const two = turn("source-2", 2500, 3000, "Ага.");
  run([two], line("a", "Anna Test", [["так", 2600], ["вот", 2800]]));
  expect(two.name).toBe("Anna Test");
});

test("a short named fragment on another slot does not rule its speaker out of a much longer segment", () => {
  // The caption attribution puts the long speaker's name on short interjections; one of those must not veto them.
  const text = "и нам нужно понять с какой стороны они все связаны между собой";
  const fragment = turn("source-1", 3000, 3600, "Они все связаны.", "Anna Test");
  const long = turn("source-2", 1000, 7000, text);
  const caps = line("a", "Anna Test", spread(text, 1200, 6800));
  run([fragment, long], caps);
  expect(long).toMatchObject({ name: "Anna Test", via: "context" });
});

test("nobody captioned around a pause inside one slot's speech: the slot's speaker, unless someone else talked", () => {
  const make = () => [
    turn("source-2", 0, 2000, "ну и дальше мы смотрим", "Boris Test"),
    turn("source-2", 2500, 2800, "Э-э-э."),
    turn("source-2", 3500, 6000, "как это будет работать", "Boris Test"),
  ];
  const boris = [...line("b1", "Boris Test", spread("ну и дальше мы смотрим", 100, 1500)), ...line("b2", "Boris Test", spread("как это будет работать", 3600, 5900))];
  const quiet = make();
  expect(run(quiet, boris)).toMatchObject({ slot: 1 });
  expect(quiet[1]).toMatchObject({ name: "Boris Test", via: "context" });
  // Anna said something within 2 s of the pause, on no slot we know of: it could have been her.
  const anna = line("a", "Anna Test", [["угу", 1200]]);
  const busy = make();
  run(busy, [...boris, ...anna]);
  expect(busy[1]!.name).toBeNull();
  // The same words inside Anna's own turn on another slot are that turn's speech.
  const explained = [...make(), turn("source-1", 1000, 1500, "Угу.", "Anna Test")];
  run(explained, [...boris, ...anna]);
  expect(explained[1]!.name).toBe("Boris Test");
});

test("everyone else ruled out and nobody else captioned: the one remote left, counting everyone on the tiles", () => {
  const make = () => [turn("source-1", 0, 6000, LONG, "Anna Test"), turn("source-2", 2000, 3500, "Я в отпуске на две недели.")];
  const caps = line("a", "Anna Test", spread(LONG, 200, 5800));
  const two = make();
  expect(run(two, caps, { roster: ["Anna Test", "Boris Test"] })).toMatchObject({ "sole-remaining": 1 });
  expect(two[1]).toMatchObject({ name: "Boris Test", via: "context" });
  const three = make();
  run(three, caps, { roster: ["Anna Test", "Boris Test", "Clara Test"] });
  expect(three[1]!.name).toBeNull();
});

test("the one left is a device nobody could name: nobody is named, never the device's key", () => {
  // Only Anna on the tiles; a device without a name talked 20 s later, far from the segment.
  const turns = [turn("source-1", 0, 6000, LONG, "Anna Test"), turn("source-2", 2000, 3500, "Я в отпуске на две недели.")];
  const caps = line("a", "Anna Test", spread(LONG, 200, 5800));
  const anonymous = [20_000, 20_200, 20_400].map((t) => ({ t: T0 + t, who: "spaces/x/devices/3" }));
  expect(run(turns, caps, { roster: ["Anna Test"], anonymous })).toMatchObject({ "sole-remaining": 0 });
  expect(turns[1]).toMatchObject({ name: null, via: "unknown" });
});

test("one person newly named on two slots at once: the one its slot supports keeps the name, a tie keeps neither", () => {
  const boris = line("b", "Boris Test", [["ну", 2300], ["да", 2500], ["вот", 2700]]);
  const tie = [turn("source-2", 2000, 3000, "Ну да."), turn("source-3", 2200, 3200, "Вот.")];
  run(tie, boris);
  expect(tie.map((t) => t.name)).toEqual([null, null]);
  const own = [turn("source-2", 0, 1500, "это я говорил", "Boris Test"), turn("source-2", 2000, 3000, "Ну да."), turn("source-3", 2200, 3200, "Вот.")];
  run(own, [...line("b0", "Boris Test", spread("это я говорил", 100, 1400)), ...boris]);
  expect(own.map((t) => t.name)).toEqual(["Boris Test", "Boris Test", null]);
});

test("the user's own captions are nobody's evidence, and turns outside the captions' coverage stay as they are", () => {
  const da = turn("source-2", 2500, 3000, "Да.");
  run([da], line("v", "Вы", [["да", 2600], ["да", 2800]]), { selfLabels: new Set(["Вы"]) });
  expect(da.name).toBeNull();
  const out = turn("source-2", 2500, 3000, "Да.");
  run([out], line("b", "Boris Test", [["да", 2600], ["да", 2800]]), { eligible: () => false });
  expect(out.name).toBeNull();
});

// ---------- the user's own voice ----------------------------------------------------------------------------------
// A remote slot can carry the user's voice (a second device, echo). Where nobody's captions cover a segment, the
// rules that name it (the slot's speaker, the one remote left) must not give it a remote name while the user talks.

const QUESTION = "мы обсуждали задачу про разметку вот";
/** Anna on slot A (0-3 s, captioned), then an uncaptioned segment on slot A 1 s later; Boris talks at 20 s on slot B. */
function userOnSlot() {
  const turns = [
    turn("source-1", 0, 3000, QUESTION, "Anna Test"),
    turn("source-1", 4000, 5500, "Слушайте, у меня вопрос."),
    turn("source-2", 20_000, 22_000, "а у меня другой вопрос", "Boris Test"),
  ];
  const caps = [...line("a", "Anna Test", spread(QUESTION, 200, 2800)), ...line("b", "Boris Test", spread("а у меня другой вопрос", 20_200, 21_800))];
  return { turns, caps, u: turns[1]! };
}
const revisions = (from: number, to: number, n: number) => Array.from({ length: n }, (_, i) => ({ t: T0 + from + ((to - from) * i) / Math.max(1, n - 1) }));

test("the user talking around a segment nobody's captions cover: not named after the slot's speaker", () => {
  // Nothing says the user talked: the slot keeps its speaker across the pause (the case this guards).
  const quiet = userOnSlot();
  expect(run(quiet.turns, quiet.caps)).toMatchObject({ slot: 1 });
  expect(quiet.u.name).toBe("Anna Test");
  // The user's own device captioned it, the user's microphone had speech there, or a caption speaker known as the
  // user did: nobody.
  const byCaptions = userOnSlot();
  run(byCaptions.turns, byCaptions.caps, { selfCaps: revisions(4300, 5200, 4) });
  expect(byCaptions.u).toMatchObject({ name: null, via: "unknown" });
  const byMic = userOnSlot();
  run(byMic.turns, byMic.caps, { selfSpeech: [[T0 + 4100, T0 + 5400]] });
  expect(byMic.u.name).toBeNull();
  const byLabel = userOnSlot();
  run(byLabel.turns, [...byLabel.caps, ...line("v", "Вы", spread("слушайте у меня вопрос", 4200, 5300))], { selfLabels: new Set(["Вы"]) });
  expect(byLabel.u.name).toBeNull();
  // Within 500 ms of its edges counts, further away does not.
  const edge = userOnSlot();
  run(edge.turns, edge.caps, { selfSpeech: [[T0 + 5900, T0 + 7000]] });
  expect(edge.u.name).toBeNull();
  const later = userOnSlot();
  run(later.turns, later.caps, { selfSpeech: [[T0 + 6100, T0 + 7000]], selfCaps: revisions(3200, 3400, 2) });
  expect(later.u.name).toBe("Anna Test");
});

test("the user talking: not named as the one remote left either; someone's captions on the segment still name it", () => {
  const make = () => [turn("source-1", 0, 6000, LONG, "Anna Test"), turn("source-2", 2000, 3500, "Я в отпуске на две недели.")];
  const caps = line("a", "Anna Test", spread(LONG, 200, 5800));
  const left = make();
  expect(run(left, caps, { roster: ["Anna Test", "Boris Test"] })).toMatchObject({ "sole-remaining": 1 });
  expect(left[1]!.name).toBe("Boris Test");
  const user = make();
  run(user, caps, { roster: ["Anna Test", "Boris Test"], selfSpeech: [[T0 + 2200, T0 + 3300]] });
  expect(user[1]!.name).toBeNull();
  // Boris's own caption revisions during his "Да, да." name it, whether or not the user said something then too.
  const anna = turn("source-1", 0, 6000, LONG, "Anna Test");
  const da = turn("source-2", 2500, 3000, "Да, да.");
  run([anna, da], [...caps, ...line("b", "Boris Test", [["да", 2700], ["да", 2900]])], { selfSpeech: [[T0 + 2400, T0 + 3200]], selfCaps: revisions(2600, 3000, 3) });
  expect(da).toMatchObject({ name: "Boris Test", via: "context" });
});

test("the user's own device counts as the user whether the page marked it or not", () => {
  // One call: Boris's "Да, да." during Anna's long turn, with his captions; later an uncaptioned segment right after
  // Clara on her slot. The user talks during both, and the user's device captions it: 16 revisions, all inside the
  // microphone's speech.
  const make = () => {
    const turns = [
      turn("source-1", 0, 6000, LONG, "Anna Test"),
      turn("source-2", 2500, 3000, "Да, да."),
      turn("source-3", 10_000, 13_000, "и это последний пункт на сегодня", "Clara Test"),
      turn("source-3", 14_000, 15_500, "Да, я согласен."),
    ];
    const caps = [
      ...line("a", "Anna Test", spread(LONG, 200, 5800)), ...line("b", "Boris Test", [["да", 2700], ["да", 2900]]),
      ...line("c", "Clara Test", spread("и это последний пункт на сегодня", 10_200, 12_800)),
    ];
    return { turns, caps };
  };
  const own = [...revisions(2400, 3100, 8), ...revisions(14_100, 15_400, 8)];
  const mic: [number, number][] = [[T0 + 2300, T0 + 3200], [T0 + 14_000, T0 + 15_500]];
  const names = (extra: Partial<ContextOptions>) => {
    const c = make();
    run(c.turns, c.caps, { roster: ["Anna Test", "Boris Test", "Clara Test"], ...extra });
    return c.turns.map((t) => t.name);
  };
  expect(names({})).toEqual(["Anna Test", "Boris Test", "Clara Test", "Clara Test"]); // nothing says the user talked
  const expected = ["Anna Test", "Boris Test", "Clara Test", null];
  expect(names({ selfCaps: own, selfSpeech: mic })).toEqual(expected); // the page marked the user's device
  const unmarked = own.map((r) => ({ t: r.t, who: "spaces/x/devices/7" }));
  expect(names({ anonymous: unmarked, selfSpeech: mic })).toEqual(expected); // it did not
  expect(selfUnnamedDevices(unmarked, mic)).toEqual(new Set(["spaces/x/devices/7"]));
  // A device without a name that does not follow the microphone is someone else: nobody is named where it talks.
  expect(names({ anonymous: unmarked, selfSpeech: [[T0 + 30_000, T0 + 40_000]] })).toEqual(["Anna Test", null, "Clara Test", null]);
  expect(selfUnnamedDevices(unmarked.slice(0, 14), mic).size).toBe(0); // too few revisions to tell
});

// ---------- the caption lag -----------------------------------------------------------------------------------------

test("with estimateLag unsure, the rules read the captions at the lag the word alignment measured", () => {
  const measured = { centerMs: 350, matches: 40, measured: true };
  expect(contextLag({ lagMs: 700, confident: false }, measured)).toBe(350);
  expect(contextLag({ lagMs: 300, confident: true }, measured)).toBe(300);
  expect(contextLag({ lagMs: 700, confident: false }, { centerMs: 700, matches: 5, measured: false })).toBe(700);
  // "Хорошо." on one slot, then Ekaterina's reply on another from 0.5 s after it; her captions run 350 ms behind her
  // speech. At the 700 ms placeholder her reply's first revisions land inside the segment's window and name it after
  // her; at the measured 350 ms they do not, and with two people in the call nobody is left alone to name it.
  const reply = "а мы еще обсуждали план по запуску отчётов";
  const make = () => [
    turn("source-3", 0, 1300, "Хорошо."),
    turn("source-2", 1800, 4000, reply, "Ekaterina Test"),
    turn("source-1", 20_000, 22_000, "а у меня другой вопрос", "Boris Test"),
  ];
  const caps = [...line("e", "Ekaterina Test", spread(reply, 1900 + 350, 3300 + 350)), ...line("b", "Boris Test", spread("а у меня другой вопрос", 20_350, 22_000))];
  const roster = ["Ekaterina Test", "Boris Test"];
  const placeholder = make();
  run(placeholder, caps, { lagMs: 700, roster });
  expect(placeholder[0]).toMatchObject({ name: "Ekaterina Test", via: "context" });
  const fixed = make();
  run(fixed, caps, { lagMs: contextLag({ lagMs: 700, confident: false }, measured), roster });
  expect(fixed[0]!.name).toBeNull();
});
