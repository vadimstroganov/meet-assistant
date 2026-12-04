import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { captionLines, chatMessages, tileEntries } from "../../extension/src/names/meet-dom";

(globalThis as unknown as { CSS: { escape: (s: string) => string } }).CSS ??= { escape: (s: string) => s.replace(/[^\w-]/g, (c) => `\\${c}`) };
const page = (html: string): Document => {
  const win = new Window({ url: "https://meet.google.com/abc-defg-hij" });
  const doc = win.document as unknown as Document;
  doc.body.innerHTML = html;
  return doc;
};

// The chat panel as Meet rendered it on 2026-10-15 (Russian UI, neutral text; senders renamed and avatars replaced), saved
// by the measurement.
const PANEL = readFileSync(join(import.meta.dir, "fixtures/chat-panel.html"), "utf8");
const EXPECTED: (string | 1 | 2 | boolean)[][] = [
  ["Anna Test", "Hello from the host, testing chat capture", false, false, 1],
  ["Anna Test", "Link for the test: https://example.com/q3-plan", false, false, 1],
  ["You", "Guest here, mockup: https://example.com/mockup", true, false, 1],
  ["You", "\u{1F44D} ok", true, false, 1],
  ["You", "line one\nline two", true, false, 1], // a multi-line message is sibling divs
];

test("tier 1: the measured panel gives every message with its sender, text, self and private marks", () => {
  const lines = chatMessages(page(PANEL));
  expect(lines.map((l) => [l.sender, l.text, l.self, l.priv, l.tier])).toEqual(EXPECTED);
  expect(lines.every((l) => l.key !== null && l.key.startsWith("spaces/"))).toBe(true);
  expect(lines.map((l) => l.shown)).toEqual(["08:30", "08:30", "08:31", "08:31", "08:31"]);
});

test("tier 1: the panel's DOM that stays hidden after it was closed is read the same", () => {
  const lines = chatMessages(page(`<div style="display:none">${PANEL}</div>`));
  expect(lines.map((l) => [l.sender, l.text, l.self, l.priv, l.tier])).toEqual(EXPECTED);
});

test("tier 1: a link stays on its line; sibling divs and <br> start new lines", () => {
  const msg = (inner: string, id: string) => `<div class="RLrADb" data-message-id="spaces/s/messages/${id}"><div jsname="dTKtvb">${inner}</div></div>`;
  const doc = page(`<div class="Ss4fHf"><div class="poVWob">Anna Test</div><div class="MuzmKe">09:00</div>
    ${msg('<div>Link for the test: <a href="https://example.com/q3-plan">https://example.com/q3-plan</a> <span>now</span></div>', "1")}
    ${msg("first<br>second<br><br>third", "2")}
    ${msg("<div>one</div><p>two <b>bold</b></p>tail", "3")}
  </div>`);
  expect(chatMessages(doc).map((l) => l.text)).toEqual([
    "Link for the test: https://example.com/q3-plan now",
    "first\nsecond\nthird",
    "one\ntwo bold\ntail",
  ]);
});

test("tier 2: a panel with unknown classes is read by its shape; people-panel rows and captions are never messages", () => {
  const doc = page(`
    <div role="region" aria-label="Participants">
      <div data-participant-id="spaces/s/devices/453"><img src="a.png"><span class="notranslate">Boris Test</span>
        <button aria-label="More actions"><i aria-hidden="true">more_vert</i></button></div>
    </div>
    <div role="region" aria-label="Captions">
      <div class="cap"><div class="who"><img src="c.png"><span class="spk">Boris Test</span></div><div class="txt">Thanks, Anna.</div></div>
    </div>
    <div role="region" aria-label="In-call messages">
      <div class="msg"><div class="hd"><span class="nm">Anna Test</span><span class="tm">12:01</span></div><div class="bd">https://example.com/mockup</div></div>
      <div class="msg"><div class="hd"><span class="nm">You</span><span class="tm">12:02</span></div><div class="bd">on it</div></div>
      <div class="msg"><div class="hd"><span class="tm">12:04</span></div><div class="bd">no name leaf</div></div>
      <div class="msg"><div class="hd"><span class="nm">Anna Test</span><span class="tm">12:03</span></div><div class="bd">line one
line two</div></div>
    </div>`);
  expect(chatMessages(doc).map((l) => [l.sender, l.text, l.self, l.shown, l.tier])).toEqual([
    ["Anna Test", "https://example.com/mockup", false, "12:01", 2],
    ["You", "on it", true, "12:02", 2],
    ["You", "no name leaf", true, "12:04", 2],
    ["Anna Test", "line one\nline two", false, "12:03", 2],
  ]);
  expect(tileEntries(doc).map((e) => e.name)).toEqual(["Boris Test"]);
  expect(captionLines(doc, null).lines.map((l) => l.text)).toEqual(["Thanks, Anna."]);
});

test("no panel on screen: no messages, no throw", () => {
  expect(chatMessages(page(`<div role="toolbar"><button><i aria-hidden="true">call_end</i></button></div>`))).toEqual([]);
});
