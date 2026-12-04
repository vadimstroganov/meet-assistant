import { expect, test } from "bun:test";
import { captionWords } from "../../src/recorder/attribution";
import { captionClock, captionItems, channelCaptions, deviceNames, storedCaptionItems } from "../../src/recorder/channel-captions";

const ev = (t: number, name: string, data: Record<string, unknown>) => ({ t, name, data });
const A = "spaces/x/devices/79", B = "spaces/x/devices/80", SELF = "spaces/x/devices/12";

const events = [
  ev(1000, "meet.captions_sub", { state: "asked", label: "captions_v2", id: 2 }),
  ev(1100, "meet.captions_sub", { state: "live", label: "captions_v2", id: 2 }),
  ev(2000, "meet.device", { d: A, name: "Anna Test", state: 3 }),
  ev(2000, "meet.device", { d: B, name: "Boris Test", state: 3 }),
  ev(6000, "meet.captions", { items: [
    { s: "own", d: A, u: 1, v: 1, x: "по", t: 5000 },
    { s: "own", d: A, u: 1, v: 2, x: "по срав", t: 5100 },
    { s: "own", d: SELF, u: 1, v: 1, x: "это я", t: 5200 },
    { s: "own", d: A, u: 1, v: 3, x: "по сравнению", t: 5600 },
  ] }),
  ev(9000, "meet.captions", { items: [
    { s: "own", d: B, u: 2, v: 4, x: "Анна, привет", t: 8000 },
    { s: "own", d: A, u: 1, v: 5, x: "по сравнению с июлем.", f: 1, t: 8500 },
    { s: "own", d: B, u: 2, v: 5, x: "Анна, привет", t: 8600 },
  ] }),
  ev(20_000, "meet.captions_sub", { state: "closed", label: "captions_v2", id: 2 }),
  ev(24_000, "meet.captions_sub", { state: "live", label: "captions_v2", id: 4 }),
];

test("channel captions become caption deltas named by device", () => {
  const out = channelCaptions(events, 60_000);
  expect(out.caps.map((c) => [c.s, c.p, c.a])).toEqual([
    ["Anna Test", 0, "по"], ["Anna Test", 2, " срав"], ["Anna Test", 7, "нению"],
    ["Boris Test", 0, "Анна, привет"], ["Anna Test", 12, " с июлем."],
  ]);
  expect(out.unnamed).toBe(1); // the local device is never listed by Meet: its captions name nobody
  expect(out.anonymous).toEqual([{ t: 5200, d: SELF }]); // but they still show that someone was talking then
  expect(out.anonymousCaps).toEqual([{ t: 5200, k: `dc-own-${SELF}-1`, s: SELF, p: 0, a: "это я" }]); // and what, under the device
  const words = captionWords(out.caps);
  expect(words.filter((w) => w.spk === "Anna Test").map((w) => [w.w, w.t])).toEqual([["по", 5000], ["сравнению", 5100], ["с", 8500], ["июлем", 8500]]);
});

test("coverage is when a subscription was live, or captions flowed", () => {
  expect(channelCaptions(events, 60_000).windows).toEqual([[1100, 20_000], [24_000, 60_000]]);
});

test("a companion device's name goes to its owner, who is the one speaking", () => {
  // Measured 2026-09-24: Ruslan's captions came from .../577, his name only from a companion .../579 that also
  // reported .../577 as its parent (then in the name field, which older builds passed through as the name).
  const P = "spaces/x/devices/";
  const names = deviceNames([
    ev(1, "meet.device", { d: `${P}579`, name: "Ruslan Test", state: 1 }),
    ev(2, "meet.device", { d: `${P}579`, name: `${P}577`, state: null }),
    ev(3, "meet.device", { d: `${P}581`, name: null, parent: `${P}573`, state: 1 }),
    ev(4, "meet.device", { d: `${P}573`, name: "Ekaterina Demo", state: 1 }),
  ]);
  expect(names.get(`${P}577`)).toBe("Ruslan Test");
  expect(names.get(`${P}579`)).toBe("Ruslan Test");
  expect(names.get(`${P}581`)).toBe("Ekaterina Demo");
  expect([...names.values()].some((n) => n.startsWith("spaces/"))).toBe(false);
});

test("tiles name the devices the channel did not", () => {
  const P = "spaces/x/devices/";
  const names = deviceNames([
    ev(1, "meet.device", { d: `${P}569`, name: "Oleg Test", state: 1 }),
    ev(2, "roster", { names: ["Alena Test", "Oleg Test", "Vadim Test"], devices: { [`${P}572`]: "Alena Test", [`${P}569`]: "Oleg (tile)", "bogus": "X" } }),
  ]);
  expect(names.get(`${P}572`)).toBe("Alena Test");
  expect(names.get(`${P}569`)).toBe("Oleg Test"); // the channel's name wins
  expect(names.has("bogus")).toBe(false);
});

// ---------------- Meet UI labels and the user's own device ----------------------------------------------------------
// Call mufbr01z-c1fef9 (2026-09-24, the host page, guests admitted from the people panel): the rosters exactly as
// stored, the space id shortened. Opening the panel put its labels on every device, the last roster winning, so the
// user's own device ended up named "Дополнительные действия" and the guests "Посетитель".
const D = "spaces/x/devices/";
const NOT_SIGNED_IN = "Этот пользователь не вошел в аккаунт Google. Он может быть не тем, за кого себя выдает.";
const MORE = "Дополнительные действия", VISITOR = "Посетитель";
const T = 1_790_241_831_990;
const mufbr01z = [
  ev(T, "call.joined", { code: "def-ghij-klm", title: "def-ghij-klm", selfName: "Vadim Test" }),
  ev(T, "roster", { names: ["Vadim Test"], devices: { [`${D}450`]: "Vadim Test" } }),
  ev(T + 20_137, "meet.device", { d: `${D}453`, name: "Boris Test", parent: null, state: 3 }),
  ev(T + 81_361, "roster", { names: ["Vadim Test", NOT_SIGNED_IN, MORE], devices: { [`${D}450`]: MORE, [`${D}453`]: NOT_SIGNED_IN } }),
  ev(T + 101_416, "roster", { names: ["Boris Test", "Vadim Test", MORE, VISITOR], devices: { [`${D}453`]: VISITOR, [`${D}450`]: MORE } }),
  ev(T + 108_049, "meet.device", { d: `${D}454`, name: "Anna Test", parent: null, state: 3 }),
  ev(T + 108_440, "roster", { names: ["Boris Test", "Vadim Test", NOT_SIGNED_IN, MORE, VISITOR],
    devices: { [`${D}453`]: VISITOR, [`${D}450`]: MORE, [`${D}454`]: NOT_SIGNED_IN } }),
  ev(T + 161_220, "roster", { names: ["Boris Test", "Vadim Test", MORE, VISITOR], devices: { [`${D}453`]: VISITOR, [`${D}450`]: MORE, [`${D}454`]: VISITOR } }),
  ev(T + 161_487, "roster", { names: ["Boris Test", "Anna Test", "Vadim Test", MORE, VISITOR],
    devices: { [`${D}453`]: VISITOR, [`${D}454`]: VISITOR, [`${D}450`]: MORE } }),
  ev(T + 370_393, "roster", { names: [MORE, VISITOR], devices: { [`${D}450`]: MORE, [`${D}454`]: VISITOR, [`${D}453`]: VISITOR } }),
  ev(T + 406_779, "roster", { names: [] }),
];

test("labels never name a device nor replace a name (replay of mufbr01z)", () => {
  expect(Object.fromEntries(deviceNames(mufbr01z))).toEqual({
    [`${D}450`]: "Vadim Test",   // the first good tile name stays
    [`${D}453`]: "Boris Test",  // the guests are named by the channel only
    [`${D}454`]: "Anna Test",
  });
  // Without the channel the guests stay unnamed: a badge or a tooltip is never a name.
  const tilesOnly = deviceNames(mufbr01z.filter((e) => e.name !== "meet.device"));
  expect(Object.fromEntries(tilesOnly)).toEqual({ [`${D}450`]: "Vadim Test" });
  // A presentation tile takes its owner's name.
  expect(deviceNames([ev(1, "roster", { names: [], devices: { [`${D}580`]: "Ruslan Test (показ)" } })]).get(`${D}580`)).toBe("Ruslan Test");
});

// Meet sends captions for the local device too (1:1 call mufay1vw had two caption devices).
const said = (d: string, u: number, x: string, t: number) => ({ s: "own", d, u, v: 1, x, t });
const withCaptions = (roster: Record<string, unknown>) => [
  ev(T, "meet.captions_sub", { state: "live", label: "captions_v2", id: 2 }),
  ev(T + 1, "roster", roster),
  ev(T + 2, "meet.device", { d: `${D}453`, name: "Boris Test", state: 3 }),
  ev(T + 9000, "meet.captions", { items: [
    said(`${D}450`, 1, "Коллеги, давайте начнём с релиза", T + 5000),
    said(`${D}453`, 2, "Да, релиз готов к выкатке", T + 8000),
    said(`${D}450`, 1, "Коллеги, давайте начнём с релиза.", T + 8500),
  ] }),
];

test("the user's own device is never a remote speaker", () => {
  // The page says which device is the user's, whatever its tile read.
  const marked = channelCaptions(withCaptions({ names: [MORE], devices: { [`${D}450`]: MORE }, self: `${D}450` }), T + 60_000, "Vadim Test");
  expect(marked.caps.map((c) => [c.s, c.a])).toEqual([["Boris Test", "Да, релиз готов к выкатке"]]);
  expect(marked).toMatchObject({ self: [`${D}450`], selfRevisions: 2, unnamed: 0 });
  // The user's own captions are kept apart, under the user's name: they only ever compete for a remote word.
  expect(marked.selfCaps.map((c) => c.s)).toEqual(["Vadim Test", "Vadim Test"]);
  // Rosters from before the self field: the device named like the user.
  const byName = channelCaptions(withCaptions({ names: ["Vadim Test"], devices: { [`${D}450`]: "Vadim Test" } }), T + 60_000, "Vadim Test");
  expect(byName.caps.map((c) => c.s)).toEqual(["Boris Test"]);
  expect(byName).toMatchObject({ self: [`${D}450`], selfRevisions: 2 });
  // Callers that do not pass the user's name keep today's behaviour.
  const legacy = channelCaptions(withCaptions({ names: ["Vadim Test"], devices: { [`${D}450`]: "Vadim Test" } }), T + 60_000);
  expect(legacy.caps.map((c) => c.s)).toEqual(["Vadim Test", "Boris Test", "Vadim Test"]);
  expect(legacy).toMatchObject({ self: [], selfRevisions: 0 });
  // An unnamed device nobody marked stays unnamed, as before.
  expect(channelCaptions(events, 60_000, "Vadim Test")).toMatchObject({ unnamed: 1, selfRevisions: 0, self: [] });
});

// Many devices are named only by their tile (muff7q29: 452 and 455; muf8t6af: 572, 574, 576 and 578 before a manual
// repair), so a tile name the filter drops takes that person's captions with it.
test("a device named only by its tile keeps its captions, initials included", () => {
  for (const tile of ["Alena T.", "Иванов И.И.", "Martin Luther King Jr.", "Alena Test"]) {
    const out = channelCaptions([
      ev(T, "meet.captions_sub", { state: "live", label: "captions_v2", id: 2 }),
      ev(T + 1, "roster", { names: [tile, "Oleg Test"], devices: { [`${D}572`]: tile, [`${D}569`]: "Oleg Test" } }),
      ev(T + 9000, "meet.captions", { items: [said(`${D}572`, 1, "привет всем", T + 5000), said(`${D}569`, 2, "да", T + 6000)] }),
    ], T + 60_000, "Vadim Test");
    expect([tile, out.caps.map((c) => c.s), out.unnamed]).toEqual([tile, [tile, "Oleg Test"], 0]);
  }
});

test("a control's tooltip in an old roster never names a device (mufhg3ie)", () => {
  // Measured 2026-09-24: the extension of that day read the fullscreen control's tooltip as the name of device 515.
  const names = deviceNames([
    ev(T, "roster", { names: ["Ruslan Demo", "Полноэкранный режим"], devices: { [`${D}509`]: "Ruslan Demo", [`${D}515`]: "Полноэкранный режим" } }),
    ev(T + 5000, "roster", { names: ["Ruslan Demo", "Vadim Test"], devices: { [`${D}509`]: "Ruslan Demo", [`${D}515`]: "Vadim Test" } }),
  ]);
  expect(Object.fromEntries(names)).toEqual({ [`${D}509`]: "Ruslan Demo", [`${D}515`]: "Vadim Test" });
});

// Measured in a 60-minute call on 2026-09-24: a screen share opened a second connection whose captions channel had the
// same label and id; its "asked" at 2 min and "ended" at 3 min closed the first subscription's coverage, and 229 of
// 433 turns came out as "Speaker N" although captions flowed all hour.
const shareSubs = (sub: (n: number) => Record<string, unknown>) => [
  ev(0, "meet.captions_sub", { state: "live", label: "captions_v2", id: 125, ...sub(1) }),
  ev(120_000, "meet.captions_sub", { state: "asked", label: "captions_v2", id: 125, ...sub(2) }),
  ev(121_000, "meet.captions_sub", { state: "live", label: "captions_v2", id: 125, ...sub(2) }),
  ev(193_000, "meet.captions_sub", { state: "ended", label: "captions_v2", id: 125, ...sub(2) }),
  ev(3_578_000, "meet.captions_sub", { state: "ended", label: "captions_v2", id: 125, ...sub(1) }),
];

test("a second connection's captions channel does not end the first one's coverage", () => {
  expect(channelCaptions(shareSubs((n) => ({ sub: n })), 3_600_000).windows).toEqual([[0, 3_578_000]]);
});

test("without subscription numbers, captions that arrived still count as coverage", () => {
  const flow = [300_000, 305_000, 320_000, 2_000_000, 2_010_000].map((t) => ev(t, "meet.captions", { items: [{ s: "meet", d: A, u: t, v: 1, x: "да", t }] }));
  expect(channelCaptions([...shareSubs(() => ({})), ...flow], 3_600_000).windows).toEqual([
    [0, 120_000], [121_000, 193_000], [300_000, 321_000], [2_000_000, 2_011_000],
  ]);
});

// ---------------- Meet's clock against the page's -------------------------------------------------------------------
// A flush a second (meet-channels.ts) with a revision of Anna's dated `fresh(k)` ms before it on the page's clock and
// an older one of Boris's. `skew` is Meet's clock minus the page's (at flush k); the flushes `rewrites` names carry only
// a line Meet rewrote half a minute later; the flushes `arrived` names hold revisions the page dated itself on arrival
// (no time of Meet's), 0-1 s before the flush, and `alsoArrived` adds one of those to every flush; `tagged`: the page
// tagged the revisions Meet dated (`o`).
const named = [ev(T - 1000, "meet.device", { d: A, name: "Anna Test", state: 1 }), ev(T - 1000, "meet.device", { d: B, name: "Boris Test", state: 1 })];
interface FlushOptions {
  fresh?: (k: number) => number; rewrites?: (k: number) => boolean; arrived?: (k: number) => boolean; alsoArrived?: boolean; tagged?: boolean;
}
function flushes(n: number, skew: number | ((k: number) => number), o: FlushOptions = {}) {
  const out = [...named];
  for (let k = 0; k < n; k++) {
    const at = T + k * 1000, skewMs = typeof skew === "number" ? skew : skew(k), meet = o.tagged ? { o: 1 } : {};
    const arrival = at - ((k * 137) % 1000), dated = at - (o.fresh?.(k) ?? 250 + (k % 7) * 100) + skewMs;
    const items: Record<string, unknown>[] = o.rewrites?.(k)
      ? [{ s: "meet", d: B, u: 100 + k, v: 9, x: "исправлено", f: 1, t: at - 30_000 + skewMs, ...meet }]
      : o.arrived?.(k)
        ? [{ s: "meet", d: A, u: k, v: 1, x: `слово${k}`, t: arrival }, { s: "meet", d: B, u: 200 + k, v: 1, x: "да", t: arrival - 700 }]
        : [{ s: "meet", d: A, u: k, v: 1, x: `слово${k}`, t: dated, ...meet }, { s: "meet", d: B, u: 200 + k, v: 1, x: "да", t: dated - 700, ...meet }];
    if (o.alsoArrived) items.push({ s: "meet", d: B, u: 300 + k, v: 1, x: "ага", t: arrival });
    out.push(ev(at, "meet.captions", { items }));
  }
  return out;
}
const shifts = (events: ReturnType<typeof flushes>) => captionClock(events).moved.map((m) => m.shiftMs);

test("a clock in step with Meet's reads the captions exactly as stored", () => {
  for (const skewMs of [0, 400, -500]) {
    const events = flushes(40, skewMs);
    expect([skewMs, captionClock(events).moved]).toEqual([skewMs, []]);
    expect(captionItems(events)).toEqual(storedCaptionItems(events));
    const out = channelCaptions(events, T + 60_000);
    expect(out.caps[0]).toMatchObject({ s: "Boris Test", t: T - 950 + skewMs });
    expect(out.clock.moved).toEqual([]);
  }
});

test("Meet's times are put on the page's clock when the laptop's is off Meet's", () => {
  for (const skewMs of [-2000, -1200, 4000, 30_000]) {
    const events = flushes(40, skewMs);
    // The tenth of the flushes whose freshest revision was dated closest: 250 ms before it, less a normal delivery.
    const clock = captionClock(events);
    expect([skewMs, clock.moved]).toEqual([skewMs, [{ from: T, to: T + 39_000, shiftMs: -skewMs - 50 }]]);
    expect(captionItems(events).map((i) => i.t)).toEqual(storedCaptionItems(events).map((i) => i.t - skewMs - 50));
    const out = channelCaptions(events, T + 60_000);
    expect(out.clock).toEqual(clock);
    expect(out.caps.filter((c) => c.s === "Anna Test").slice(0, 2).map((c) => c.t)).toEqual([T - 300, T + 1000 - 400]);
  }
});

test("lines Meet rewrote later, and a few revisions dated on arrival, do not hide the clock", () => {
  // A third of the flushes carry only a line rewritten 30 s later; or two flushes in a row in every ten do.
  for (const rewrites of [(k: number) => k % 3 === 0, (k: number) => k % 10 < 2]) {
    expect(shifts(flushes(60, 0, { fresh: () => 250, rewrites }))).toEqual([]);
    expect(shifts(flushes(60, -2000, { fresh: () => 250, rewrites }))).toEqual([1950]);
  }
  // One flush in twenty holds a revision the page dated on arrival.
  expect(shifts(flushes(60, -2000, { fresh: () => 250, arrived: (k) => k % 20 === 0 }))).toEqual([1950]);
});

test("too few flushes, or captions all dated on arrival, are read as stored", () => {
  expect(shifts(flushes(19, -2000))).toEqual([]);
  expect(shifts(flushes(20, -2000))).toEqual([1950]);
  // captions_v2 carries no time of Meet's: the page dates each revision when it comes, on its own clock.
  const arrival = flushes(60, -2000, { arrived: () => true });
  expect(shifts(arrival)).toEqual([]);
  expect(captionItems(arrival)).toEqual(storedCaptionItems(arrival));
});

// NTP steps a clock that was off into sync mid-call (after a resume, a VPN connecting): 3 s slow of Meet's, or 2 s fast,
// for the first part of the call's flushes, in step for the rest (or the other way round).
test("a clock stepped into sync mid-call is measured per stretch: the flushes in step read exactly as stored", () => {
  const cases: [number, (k: number) => boolean][] = [
    [3000, (k) => k < 15], [3000, (k) => k < 30], [3000, (k) => k < 4], [-2000, (k) => k < 30], [-2000, (k) => k < 60],
    [3000, (k) => k >= 80], [-2000, (k) => k >= 70],
  ];
  for (const [skewMs, off] of cases) {
    const events = flushes(100, (k) => (off(k) ? skewMs : 0));
    const first = [...Array(100).keys()].find(off)!, last = [...Array(100).keys()].findLast(off)!;
    expect([skewMs, first, captionClock(events).moved]).toEqual([skewMs, first, [{ from: T + first * 1000, to: T + last * 1000, shiftMs: -skewMs - 50 }]]);
    const [items, stored] = [captionItems(events), storedCaptionItems(events)];
    // Two revisions a flush, in the order stored.
    expect(items.map((i, n) => i.t - stored[n]!.t)).toEqual(stored.map((_, n) => (off(n >> 1) ? -skewMs - 50 : 0)));
    expect(items.filter((_, n) => !off(n >> 1))).toEqual(stored.filter((_, n) => !off(n >> 1)));
  }
  // Too short to tell from a few flushes of lines rewritten later: read as stored, as before the clock was measured.
  expect(shifts(flushes(100, (k) => (k < 3 ? 3000 : 0)))).toEqual([]);
  expect(shifts(flushes(100, (k) => (k < 10 ? -2000 : 0)))).toEqual([]);
});

test("where the page tagged the revisions Meet dated, those alone are measured and moved", () => {
  // Each flush also holds a revision the page dated on arrival (captions_v2 next to Meet's "captions"). Untagged, they
  // read as a clock in step, and nothing is moved.
  expect(captionClock(flushes(40, -2000, { alsoArrived: true }))).toEqual({ moved: [], tagged: false });
  const events = flushes(40, -2000, { alsoArrived: true, tagged: true });
  expect(captionClock(events)).toEqual({ moved: [{ from: T, to: T + 39_000, shiftMs: 1950 }], tagged: true });
  // Meet's revisions go onto the page's clock; the ones the page dated on arrival are on it already.
  const stored = storedCaptionItems(events);
  expect(captionItems(events).map((i, n) => i.t - stored[n]!.t)).toEqual(stored.map((i) => (i.o === 1 ? 1950 : 0)));
});

test("the captions are read on the clock given: one measured over a whole directory reaches a part too short to measure", () => {
  const directory = flushes(40, -2000);
  const part = directory.slice(0, named.length + 12); // the part's own events: 12 flushes
  expect(shifts(part)).toEqual([]);
  const clock = captionClock(directory);
  expect(captionItems(part, clock).map((i) => i.t)).toEqual(storedCaptionItems(part).map((i) => i.t + 1950));
  expect(channelCaptions(part, T + 60_000, null, clock).caps.filter((c) => c.s === "Anna Test").slice(0, 2).map((c) => c.t)).toEqual([T - 300, T + 1000 - 400]);
});
