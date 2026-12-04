// Messages typed into the call's chat (src/recorder/chat.ts) and how a transcript that holds them is written.
import { expect, test } from "bun:test";
import { toMarkdown, type Transcript } from "../../src/recorder/pipeline";

const transcriptWithChat: Transcript = {
  schema: "google-meet-catcher/transcript@1", id: "google-meet-catcher:p", title: "Design sync", meetingDate: "2026-10-01T09:00:00.000Z",
  duration: 1, meetingLink: null, participants: [{ name: "Anna Test", email: null }], speakers: [{ id: 0, name: "Anna Test" }],
  turns: [
    { index: 0, text: "Look at the mockup.", speakerId: 0, speakerName: "Anna Test", startTime: 1, endTime: 2, sentiment: null, stream: "remote", via: "captions" },
    { index: 1, text: "https://example.com/mockup", speakerId: 0, speakerName: "Anna Test", startTime: 3, endTime: 3, sentiment: null, stream: "chat", via: "chat" },
    { index: 2, text: "Second column.", speakerId: 0, speakerName: "Anna Test", startTime: 4, endTime: 6, sentiment: null, stream: "remote", via: "captions" },
    { index: 3, text: "only for you", speakerId: 0, speakerName: "Anna Test", startTime: 7, endTime: 7, sentiment: null, stream: "chat", via: "chat_private" },
  ],
  gaps: [],
};

test("the markdown writes each chat message on its own line with its label", () => {
  expect(toMarkdown(transcriptWithChat)).toBe([
    "# Design sync", "", "- Date: 2026-10-01T09:00:00.000Z", "- Participants: Anna Test", "",
    "[00:01] Anna Test: Look at the mockup.",
    "[00:03] Anna Test (chat): https://example.com/mockup",
    "[00:04] Anna Test: Second column.",
    "[00:07] Anna Test (private chat): only for you",
    "",
  ].join("\n"));
});

test("a multi-line chat message keeps its markdown line", () => {
  const multi: Transcript = { ...transcriptWithChat, turns: [{ ...transcriptWithChat.turns[1]!, index: 0, text: "Mockup:\nhttps://example.com/mockup" }] };
  expect(toMarkdown(multi).split("\n").filter((l) => l.startsWith("[") || l.includes("mockup"))).toEqual(["[00:03] Anna Test (chat): Mockup: / https://example.com/mockup"]);
});

import { CHAT_SEEN, DOM_MATCH_MS, chatIds, chatTurns, type ChatTurnOptions } from "../../src/recorder/chat";

const T0 = 1_750_000_000_000;
const ANNA = "spaces/s/devices/2", USER = "spaces/s/devices/1", NOBODY = "spaces/s/devices/9";
const names = new Map([[ANNA, "Anna Test"], [USER, "Vadim Test"]]);
const opts: ChatTurnOptions = { selfName: "Vadim Test", selfDevices: new Set([USER]), nameOf: (d) => names.get(d) ?? null, callStartMs: T0, callEndMs: T0 + 600_000 };
const channel = (t: number, items: unknown[]) => ({ t: T0 + t, name: "meet.chat", data: { items } });
const dom = (t: number, data: Record<string, unknown>) => ({ t: T0 + t, name: "chat", data });
const view = (r: ReturnType<typeof chatTurns>) => r.turns.map((u) => [u.t0 - T0, u.name, u.via, u.text, u.conf, u.stream]);

test("channel messages become turns in time order, named by device; the user's own by self mark or own device", () => {
  const r = chatTurns([
    channel(20_000, [{ i: "m2", d: ANNA, x: "https://example.com/mockup", t: T0 + 19_900 }]),
    channel(10_000, [{ i: "m1", d: USER, x: "starting in a minute", t: null }]),
    channel(30_000, [{ i: "m3", d: null, x: "sent by me", t: null, self: 1 }, { i: "m4", d: ANNA, x: "for you only", t: null, p: 1 }]),
  ], opts);
  expect(view(r)).toEqual([
    [10_000, "Vadim Test", "chat", "starting in a minute", 1, "chat"],
    [20_000, "Anna Test", "chat", "https://example.com/mockup", 1, "chat"],
    [30_000, "Vadim Test", "chat", "sent by me", 1, "chat"],
    [30_000, "Anna Test", "chat_private", "for you only", 1, "chat"],
  ]);
  expect(r.debug).toEqual({ channel: 4, dom: 0, matched: 0, outside: 0, turns: 4 });
  // The turn's time is the frame's arrival on the page's clock, never Meet's own time in the item.
  expect(r.turns[1]!.t0).toBe(T0 + 20_000);
});

test("a message delivered twice by the channel and once more by the panel is one turn", () => {
  const r = chatTurns([
    channel(20_000, [{ i: "m2", d: ANNA, x: "https://example.com/mockup", t: null }]),
    channel(20_500, [{ i: "m2", d: ANNA, x: "https://example.com/mockup", t: null }]), // resent after a reconnect
    dom(21_000, { k: "a-1", s: "Anna Test", x: "https://example.com/mockup" }),
  ], opts);
  expect(view(r)).toEqual([[20_000, "Anna Test", "chat", "https://example.com/mockup", 1, "chat"]]);
  expect(r.debug).toEqual({ channel: 2, dom: 1, matched: 1, outside: 0, turns: 1 });
});

test("the panel fills in what the channel did not deliver, with lower confidence; a baseline line matches by name and text alone", () => {
  const r = chatTurns([
    channel(20_000, [{ i: "m2", d: ANNA, x: "first", t: null }]),
    dom(20_000 + DOM_MATCH_MS + 1, { k: "a-1", s: "Anna  Test", x: "First" }), // too late to be m2: its own message
    dom(40_000, { k: "a-2", s: "You", x: "typed by me", self: 1 }),
    dom(50_000, { k: "a-3", s: "Anna Test", x: "FIRST", b: 1, shown: "12:01" }), // on screen when the watcher started: m2
    dom(60_000, { k: "a-4", s: "Boris Test", x: "late joiner", p: 1 }),
  ], opts);
  expect(view(r)).toEqual([
    [20_000, "Anna Test", "chat", "first", 1, "chat"],
    [40_000, "Vadim Test", "chat", "typed by me", 0.5, "chat"],
    [20_000 + DOM_MATCH_MS + 1, "Anna Test", "chat", "First", 0.5, "chat"],
    [60_000, "Boris Test", "chat_private", "late joiner", 0.5, "chat"],
  ]);
  expect(r.debug).toEqual({ channel: 1, dom: 4, matched: 1, outside: 0, turns: 4 });
});

test("two identical messages are two turns: a channel message absorbs one panel line, not every look-alike", () => {
  const r = chatTurns([
    channel(20_000, [{ i: "m1", d: ANNA, x: "ok", t: null }]),
    dom(20_100, { k: "a-1", s: "Anna Test", x: "ok" }),
    dom(25_000, { k: "a-2", s: "Anna Test", x: "ok" }),
  ], opts);
  expect(view(r).map((v) => v[0])).toEqual([20_000, 25_000]);
  expect(r.debug.matched).toBe(1);
});

test("messages outside the part's stretch are counted, not transcribed; a device nobody named stays unnamed", () => {
  const r = chatTurns([
    channel(-5_000, [{ i: "m0", d: ANNA, x: "before the join", t: null }]),
    channel(20_000, [{ i: "m1", d: NOBODY, x: "who am I", t: null }]),
    channel(700_000, [{ i: "m9", d: ANNA, x: "after the leave", t: null }]),
  ], opts);
  expect(view(r)).toEqual([[20_000, null, "chat", "who am I", 1, "chat"]]);
  expect(r.debug).toEqual({ channel: 3, dom: 0, matched: 0, outside: 2, turns: 1 });
});

test("blank and malformed items are skipped; one-character and emoji-only messages are messages", () => {
  const r = chatTurns([
    channel(10_000, [
      { i: "m1", d: ANNA, x: "   ", t: null },
      { i: "m2", d: ANNA, x: "\u{1F44D}", t: null }, // an emoji alone: no letters or digits, still a message
      { i: "m3", d: ANNA, t: null }, // no text
      { d: ANNA, x: "no id", t: null },
      "garbage", null, 42,
      { i: "m4", d: ANNA, x: "  real  ", t: null },
      { i: "m5", d: ANNA, x: "+", t: null },
    ]),
    dom(11_000, { k: "a-1", s: "Anna Test" }), // no text
    dom(12_000, { s: "Anna Test", x: "no key" }),
    dom(12_500, { k: "a-2", s: "Anna Test", x: " \n " }), // whitespace alone
    dom(13_500, { k: "a-3", s: "Anna Test", x: "+" }), // the channel's "+" again, by sender and text
    { t: T0 + 13_000, name: "meet.chat", data: { items: "not a list" } },
    { t: T0 + 14_000, name: "roster", data: { names: ["Anna Test"] } },
  ], opts);
  expect(view(r)).toEqual([
    [10_000, "Anna Test", "chat", "\u{1F44D}", 1, "chat"],
    [10_000, "Anna Test", "chat", "real", 1, "chat"],
    [10_000, "Anna Test", "chat", "+", 1, "chat"],
  ]);
  // Every element of every items list is counted, well-formed or not (9 here); the event whose items is not a list counts nothing.
  expect(r.debug).toEqual({ channel: 9, dom: 4, matched: 1, outside: 0, turns: 3 });
});

test("a panel line whose key is the channel message's id is that message, however either renders the text", () => {
  const ID = "spaces/s/messages/101";
  const r = chatTurns([
    channel(20_000, [{ i: ID, d: ANNA, x: "line one\nline two", t: null }]),
    dom(21_000, { k: ID, s: "Anna Test", x: "line oneline two" }),
  ], opts);
  expect(view(r)).toEqual([[20_000, "Anna Test", "chat", "line one\nline two", 1, "chat"]]);
  expect(r.debug).toEqual({ channel: 1, dom: 1, matched: 1, outside: 0, turns: 1 });
});

test("a panel line under an id the channel missed is its own message, even beside a look-alike the channel delivered", () => {
  // Found in review of MR !1: the first "ok" (m1, missed by the channel) took the channel's m2 by sender and text, then
  // m2's own panel line took it again by id, and one of the two messages was lost.
  const r = chatTurns([
    channel(20_000, [{ i: "spaces/s/messages/2", d: ANNA, x: "ok", t: null }]),
    dom(10_000, { k: "spaces/s/messages/1", s: "Anna Test", x: "ok" }),
    dom(21_000, { k: "spaces/s/messages/2", s: "Anna Test", x: "ok" }),
  ], opts);
  expect(view(r)).toEqual([
    [10_000, "Anna Test", "chat", "ok", 0.5, "chat"],
    [20_000, "Anna Test", "chat", "ok", 1, "chat"],
  ]);
  expect(r.debug).toEqual({ channel: 1, dom: 2, matched: 1, outside: 0, turns: 2 });
});

test("a message an earlier part of the meeting had is not a turn again, whichever source delivers it", () => {
  const r = chatTurns([
    { t: T0, name: CHAT_SEEN, data: { ids: ["m1", "a-1"] } }, // parts.ts continuation, at the part's start
    channel(10_000, [{ i: "m1", d: ANNA, x: "pinned agenda", t: null }, { i: "m2", d: ANNA, x: "new", t: null }]),
    dom(11_000, { k: "m1", s: "Anna Test", x: "pinned agenda" }),
    dom(12_000, { k: "a-1", s: "Anna Test", x: "read on the panel before" }),
  ], opts);
  expect(view(r)).toEqual([[10_000, "Anna Test", "chat", "new", 1, "chat"]]);
  expect(r.debug).toEqual({ channel: 2, dom: 2, matched: 0, outside: 3, turns: 1 });
  expect(chatIds([
    { name: CHAT_SEEN, data: { ids: ["m0", 7] } },
    { name: "meet.chat", data: { items: [{ i: "m1", d: null, x: "a" }, "garbage"] } },
    { name: "chat", data: { k: "a-1", s: "Anna Test", x: "b" } },
    { name: "meet.chat", data: null },
    { name: "roster", data: { ids: ["not chat"] } },
  ])).toEqual(["m0", "m1", "a-1"]);
});

test("a chat event without data is skipped, never a throw that fails the call", () => {
  const events = [
    { t: T0 + 1_000, name: "meet.chat", data: null },
    { t: T0 + 2_000, name: "meet.chat" },
    { t: T0 + 3_000, name: "chat", data: null },
    channel(4_000, [{ i: "m1", d: ANNA, x: "still here", t: null }]),
  ] as unknown as Parameters<typeof chatTurns>[0];
  expect(view(chatTurns(events, opts))).toEqual([[4_000, "Anna Test", "chat", "still here", 1, "chat"]]);
});

test("a panel line matched by id is that message even when the panel names the sender otherwise", () => {
  const ID = "spaces/s/messages/102";
  const r = chatTurns([
    channel(20_000, [{ i: ID, d: ANNA, x: "see the doc", t: null }]),
    dom(20_200, { k: ID, s: "Anna T.", x: "see the doc" }),
  ], opts);
  expect(view(r)).toEqual([[20_000, "Anna Test", "chat", "see the doc", 1, "chat"]]);
  expect(r.debug.matched).toBe(1);
});

test("a panel line read twice (same key, the second as a baseline) with no channel message is one turn", () => {
  const r = chatTurns([
    dom(20_000, { k: "spaces/s/messages/103", s: "Boris Test", x: "only on the panel" }),
    dom(90_000, { k: "spaces/s/messages/103", s: "Boris Test", x: "only on the panel", b: 1 }), // re-read after a re-injection
  ], opts);
  expect(view(r)).toEqual([[20_000, "Boris Test", "chat", "only on the panel", 0.5, "chat"]]);
  expect(r.debug).toEqual({ channel: 0, dom: 2, matched: 1, outside: 0, turns: 1 });
});

test("the user's own panel line is absorbed by the channel's own message by id", () => {
  const ID = "spaces/s/messages/104";
  const r = chatTurns([
    channel(20_000, [{ i: ID, d: null, x: "sent by me", t: null, self: 1 }]),
    dom(20_100, { k: ID, s: "You", x: "sent by me", self: 1 }),
    // A line under a key that is no message id, this close to the line under the id: the panel's first render of the
    // same message (Meet shows the user's own message before the server names it), never a message of its own.
    dom(20_300, { k: "x-c1", s: "You", x: "sent by me", self: 1 }),
  ], opts);
  expect(view(r)).toEqual([[20_000, "Vadim Test", "chat", "sent by me", 1, "chat"]]);
  expect(r.debug.matched).toBe(2);
});

test("a device the roster does not know takes the name the message carries; without one it stays unnamed", () => {
  const r = chatTurns([
    channel(10_000, [
      { i: "m1", d: NOBODY, x: "named by the message", t: null, n: "Boris Test" },
      { i: "m2", d: NOBODY, x: "named by nobody", t: null },
      { i: "m3", d: ANNA, x: "the roster wins", t: null, n: "Someone Else" },
    ]),
  ], opts);
  expect(view(r).map((v) => [v[1], v[3]])).toEqual([["Boris Test", "named by the message"], [null, "named by nobody"], ["Anna Test", "the roster wins"]]);
});

test("the panel's provisional line of the user's own message (a temporary key before the server's id) is no second turn", () => {
  // Measured 2026-10-15 on a release call: Meet renders the user's own message at once under a temporary key (a plain
  // number), the server's answer brings the id, and the panel re-renders the line under that id 700 ms later.
  const ID = "spaces/s/messages/1792071049577599";
  const r = chatTurns([
    dom(49_453, { k: "1792071042052", s: "You", x: "тест", self: 1 }),
    channel(49_659, [{ i: ID, d: USER, x: "тест", t: null, n: "Vadim Test", self: 1 }]),
    dom(50_185, { k: ID, s: "You", x: "тест", self: 1 }),
  ], opts);
  expect(view(r)).toEqual([[49_659, "Vadim Test", "chat", "тест", 1, "chat"]]);
  expect(r.debug).toEqual({ channel: 1, dom: 2, matched: 2, outside: 0, turns: 1 });
  // Without the channel (the panel alone), the two renders are still one message.
  const alone = chatTurns([
    dom(49_453, { k: "1792071042052", s: "You", x: "тест", self: 1 }),
    dom(50_185, { k: ID, s: "You", x: "тест", self: 1 }),
  ], opts);
  expect(view(alone)).toEqual([[50_185, "Vadim Test", "chat", "тест", 0.5, "chat"]]); // the render under the id is the one kept
  expect(alone.debug).toEqual({ channel: 0, dom: 2, matched: 1, outside: 0, turns: 1 });
  // A slow answer (the id six seconds after the first render) is still one message.
  const slow = chatTurns([
    dom(49_453, { k: "1792071042052", s: "You", x: "тест", self: 1 }),
    channel(55_300, [{ i: ID, d: USER, x: "тест", t: null, n: "Vadim Test", self: 1 }]),
    dom(55_500, { k: ID, s: "You", x: "тест", self: 1 }),
  ], opts);
  expect(view(slow)).toEqual([[55_300, "Vadim Test", "chat", "тест", 1, "chat"]]);
  // A line under no id is a message of its own when no line under an id says the same, or only one too far away.
  const own = chatTurns([
    dom(10_000, { k: "1792071042052", s: "You", x: "first", self: 1 }),
    dom(10_500, { k: "spaces/s/messages/7", s: "You", x: "second", self: 1 }),
    dom(60_000, { k: "1792071092052", s: "You", x: "second", self: 1 }),
  ], opts);
  expect(view(own).map((v) => [v[0], v[3]])).toEqual([[10_000, "first"], [10_500, "second"], [60_000, "second"]]);
  // Two real messages with the same text, each under its own id, stay two.
  const twice = chatTurns([
    dom(10_000, { k: "spaces/s/messages/1", s: "You", x: "+", self: 1 }),
    dom(12_000, { k: "spaces/s/messages/2", s: "You", x: "+", self: 1 }),
  ], opts);
  expect(twice.turns.length).toBe(2);
});
