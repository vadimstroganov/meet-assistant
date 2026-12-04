import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { captionControl, captionLines, hasLeaveControl, meetingCode, tileEntries, tileNames } from "../../extension/src/names/meet-dom";
import { selfDevice, watchNames, type NameEvent } from "../../extension/src/names/names-watch";
import {
  attributeRemote, captionWords, containment, estimateLag, rosterRemotes, selfLabels, unnamedKey,
  type CapEvent, type Seg,
} from "../../src/recorder/attribution";
import { IN_CALL_FRESH_MS } from "../../src/recorder/finish";
import { inCallReport } from "../../src/recorder/ingest";

(globalThis as any).CSS ??= { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`) };

function meetDom(classes = { line: "nMcdL", name: "NWpY1d", text: "ygicle" }) {
  const win = new Window({ url: "https://meet.google.com/abc-defg-hij" });
  const doc = win.document as unknown as Document;
  doc.body.innerHTML = `
    <div data-participant-id="spaces/1/devices/1"><span class="notranslate"><i aria-hidden="true">mic_off</i></span><span class="notranslate">Vadim Test</span></div>
    <div data-participant-id="spaces/1/devices/2"><span class="notranslate"><i aria-hidden="true">keep</i></span><span class="notranslate">Guest Demo</span></div>
    <div data-participant-id="spaces/1/devices/3"><span class="notranslate">Elena Test</span></div>
    <div role="toolbar">
      <button jsname="RrG0hf" aria-label="Включить субтитры"><i aria-hidden="true">closed_caption_off</i></button>
      <button aria-label="Покинуть видеовстречу"><i aria-hidden="true">call_end</i></button>
    </div>
    <div role="region" aria-label="Субтитры">
      <div role="listbox"><div role="option"><img><span>English</span><div>Русский язык субтитров</div></div></div>
      <div class="${classes.line}"><div class="av"><img src="a.png"><div><span class="${classes.name}">Guest Demo</span></div></div><div class="${classes.text}">Да</div></div>
    </div>`;
  return { win, doc };
}

test("a meeting code in a Meet tab's path (also under /meet/) and in Meet's installed app (under /_meet/); nothing elsewhere", () => {
  expect(meetingCode("/abc-defg-hij")).toBe("abc-defg-hij");
  expect(meetingCode("/meet/abc-defg-hij")).toBe("abc-defg-hij");
  expect(meetingCode("/meet/abc-defg-hij/")).toBe("abc-defg-hij");
  expect(meetingCode("/_meet/abc-defg-hij")).toBe("abc-defg-hij");
  expect(meetingCode("/meet/")).toBeNull();
  expect(meetingCode("/meetx/abc-defg-hij")).toBeNull();
  expect(meetingCode("/abc-defg-hij/")).toBe("abc-defg-hij");
  expect(meetingCode("/")).toBeNull();
  expect(meetingCode("/landing")).toBeNull();
  expect(meetingCode("/lookup/abc-defg-hij")).toBeNull();
});

test("tier-1 readers: leave control, CC state by ligature, tiles without icon text, caption line", () => {
  const { doc } = meetDom();
  expect(hasLeaveControl([doc])).toBe(true);
  expect(captionControl(doc)).toMatchObject({ on: false, tier: 1 });
  expect(tileNames(doc)).toEqual(["Vadim Test", "Guest Demo", "Elena Test"]);
  const r = captionLines(doc, null);
  expect(r.lines.map((l) => [l.speaker, l.text, l.tier])).toEqual([["Guest Demo", "Да", 1]]);
});

test("rotated classes: structural tier finds the line (short text!), ignores listbox, learns selectors", () => {
  const { doc } = meetDom({ line: "q1", name: "q2", text: "q3" });
  const r = captionLines(doc, null);
  expect(r.lines.map((l) => [l.speaker, l.text, l.tier])).toEqual([["Guest Demo", "Да", 2]]);
  expect(r.learned).toEqual({ line: ".q1", speaker: ".q2", text: ".q3" });
  expect(captionLines(doc, r.learned).lines[0]!.tier).toBe(2);
});

test("watcher: join debounce, caption deltas with revisions, CC click, end on control gone", async () => {
  const { win, doc } = meetDom();
  const events: NameEvent[] = [];
  const shown: { on: boolean; at: number }[] = [];
  const stop = watchNames({ win: win as any, emit: (e) => events.push(e), configuredSelfName: "Vadim Test",
    captionsPolicy: () => "group", learned: null, saveLearned: () => {}, shown: (on) => shown.push({ on, at: Date.now() }) });
  await new Promise((r) => setTimeout(r, 2300));
  expect(events.some((e) => e.type === "call.joined")).toBe(true);
  expect(events.find((e) => e.type === "roster")).toMatchObject({ names: ["Vadim Test", "Guest Demo", "Elena Test"] });
  const clicked = () => events.find((e) => e.type === "captions.state" && e.state === "clicked");
  for (let i = 0; i < 30 && clicked() === undefined; i++) await new Promise((r) => setTimeout(r, 100));
  // Never in the check that first read CC off: the page realm would get that "off" after Meet's request for the click.
  expect(shown[0]).toMatchObject({ on: false });
  expect(clicked()!.t - shown[0]!.at).toBeGreaterThanOrEqual(200);
  const text = doc.querySelector(".ygicle")!;
  text.textContent = "Да, я думаю";
  await new Promise((r) => setTimeout(r, 300));
  text.textContent = "Да, я думаю что";            // growth
  await new Promise((r) => setTimeout(r, 300));
  text.textContent = "Да, я думал что так";          // ASR revision
  await new Promise((r) => setTimeout(r, 300));
  const caps = events.filter((e) => e.type === "cap") as Extract<NameEvent, { type: "cap" }>[];
  expect(caps.map((c) => [c.p, c.a])).toEqual([[0, "Да"], [2, ", я думаю"], [11, " что"], [10, "л что так"]]);
  const w = captionWords(caps.map(({ t, k, s, p, a, b }) => ({ t, k, s, p, a, b })));
  expect(w.map((x) => x.w)).toEqual(["да", "я", "думал", "что", "так"]);
  expect(w[2]!.t).toBe(caps[1]!.t);                  // revised word keeps first-seen time
  expect(w[0]!.baseline && !w[1]!.baseline).toBe(true);
  doc.querySelector('[aria-label="Покинуть видеовстречу"]')!.remove();
  await new Promise((r) => setTimeout(r, 6500));
  expect(events.at(-1)).toMatchObject({ type: "call.ended", reason: "control_gone" });
  stop();
}, 15_000);

test("watcher: says whether Meet's CC is on once the call starts and whenever it changes", async () => {
  const { win, doc } = meetDom();
  const shown: boolean[] = [];
  const stop = watchNames({ win: win as any, emit: () => {}, configuredSelfName: "Vadim Test",
    captionsPolicy: () => "never", learned: null, saveLearned: () => {}, shown: (on) => shown.push(on) });
  await new Promise((r) => setTimeout(r, 2300));
  expect(shown).toEqual([false]);
  const button = doc.querySelector('[jsname="RrG0hf"]')!;
  button.setAttribute("aria-label", "Выключить субтитры"); // the user switched CC on
  button.querySelector("i")!.textContent = "closed_caption";
  await new Promise((r) => setTimeout(r, 1300));
  expect(shown).toEqual([false, true]);
  stop();
}, 10_000);

test("watcher: once a minute in a call it reports whether Meet's leave control is there, as the service reads it", async () => {
  // The service holds a call through a silence of up to 30 min while these say the tab is in it (finish.ts
  // IN_CALL_SILENT_MS, ingest.ts inCallReport): a renamed event, a report without `leave`, or reports further apart than
  // the service's freshness window would turn that off with nothing else failing. The relay stores each NameEvent whole
  // as the event's data, under its type (isolated.ts onName; test/extension/relay.test.ts).
  const { win, doc } = meetDom();
  const timers = new Map<number, () => void>();
  const realSetInterval = win.setInterval.bind(win);
  (win as any).setInterval = (fn: () => void, ms: number) => (timers.set(ms, fn), realSetInterval(fn, ms));
  const events: NameEvent[] = [];
  const stop = watchNames({ win: win as any, emit: (e) => events.push(e), configuredSelfName: "Vadim Test",
    captionsPolicy: () => "never", learned: null, saveLearned: () => {} });
  const period = Math.max(...timers.keys());
  expect(period * 2).toBeLessThanOrEqual(IN_CALL_FRESH_MS); // one report lost, the next one still in time
  const tick = timers.get(period)!;
  const reports = () => events.filter((e) => e.type === "dom.health") as Extract<NameEvent, { type: "dom.health" }>[];
  const stored = (e: NameEvent) => ({ name: e.type, t: e.t, data: e });
  tick(); // in the lobby: nothing
  expect(reports()).toEqual([]);
  await new Promise((r) => setTimeout(r, 2300));
  expect(events.some((e) => e.type === "call.joined")).toBe(true);
  tick();
  expect(reports()).toHaveLength(1);
  expect(reports()[0]).toMatchObject({ type: "dom.health", leave: true, tiles: 3 });
  expect(inCallReport(stored(reports()[0]!), Date.now())).toBe(reports()[0]!.t);
  // The control gone (not yet for long enough to be a leave): the report says so, and the service reads nothing in it.
  doc.querySelector('[aria-label="Покинуть видеовстречу"]')!.remove();
  await new Promise((r) => setTimeout(r, 50));
  tick();
  expect(reports()).toHaveLength(2);
  expect(reports()[1]).toMatchObject({ type: "dom.health", leave: false });
  expect(inCallReport(stored(reports()[1]!), Date.now())).toBeNull();
  stop();
}, 10_000);

const setCcOn = (doc: Document, on: boolean) => {
  const button = doc.querySelector('[jsname="RrG0hf"]')!;
  button.setAttribute("aria-label", on ? "Выключить субтитры" : "Включить субтитры");
  button.querySelector("i")!.textContent = on ? "closed_caption" : "closed_caption_off";
};
const trusted = <E extends Event>(e: E): E => { Object.defineProperty(e, "isTrusted", { value: true }); return e; };

test("watcher: CC switched off with Meet's shortcut is the user's choice, and the keeper leaves it off", async () => {
  const { win, doc } = meetDom();
  setCcOn(doc, true);
  const events: NameEvent[] = [];
  const stop = watchNames({ win: win as any, emit: (e) => events.push(e), configuredSelfName: "Vadim Test",
    captionsPolicy: () => "always", learned: null, saveLearned: () => {} });
  await new Promise((r) => setTimeout(r, 2300));
  doc.body.dispatchEvent(trusted(new (win as any).KeyboardEvent("keydown", { key: "c", bubbles: true })));
  setCcOn(doc, false); // Meet switches CC off on the key
  await new Promise((r) => setTimeout(r, 1000));
  expect(events.some((e) => e.type === "captions.state" && e.state === "user_off")).toBe(true);
  await new Promise((r) => setTimeout(r, 3500)); // past the hold and a check: still the user's choice
  expect(events.some((e) => e.type === "captions.state" && e.state === "clicked")).toBe(false);
  stop();
}, 12_000);

test("watcher: the user's CC off kept from before it started holds the keeper; the user's own toggles are told", async () => {
  // Found in the relay audit (2026-09-29): a watcher injected mid-call (the extension reloaded) started with no user
  // choice and switched CC back on once the fallback was due, against the CC off the user had chosen in this call.
  const { win, doc } = meetDom();
  const events: NameEvent[] = [];
  const told: boolean[] = [];
  let kept = true;
  const stop = watchNames({ win: win as any, emit: (e) => events.push(e), configuredSelfName: "Vadim Test",
    captionsPolicy: () => "always", learned: null, saveLearned: () => {}, userOffKept: () => kept, userCc: (on) => told.push(on) });
  const clicked = () => events.some((e) => e.type === "captions.state" && e.state === "clicked");
  await new Promise((r) => setTimeout(r, 2300));
  expect(events.some((e) => e.type === "call.joined")).toBe(true);
  await new Promise((r) => setTimeout(r, 1500));
  expect(clicked()).toBe(false);
  kept = false; // the user switched CC on and off again elsewhere, or the call it was kept for ended
  for (let i = 0; i < 20 && !clicked(); i++) await new Promise((r) => setTimeout(r, 100));
  expect(clicked()).toBe(true);
  expect(told).toEqual([]); // the keeper's click is not the user's
  doc.body.dispatchEvent(trusted(new (win as any).KeyboardEvent("keydown", { key: "c", bubbles: true })));
  setCcOn(doc, true); // Meet switches CC on on the key
  await new Promise((r) => setTimeout(r, 1000));
  doc.body.dispatchEvent(trusted(new (win as any).KeyboardEvent("keydown", { key: "c", bubbles: true })));
  setCcOn(doc, false);
  await new Promise((r) => setTimeout(r, 1000));
  expect(told).toEqual([true, false]);
  stop();
}, 15_000);

test("watcher: CC flips the page realm makes while it holds the keeper are not the user's, and nothing is clicked", async () => {
  const { win, doc } = meetDom();
  const events: NameEvent[] = [];
  let heldUntil = Date.now() + 60_000;
  const stop = watchNames({ win: win as any, emit: (e) => events.push(e), configuredSelfName: "Vadim Test",
    captionsPolicy: () => "always", learned: null, saveLearned: () => {}, heldUntil: () => heldUntil });
  await new Promise((r) => setTimeout(r, 2300));
  setCcOn(doc, true);
  doc.body.dispatchEvent(trusted(new (win as any).MouseEvent("click", { bubbles: true }))); // the user clicks elsewhere meanwhile
  setCcOn(doc, false); // the page realm's blink
  await new Promise((r) => setTimeout(r, 1500));
  expect(events.filter((e) => e.type === "captions.state").map((e) => (e as { state: string }).state)).not.toContain("user_off");
  expect(events.some((e) => e.type === "captions.state" && e.state === "clicked")).toBe(false);
  heldUntil = 0; // the blink is over: the keeper acts again
  await new Promise((r) => setTimeout(r, 1500));
  expect(events.some((e) => e.type === "captions.state" && e.state === "clicked")).toBe(true);
  stop();
}, 12_000);

// ---------------- tiles and the people panel ------------------------------------------------
// HYPOTHETICAL markup: no Meet DOM of the people panel was ever saved. It reproduces what production rosters show
// (2026-09-24): with the old reader the panel rows below named the user "Дополнительные действия" and the guest
// "Посетитель", replacing the tiles' names. Tiles come first in the page, the panel after them.
const P = "spaces/s/devices/";
const MORE = `<div><button aria-label="Дополнительные действия"><i aria-hidden="true">more_vert</i></button>
  <div role="tooltip" aria-hidden="true">Дополнительные действия</div></div>`;
const TILES = `
  <div data-participant-id="${P}450"><span class="notranslate">Vadim Test</span></div>
  <div data-participant-id="${P}453"><span class="notranslate">Boris Test</span></div>`;
const PANEL = `
  <aside>
    <div role="listitem" aria-label="Vadim Test" data-participant-id="${P}450">
      <img src="a.png"><div><span class="zWGUib">Vadim Test</span><span>(Вы)</span></div>${MORE}
    </div>
    <div role="listitem" aria-label="Boris Test" data-participant-id="${P}453">
      <img src="b.png"><div><span class="zWGUib">Boris Test</span>
        <span class="notranslate" aria-label="Этот пользователь не вошел в аккаунт Google. Он может быть не тем, за кого себя выдает.">Посетитель</span></div>${MORE}
    </div>
    <div role="listitem" data-participant-id="${P}454">
      <img src="c.png"><div><span class="notranslate">Посетитель</span><span class="notranslate">Anna Test</span></div>${MORE}
    </div>
  </aside>`;
const LEAVE = `<div role="toolbar"><button aria-label="Покинуть видеовстречу"><i aria-hidden="true">call_end</i></button></div>`;

function page(html: string) {
  const win = new Window({ url: "https://meet.google.com/abc-defg-hij" });
  const doc = win.document as unknown as Document;
  doc.body.innerHTML = html;
  return { win, doc };
}

test("people panel: labels and badges name nobody, a badge before the name does not end the search", () => {
  const { doc } = page(TILES + PANEL);
  expect(tileNames(doc)).toEqual(["Vadim Test", "Boris Test", "Anna Test"]);
  expect(tileEntries(doc).map((e) => [e.device?.slice(P.length), e.name, e.self])).toEqual([
    ["450", "Vadim Test", false], ["453", "Boris Test", false],
    ["450", null, true],                                     // the panel row: the "(Вы)" leaf, no readable name
    ["454", "Anna Test", false],
  ]);
});

test("tile reader: the tooltip fallback skips controls' tooltips; a clickable tile still has its name", () => {
  const { doc } = page(`
    <div data-participant-id="${P}1"><div role="tooltip">Elena Test</div>${MORE}</div>
    <div data-participant-id="${P}2">${MORE}</div>
    <div data-participant-id="${P}3" role="button"><span class="notranslate">Guest Demo</span></div>
    <div data-participant-id="${P}4"><span class="notranslate">Vadim Test (Вы)</span></div>
    <div data-participant-id="${P}5" aria-label="Vadim Test (You)"><span class="notranslate">Вы</span></div>`);
  expect(tileEntries(doc).map((e) => [e.device?.slice(P.length), e.name, e.self])).toEqual([
    ["1", "Elena Test", false], ["3", "Guest Demo", false], ["4", "Vadim Test", true], ["5", null, true],
  ]);
});

test("tile reader: a name ending in an initial is a name; a control's tooltip is not", () => {
  // HYPOTHETICAL markup around a measured string: "Полноэкранный режим" named device 515 in mufhg3ie (2026-09-24).
  const { doc } = page(`
    <div data-participant-id="${P}1"><span class="notranslate">Alena T.</span></div>
    <div data-participant-id="${P}2"><span class="notranslate">Иванов И.И.</span></div>
    <div data-participant-id="${P}3"><div role="tooltip">Полноэкранный режим</div></div>
    <div data-participant-id="${P}4"><button aria-label="Развернуть"><i aria-hidden="true">open_in_full</i></button>
      <div role="tooltip">Развернуть</div></div>
    <div data-participant-id="${P}5"><button data-tooltip="Показать крупнее"><i aria-hidden="true">zoom_in</i></button>
      <div role="tooltip">Показать крупнее</div><div role="tooltip">Elena Test</div></div>`);
  expect(tileEntries(doc).map((e) => [e.device?.slice(P.length), e.name])).toEqual([
    ["1", "Alena T."], ["2", "Иванов И.И."], ["5", "Elena Test"],
  ]);
});

test("self device: Meet's mark first, else the one device named like the user", () => {
  const e = (device: string, name: string | null, self = false) => ({ device: `${P}${device}`, name, self });
  const devices = { [`${P}1`]: "Vadim Test", [`${P}2`]: "Boris Test" };
  expect(selfDevice([e("1", "Vadim Test"), e("2", "Boris Test")], devices, "Vadim Test")).toBe(`${P}1`);
  expect(selfDevice([e("1", "Vadim Test"), e("2", "Boris Test", true)], devices, null)).toBe(`${P}2`); // a guest page
  expect(selfDevice([e("1", "Vadim Test"), e("2", "Boris Test")], devices, null)).toBeNull();
  // The user presenting ("Вы (показ)" names nobody): two marked devices, the name picks the camera one; two namesakes
  // and no mark: nobody.
  expect(selfDevice([e("1", "Vadim Test", true), e("3", null, true)], devices, "Vadim Test")).toBe(`${P}1`);
  expect(selfDevice([e("1", "Vadim Test"), e("4", "Vadim Test")], { ...devices, [`${P}4`]: "Vadim Test" }, "Vadim Test")).toBeNull();
  // A self tile that shows no name is still the user's; a stray mark on someone else's tile is not.
  expect(selfDevice([e("1", null, true), e("2", "Boris Test")], { [`${P}2`]: "Boris Test" }, "Vadim Test")).toBe(`${P}1`);
  expect(selfDevice([e("1", "Vadim Test"), e("2", "Boris Test", true)], devices, "Vadim Test")).toBe(`${P}1`);
});

test("watcher: opening the people panel keeps every device's name and says which device is the user's", async () => {
  const { win, doc } = page(TILES + LEAVE);
  const events: NameEvent[] = [];
  const stop = watchNames({ win: win as any, emit: (e) => events.push(e), configuredSelfName: "Vadim Test",
    captionsPolicy: () => "never", learned: null, saveLearned: () => {} });
  await new Promise((r) => setTimeout(r, 2300));
  doc.body.insertAdjacentHTML("beforeend", PANEL);
  await new Promise((r) => setTimeout(r, 400));
  stop();
  const rosters = events.filter((e) => e.type === "roster") as Extract<NameEvent, { type: "roster" }>[];
  expect(rosters.map((r) => ({ names: r.names, devices: r.devices, self: r.self }))).toEqual([
    { names: ["Vadim Test", "Boris Test"], devices: { [`${P}450`]: "Vadim Test", [`${P}453`]: "Boris Test" }, self: `${P}450` },
    { names: ["Vadim Test", "Boris Test", "Anna Test"],
      devices: { [`${P}450`]: "Vadim Test", [`${P}453`]: "Boris Test", [`${P}454`]: "Anna Test" }, self: `${P}450` },
  ]);
});

// ---------------- attribution --------------------------------------------------------------
const T0 = 1_750_000_000_000;
const LAG = 900; // true caption lag in this synthetic call
function capEventsFor(key: string, spk: string, words: [string, number][]): CapEvent[] {
  let text = "";
  return words.map(([w, tAudio]) => {
    const p = text.length;
    const a = (text ? " " : "") + w;
    text += a;
    return { t: T0 + tAudio + LAG, k: key, s: spk, p, a };
  });
}

test("group: word-level attribution splits a mixed Whisper segment at the speaker change", () => {
  const guest: [string, number][] = [["привет", 1000], ["как", 1400], ["дела", 1800], ["с", 2200], ["релизом", 2600]];
  const elena: [string, number][] = [["всё", 3400], ["хорошо", 3800], ["выкатываем", 4300], ["завтра", 4900]];
  const vadim: [string, number][] = [["отлично", 6500], ["спасибо", 7000]];
  const events = [...capEventsFor("l1", "Guest Demo", guest), ...capEventsFor("l2", "Elena Test", elena), ...capEventsFor("l3", "Вы", vadim)];
  const words = captionWords(events);
  const all = [...guest, ...elena];
  const seg: Seg = { stream: "remote", t0: T0 + 900, t1: T0 + 5200, text: all.map((w) => w[0]).join(" "),
    words: all.map(([w, t]) => ({ w, t0: T0 + t - 150, t1: T0 + t + 150 })) };
  const self = selfLabels(words, [[T0 + 6300, T0 + 7300]], "Vadim Test", ["Guest Demo", "Elena Test"]);
  expect([...self]).toEqual(["Вы"]);
  const lag = estimateLag([[T0 + 800, T0 + 2800], [T0 + 3200, T0 + 5100], [T0 + 9000, T0 + 12000]],
    [...words, ...Array.from({ length: 30 }, (_, i) => ({ t: T0 + 9100 + i * 90 + LAG, spk: "Guest Demo", w: "x", key: "l9", baseline: false }))]);
  expect(Math.abs(lag.lagMs - LAG)).toBeLessThanOrEqual(400);
  const turns = attributeRemote([seg], words, { lagMs: lag.lagMs, selfLabels: self, tileRemotes: ["Guest Demo", "Elena Test"] });
  expect(turns.map((t) => [t.name, t.text])).toEqual([
    ["Guest Demo", "привет как дела с релизом"],
    ["Elena Test", "всё хорошо выкатываем завтра"],
  ]);
});

test("1:1: roster shortcut names every remote segment, presentation duplicates collapse", () => {
  const remotes = rosterRemotes([["Vadim Test", "Guest Demo"], ["Vadim Test", "Guest Demo", "Guest Demo (Presentation)"]], "Vadim Test", new Set());
  expect(remotes).toEqual(["Guest Demo"]);
  // Meet UI strings measured in production rosters never become a remote (the shared name filter).
  expect(rosterRemotes([[
    "Vadim Test", "Vadim Test (Вы)", "Дополнительные действия", "Посетитель", "Guest Demo (показ)",
    "Этот пользователь не вошел в аккаунт Google. Он может быть не тем, за кого себя выдает.",
    "Открепить презентацию пользователя Guest Demo с главного экрана", "Полноэкранный режим",
  ]], "Vadim Test", new Set())).toEqual(["Guest Demo"]);
  // A guest known only by a name with an initial is still the one remote.
  expect(rosterRemotes([["Vadim Test (Вы)", "Ivan P."]], "Vadim Test", new Set())).toEqual(["Ivan P."]);
  const turns = attributeRemote([{ stream: "remote", t0: T0, t1: T0 + 2000, text: "ну да" }], [], { lagMs: 700, selfLabels: new Set(), tileRemotes: remotes });
  expect(turns[0]).toMatchObject({ name: "Guest Demo", via: "roster", conf: 1 });
});

// Anna's device is named; Boris's is not (its collections entry unread, no tile with its id): his caption revisions say
// someone talked, not who. A revision every 200 ms while he talks, LAG after his words, as Meet sends them.
const BORIS = "spaces/s/devices/3";
const revisionsOf = (who: string, from: number, to: number) =>
  Array.from({ length: Math.floor((to - from) / 200) + 1 }, (_, i) => ({ t: T0 + from + i * 200 + LAG, who }));
const said = (ws: [string, number][]): Seg => ({ stream: "remote", t0: T0 + ws[0]![1] - 150, t1: T0 + ws.at(-1)![1] + 150,
  text: ws.map(([w]) => w).join(" "), words: ws.map(([w, t]) => ({ w, t0: T0 + t - 150, t1: T0 + t + 150 })) });
const ANNA_1: [string, number][] = [["отчеты", 1000], ["загружены", 1500], ["полностью", 2000], ["вчера", 2500], ["вечером", 3000]];
const ANNA_2: [string, number][] = [["бюджет", 8000], ["квартала", 8500], ["утвердили", 9000], ["без", 9500], ["правок", 10_000]];
// Boris answers 0.3 s after Anna's last word, in the same Whisper segment, and later says something on his own.
const BORIS_1: [string, number][] = [["а", 10_450], ["я", 10_900], ["против", 11_350]];
const BORIS_2: [string, number][] = [["сервер", 20_000], ["упал", 20_500], ["дважды", 21_000], ["за", 21_500], ["неделю", 22_000]];
const BORIS_TALKS = [...revisionsOf(BORIS, 10_450, 11_350), ...revisionsOf(BORIS, 20_000, 22_000)];

test("one caption speaker and a device nobody could name: what the device said is nobody's, not the caption speaker's", () => {
  const words = captionWords([...capEventsFor("a1", "Anna", ANNA_1), ...capEventsFor("a2", "Anna", ANNA_2)]);
  const segs = [said(ANNA_1), said([...ANNA_2, ...BORIS_1]), said(BORIS_2)];
  const ctx = { lagMs: LAG, selfLabels: new Set<string>(), tileRemotes: ["Anna", "Boris"] };
  expect(attributeRemote(segs, words, { ...ctx, anonymous: BORIS_TALKS }).map((t) => [t.name, t.via, t.text])).toEqual([
    ["Anna", "roster", "отчеты загружены полностью вчера вечером"], // nobody else talked around it: the one speaker's
    ["Anna", "captions", "бюджет квартала утвердили без правок"], // her words by her captions, his right after nobody's
    [null, "unknown", "а я против"],
    [null, "unknown", "сервер упал дважды за неделю"],
  ]);
  // Unaware of the device, the one caption speaker takes it all.
  expect(attributeRemote(segs, words, ctx).map((t) => [t.name, t.via])).toEqual([["Anna", "roster"], ["Anna", "roster"], ["Anna", "roster"]]);
  // Known from the tiles alone, with no caption under their name, the one remote may be that device: a 1:1 call whose
  // other device the page could not name keeps every segment theirs.
  const alone = attributeRemote(segs, [], { ...ctx, tileRemotes: ["Anna"], anonymous: BORIS_TALKS });
  expect(alone.map((t) => [t.name, t.via])).toEqual([["Anna", "roster"], ["Anna", "roster"], ["Anna", "roster"]]);
});

test("one caption speaker and a device nobody could name: its caption words weigh against hers, not only its timing", () => {
  // Boris's "Хорошо.", and Anna saying it again 0.3 s after him: her captions overlap his segment and hold its word.
  const BORIS_OK: [string, number][] = [["хорошо", 30_000]];
  const ANNA_OK: [string, number][] = [["хорошо", 30_450], ["тогда", 30_850], ["решено", 31_250]];
  const words = captionWords([...capEventsFor("a1", "Anna", ANNA_1), ...capEventsFor("a2", "Anna", ANNA_2), ...capEventsFor("a3", "Anna", ANNA_OK)]);
  const ctx = { lagMs: LAG, selfLabels: new Set<string>(), tileRemotes: ["Anna", "Boris"], anonymous: revisionsOf(BORIS, 30_000, 30_000) };
  const anonymousWords = captionWords(capEventsFor("b3", unnamedKey(BORIS), BORIS_OK));
  // By the segment, and by its word: Anna's and Boris's captions both hold "хорошо" then.
  for (const boris of [said(BORIS_OK), { ...said(BORIS_OK), words: undefined }]) {
    const segs = [said(ANNA_1), said(ANNA_2), boris, said(ANNA_OK)];
    expect(attributeRemote(segs, words, { ...ctx, anonymousWords }).map((t) => [t.name, t.text])).toEqual([
      ["Anna", "отчеты загружены полностью вчера вечером"], ["Anna", "бюджет квартала утвердили без правок"],
      [null, "хорошо"], ["Anna", "хорошо тогда решено"],
    ]);
    // Without its words, her text outweighs its timing, and his "хорошо" joins her line.
    expect(attributeRemote(segs, words, ctx).at(-1)).toMatchObject({ name: "Anna", text: "хорошо хорошо тогда решено" });
  }
});

test("several caption speakers: the words of a device nobody could name do not take the name of the speaker before them", () => {
  const words = captionWords([...capEventsFor("a2", "Anna", ANNA_2),
    ...capEventsFor("c1", "Clara", [["дизайн", 30_000], ["макетов", 30_500], ["готов", 31_000], ["к", 31_500], ["показу", 32_000]])]);
  const seg = said([...ANNA_2, ...BORIS_1]);
  const ctx = { lagMs: LAG, selfLabels: new Set<string>(), tileRemotes: ["Anna", "Clara"] };
  // Unaware of the device, Boris's words right after Anna's inherit her name across the short pause.
  expect(attributeRemote([seg], words, ctx).map((t) => [t.name, t.text])).toEqual([["Anna", "бюджет квартала утвердили без правок а я против"]]);
  expect(attributeRemote([seg], words, { ...ctx, anonymous: BORIS_TALKS }).map((t) => [t.name, t.via, t.text])).toEqual([
    ["Anna", "captions", "бюджет квартала утвердили без правок"],
    [null, "unknown", "а я против"],
  ]);
  // A segment of his own, captioned by nobody with a name: nobody's, by its words and by the segment.
  const alone = said(BORIS_2);
  for (const s of [alone, { ...alone, words: undefined }]) {
    expect(attributeRemote([s], words, { ...ctx, anonymous: BORIS_TALKS }).map((t) => [t.name, t.via])).toEqual([[null, "unknown"]]);
  }
});

test("segment-level fallback without word timestamps; text similarity breaks near-ties", () => {
  const events = [
    ...capEventsFor("l1", "Guest Demo", [["бюджет", 1000], ["на", 1300], ["квартал", 1600]]),
    ...capEventsFor("l2", "Elena Test", [["согласна", 2100], ["давайте", 2400]]),
  ];
  const words = captionWords(events);
  const turns = attributeRemote([{ stream: "remote", t0: T0 + 800, t1: T0 + 1900, text: "Бюджет на квартал" }], words,
    { lagMs: LAG, selfLabels: new Set(), tileRemotes: ["Guest Demo", "Elena Test"] });
  expect(turns[0]).toMatchObject({ name: "Guest Demo", via: "captions" });
  expect(containment("Выкатываем завтра", "выкатываем завтра утром")).toBe(1);
});
