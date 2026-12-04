import { describe, expect, test } from "bun:test";
import { continuation, earlyOfMeeting, meetingChange, type PartEvent } from "../../src/recorder/parts";
import { channelCaptions } from "../../src/recorder/channel-captions";
import { chatTurns } from "../../src/recorder/chat";
import { latestCallLanguage, partEvents } from "../../src/recorder/pipeline";

const T0 = 1_790_000_000_000;
const joined: PartEvent = { t: T0, name: "call.joined", data: { t: T0, code: "abc-defg-hij", title: "Weekly sync", selfName: "Vadim" } };
const roster1: PartEvent = { t: T0 + 1000, name: "roster", data: { names: ["Vadim", "Anna"] } };
const roster2: PartEvent = { t: T0 + 5000, name: "roster", data: { names: ["Vadim", "Anna", "Boris"] } };
const late: PartEvent = { t: T0 + 700_000, name: "meet.device", data: { d: "spaces/s/devices/9", name: "Olga", state: 3 } };
// The call's join as voice carries it forward: dated at that voice, and marked as carried (not one the page sent).
const carriedAt = (t: number): PartEvent => ({ ...joined, t, data: { ...joined.data, t, carried: true } });

test("a resume after the first part was finished starts the next part at the resume, not at the first join", () => {
  // Found in review 2026-09-24: the seed carried the first join, so part 2 was timed from 10:00 instead of 11:10.
  const resumedAt = T0 + 70 * 60_000;
  const { part, seed } = continuation({ previousPart: 1, previousStatus: "published", previousEvents: [joined, roster1, roster2], lateEvents: [late], startedAt: resumedAt, byJoin: true });
  expect(part).toBe(2);
  expect(seed.find((e) => e.name === "call.joined")).toBeUndefined(); // the join that reopened the page comes next
  expect(seed).toEqual([roster2, late]);
});

test("voice after a missed leave carries the call's identity, dated at that voice", () => {
  const voiceAt = T0 + 20 * 60_000;
  const { part, seed } = continuation({ previousPart: 2, previousStatus: "published", previousEvents: [joined, roster1], lateEvents: [], startedAt: voiceAt, byJoin: false });
  expect(part).toBe(3);
  expect(seed[0]).toEqual(carriedAt(voiceAt));
  expect(seed[1]).toEqual(roster1);
});

test("a page finished before any call was joined does not use up a part number", () => {
  // Found in review 2026-09-24: pausing in the lobby made the call the user then recorded "part 2" with no part 1.
  const { part } = continuation({ previousPart: 1, previousStatus: "not_joined", previousEvents: [], lateEvents: [], startedAt: T0, byJoin: true });
  expect(part).toBe(1);
});

test("a part in which nobody spoke does not use up a part number either", () => {
  // Found in the audit 2026-09-29: the user joined early and waited alone for ten minutes; that part was finished
  // empty, and the meeting itself was archived as "Weekly sync (part 2)".
  const byVoice = continuation({ previousPart: 1, previousStatus: "empty", previousEvents: [joined], lateEvents: [], startedAt: T0 + 12 * 60_000, byJoin: false });
  expect(byVoice.part).toBe(1);
  expect(byVoice.seed[0]).toMatchObject({ name: "call.joined", t: T0 + 12 * 60_000 });
  expect(continuation({ previousPart: 2, previousStatus: "empty", previousEvents: [joined], lateEvents: [], startedAt: T0, byJoin: true }).part).toBe(2);
  // One that published something, or failed (its transcript may still come), keeps its number to itself.
  for (const status of ["published", "failed"]) expect(continuation({ previousPart: 1, previousStatus: status, previousEvents: [joined], lateEvents: [], startedAt: T0, byJoin: false }).part).toBe(2);
});

test("a part reopened by voice keeps the device names and a live captions subscription, so its captions still have speakers", () => {
  // Found in review 2026-09-27: part 2 of a ten-minute silence split had no meet.device events (Meet sends them once per
  // connection), so every channel caption was anonymous and the remote turns became "Speaker N".
  const anna1: PartEvent = { t: T0 + 100, name: "meet.device", data: { d: "spaces/s/devices/1", name: "Anna", state: 1 } };
  const boris: PartEvent = { t: T0 + 200, name: "meet.device", data: { d: "spaces/s/devices/2", name: "Boris", state: 1 } };
  const anna2: PartEvent = { t: T0 + 300, name: "meet.device", data: { d: "spaces/s/devices/1", name: "Anna Test", state: 2 } };
  const liveSub: PartEvent = { t: T0 + 400, name: "meet.captions_sub", data: { state: "live", label: "captions", id: 7, sub: 1, lang: "ru" } };
  const shareSub: PartEvent = { t: T0 + 500, name: "meet.captions_sub", data: { state: "live", label: "captions", id: 7, sub: 2, lang: "ru" } };
  const shareEnded: PartEvent = { t: T0 + 600, name: "meet.captions_sub", data: { state: "ended", label: "captions", id: 7, sub: 2, lang: "ru" } };
  const voiceAt = T0 + 20 * 60_000;
  const previousEvents = [joined, anna1, boris, roster1, anna2, liveSub, shareSub, shareEnded];
  const { seed } = continuation({ previousPart: 1, previousStatus: "published", previousEvents, lateEvents: [], startedAt: voiceAt, byJoin: false });
  expect(seed.filter((e) => e.name === "meet.device")).toEqual([anna2, boris]); // the latest per device
  expect(seed.filter((e) => e.name === "meet.captions_sub")).toEqual([{ ...liveSub, t: voiceAt, data: { ...liveSub.data, carried: true } }]); // live ones only, dated at the part
  // The new part's captions from those devices are named, inside a live window.
  const item = (d: string, x: string, t: number) => ({ s: "s1", d, u: 1, v: 1, x, t });
  const captions: PartEvent = { t: voiceAt + 5_000, name: "meet.captions", data: { items: [item("spaces/s/devices/1", "привет", voiceAt + 5_000), item("spaces/s/devices/2", "да", voiceAt + 6_000)] } };
  const read = channelCaptions([...seed, captions], voiceAt + 60_000);
  expect(read.unnamed).toBe(0);
  expect(read.caps.map((c) => c.s)).toEqual(["Anna Test", "Boris"]);
  expect(read.windows[0]![0]).toBeLessThanOrEqual(voiceAt + 5_000);
  // A join opens a new connection: its subscriptions are new, only the names are carried.
  const rejoined = continuation({ previousPart: 1, previousStatus: "published", previousEvents, lateEvents: [], startedAt: voiceAt, byJoin: true }).seed;
  expect(rejoined.filter((e) => e.name === "meet.device")).toEqual([anna2, boris]);
  expect(rejoined.some((e) => e.name === "meet.captions_sub")).toBe(false);
});

test("voice after a finish keeps the call's language; a choice made after the finish still wins, and a join is told by the relay", () => {
  // Found in review 2026-09-25: ten minutes without voice finish a call; when people speak again the next part was
  // transcribed in the default language although English had been chosen.
  const english: PartEvent = { t: T0 + 2000, name: "call.language", data: { language: "en" } };
  const voiceAt = T0 + 20 * 60_000;
  const base = { previousPart: 1, previousStatus: "published", previousEvents: [joined, english, roster1], lateEvents: [] as PartEvent[], startedAt: voiceAt };
  const byVoice = continuation({ ...base, byJoin: false }).seed;
  expect(byVoice).toContainEqual(english);
  expect(latestCallLanguage(byVoice)).toBe("en");
  const russianLater: PartEvent = { t: T0 + 700_000, name: "call.language", data: { language: "ru" } };
  expect(latestCallLanguage(continuation({ ...base, lateEvents: [russianLater], byJoin: false }).seed)).toBe("ru");
  expect(continuation({ ...base, byJoin: true }).seed.some((e) => e.name === "call.language")).toBe(false);
});

test("the next part of the same meeting knows its chat so far by id: a message Meet delivers again is not transcribed twice", () => {
  // Found in review of MR !1: a rejoin (Meet shows a pinned message again) or a panel line read just after a cut made
  // a second turn in the next part, which had no record of the message's id.
  const ID = "spaces/s/messages/42";
  const said: PartEvent = { t: T0 + 5_000, name: "meet.chat", data: { items: [{ i: ID, d: "spaces/s/devices/2", x: "Agenda: https://example.com/a", t: null }] } };
  const panel: PartEvent = { t: T0 + 6_000, name: "chat", data: { k: "spaces/s/messages/43", s: "Boris", x: "only on the panel" } };
  const rejoinAt = T0 + 20 * 60_000;
  const { seed } = continuation({ previousPart: 1, previousStatus: "published", previousEvents: [joined, roster1, said, panel], lateEvents: [], startedAt: rejoinAt, byJoin: true });
  // The ids only, never what was written: the text stays in the part it was written in.
  expect(seed.filter((e) => e.name === "meet.chat" || e.name === "chat")).toEqual([]);
  expect(seed.filter((e) => e.name === "chat.seen")).toEqual([{ t: rejoinAt, name: "chat.seen", data: { ids: [ID, "spaces/s/messages/43"], carried: true } }]);
  const again: PartEvent[] = [
    { t: rejoinAt + 2_000, name: "meet.chat", data: { items: [{ i: ID, d: "spaces/s/devices/2", x: "Agenda: https://example.com/a", t: null }] } },
    { t: rejoinAt + 2_500, name: "chat", data: { k: ID, s: "Anna", x: "Agenda: https://example.com/a" } },
    { t: rejoinAt + 3_000, name: "chat", data: { k: "spaces/s/messages/43", s: "Boris", x: "only on the panel" } },
    // The panel had it before; now the channel delivers it: still the earlier part's.
    { t: rejoinAt + 3_500, name: "meet.chat", data: { items: [{ i: "spaces/s/messages/43", d: "spaces/s/devices/3", x: "only on the panel", t: null }] } },
    { t: rejoinAt + 4_000, name: "meet.chat", data: { items: [{ i: "spaces/s/messages/44", d: "spaces/s/devices/2", x: "new one", t: null }] } },
    // The panel's fallback reader keys a line itself, not by Meet's id: the channel's replay of the message absorbs it.
    { t: rejoinAt + 4_500, name: "chat", data: { k: "x-c7", s: "Anna", x: "Agenda: https://example.com/a" } },
  ];
  const part2 = [...seed, ...again];
  const r = chatTurns(part2, { selfName: "Vadim", selfDevices: new Set(), nameOf: () => "Anna", callStartMs: rejoinAt, callEndMs: rejoinAt + 600_000 });
  expect(r.turns.map((u) => u.text)).toEqual(["new one"]);
  expect(r.debug).toMatchObject({ matched: 1, outside: 4, turns: 1 });
  // A third part knows every part's messages.
  const third = continuation({ previousPart: 2, previousStatus: "published", previousEvents: part2, lateEvents: [], startedAt: rejoinAt + 3600_000, byJoin: true });
  expect(third.seed.find((e) => e.name === "chat.seen")?.data.ids).toEqual([ID, "spaces/s/messages/43", "spaces/s/messages/44", "x-c7"]);
  // Another meeting joined in the same tab starts with a chat of its own, also when the history was seeded already.
  const other = continuation({ previousPart: 1, previousStatus: "published", previousEvents: [joined, said, panel], lateEvents: [], startedAt: rejoinAt, byJoin: true, joinCode: "xyz-abcd-efg" });
  expect(other.seed.some((e) => e.name.startsWith("chat") || e.name === "meet.chat")).toBe(false);
  const otherAfter = continuation({ previousPart: 2, previousStatus: "published", previousEvents: [joined], lateEvents: seed, startedAt: rejoinAt, byJoin: true, joinCode: "xyz-abcd-efg" });
  expect(otherAfter.seed.some((e) => e.name === "chat.seen")).toBe(false);
});

describe("another meeting joined in the same tab", () => {
  // Found in the audit 2026-09-29 (recording-path#5): Meet moves a tab from one meeting to the next without a page load,
  // so the page id stays. A meeting joined after the first one was finished became "(part 2)" of it, seeded with the
  // first meeting's roster, device names, captions and the title the user gave that one.
  const other = { code: "xyz-abcd-efg", title: "Design review", selfName: "Vadim" };
  const left = (t: number): PartEvent => ({ t, name: "call.ended", data: { reason: "url" } });
  const device = (t: number, d: string, name: string, extra: Record<string, unknown> = {}): PartEvent => ({ t, name: "meet.device", data: { d, name, state: 1, ...extra } });
  const anna = device(T0 + 100, "spaces/aaa/devices/1", "Anna");
  const rosterA: PartEvent = { t: T0 + 1000, name: "roster", data: { names: ["Vadim", "Anna"], devices: { "spaces/aaa/devices/1": "Anna" }, self: "spaces/aaa/devices/0" } };
  const titleA: PartEvent = { t: T0 + 2000, name: "call.title", data: { title: "Weekly sync, renamed" } };
  const englishA: PartEvent = { t: T0 + 2500, name: "call.language", data: { language: "en" } };
  const subA: PartEvent = { t: T0 + 300, name: "meet.captions_sub", data: { state: "live", label: "captions", id: 7, sub: 1 } };
  const captionsA: PartEvent = { t: T0 + 30_000, name: "meet.captions", data: { items: [{ s: "s1", d: "spaces/aaa/devices/1", u: 1, v: 1, x: "да", t: T0 + 29_000 }] } };
  const B = T0 + 5 * 60_000;
  // Reported between the leave and the join (Meet names the next meeting's people before our join is detected): Boris
  // is that meeting's; Anna's report resent (a relay welcome) is not.
  const boris = device(B - 1000, "spaces/bbb/devices/7", "Boris");
  const annaResent = device(B - 900, "spaces/aaa/devices/1", "Anna", { resent: 1 });
  const subB: PartEvent = { t: B - 800, name: "meet.captions_sub", data: { state: "live", label: "captions", id: 7, sub: 2 } };
  const first = [joined, anna, subA, rosterA, titleA, englishA, captionsA, left(T0 + 40_000)];

  test("a join to it after the first was finished: a meeting of its own, numbered on, but counting its title from 1", () => {
    const late = [{ t: T0 + 60_000, name: "call.title", data: { title: "Weekly sync, renamed later" } }, boris, annaResent, subB];
    const next = continuation({ previousPart: 1, previousStatus: "published", previousEvents: first, lateEvents: late, startedAt: B, byJoin: true, joinCode: other.code });
    expect(next).toEqual({ part: 2, meetingPart: 1, newMeeting: true, seed: [boris, subB] });
    // The same meeting joined again keeps everything as before.
    const rejoin = continuation({ previousPart: 1, previousStatus: "published", previousEvents: first, lateEvents: late, startedAt: B, byJoin: true, joinCode: "abc-defg-hij" });
    expect([rejoin.part, rejoin.meetingPart, rejoin.newMeeting, rejoin.seed.includes(rosterA)]).toEqual([2, 2, false, true]);
    // An empty first meeting does not use up its number; the second still counts its title from 1.
    expect(continuation({ previousPart: 1, previousStatus: "empty", previousEvents: first, lateEvents: [], startedAt: B, byJoin: true, joinCode: other.code })).toMatchObject({ part: 1, meetingPart: 1 });
    // A join that does not say its meeting (an older extension) is the same meeting, as before.
    expect(continuation({ previousPart: 1, previousStatus: "published", previousEvents: first, lateEvents: [], startedAt: B, byJoin: true, joinCode: null }).newMeeting).toBe(false);
  });

  test("the part after it counts within its own meeting: a Rejoin of the second meeting is its part 2", () => {
    const joinedB: PartEvent = { t: B, name: "call.joined", data: { t: B, ...other } };
    const next = continuation({ previousPart: 2, previousMeetingPart: 1, previousStatus: "published", previousEvents: [joinedB], lateEvents: [], startedAt: B + 3600_000, byJoin: true, joinCode: other.code });
    expect([next.part, next.meetingPart, next.newMeeting]).toEqual([3, 2, false]);
    const byVoice = continuation({ previousPart: 2, previousMeetingPart: 1, previousStatus: "published", previousEvents: [joinedB], lateEvents: [], startedAt: B + 3600_000, byJoin: false });
    expect([byVoice.part, byVoice.meetingPart]).toEqual([3, 2]);
  });

  test("voice that reopens a page whose last join was to another meeting carries that join, at its own time, and only its events", () => {
    // The join reached the first meeting's directory while that one was finished, and its first voice came after.
    const joinedB: PartEvent = { t: B, name: "call.joined", data: { t: B, ...other } };
    const languageB: PartEvent = { t: B, name: "call.language", data: { language: null } };
    const rosterB: PartEvent = { t: B + 500, name: "roster", data: { names: ["Vadim", "Boris"] } };
    const previousEvents = [...first, boris, annaResent, subB, joinedB, languageB, rosterB];
    const lateB: PartEvent = { t: B + 30_000, name: "call.title", data: { title: "Design review, renamed" } };
    const next = continuation({ previousPart: 1, previousStatus: "published", previousEvents, lateEvents: [lateB], startedAt: B + 60_000, byJoin: false });
    expect(next).toEqual({ part: 2, meetingPart: 1, newMeeting: true, seed: [joinedB, boris, subB, languageB, rosterB, lateB] });
    expect(latestCallLanguage(next.seed)).toBeNull();
    // Nothing between the two meetings is carried when no leave says where the first one ended.
    const noLeave = continuation({ previousPart: 1, previousStatus: "published", previousEvents: previousEvents.filter((e) => e.name !== "call.ended"), lateEvents: [], startedAt: B + 60_000, byJoin: false });
    expect(noLeave.seed).toEqual([joinedB, languageB, rosterB]);
  });

  test("voice after the first was left (the next meeting's lobby) keeps that leave first: the next meeting's people are told apart", () => {
    // The microphone's preview in the next meeting's lobby reopens the page before that meeting's join is seen. With
    // nothing that said where the first meeting ended, Boris, reported before the join, stayed the first meeting's.
    const voiceAt = B - 10_000;
    const identity = carriedAt(voiceAt);
    const ended: PartEvent = { t: T0 + 39_000, name: "meet.captions_sub", data: { state: "ended", label: "captions", id: 7, sub: 1 } };
    const previousEvents = [...first.slice(0, -1), ended, left(T0 + 40_000)]; // Meet closed the meeting's channels
    const next = continuation({ previousPart: 1, previousStatus: "published", previousEvents, lateEvents: [], startedAt: voiceAt, byJoin: false });
    expect([next.part, next.meetingPart, next.newMeeting, next.seed.slice(0, 2)]).toEqual([2, 2, false, [left(T0 + 40_000), identity]]);
    const joinedB: PartEvent = { t: B, name: "call.joined", data: { t: B, ...other } };
    expect([...earlyOfMeeting([...next.seed, boris, subB, joinedB], B)]).toEqual([boris, subB]);
    // What the first meeting had, told again after its leave (a relay's welcome), stays its own.
    const subResent: PartEvent = { t: B - 850, name: "meet.captions_sub", data: { ...subA.data, resent: 1 } };
    expect([...earlyOfMeeting([...first, annaResent, subResent, boris, joinedB], B)]).toEqual([boris]);
    // A leave kept aside since the finish (the call was closed for silence, then left, then voice) is that same leave,
    // first, and never after the identity, where it would stand: the new part would be over as soon as it began.
    const leftLater = left(T0 + 200_000);
    const silent = continuation({ previousPart: 1, previousStatus: "published", previousEvents: first.slice(0, -1), lateEvents: [late, leftLater], startedAt: voiceAt, byJoin: false });
    expect([silent.seed.slice(0, 2), silent.seed.filter((e) => e.name === "call.ended"), silent.seed.at(-1)]).toEqual([[leftLater, identity], [leftLater], late]);
    // Voice after a call closed for silence that nobody left carries its identity first, as before.
    expect(continuation({ previousPart: 1, previousStatus: "published", previousEvents: first.slice(0, -1), lateEvents: [], startedAt: voiceAt, byJoin: false }).seed[0]).toEqual(identity);
  });

  test("a subscription a part voice reopened carries forward is the meeting before's, never among the next meeting's early events", () => {
    // Found in review 2026-09-29: Meet left our captions subscription live at the leave; voice after it (the next
    // meeting's lobby) carried it into the new part dated at that voice, after the leave, where it counted among the next
    // meeting's early events like a subscription on that meeting's connection: the part lost it (its captions
    // anonymous), and so did the meetings list, and a relay's welcome resending it after the leave went the same way.
    const voiceAt = B - 10_000;
    const next = continuation({ previousPart: 1, previousStatus: "published", previousEvents: first, lateEvents: [], startedAt: voiceAt, byJoin: false });
    const carriedSub = next.seed.find((e) => e.name === "meet.captions_sub")!;
    expect(carriedSub).toEqual({ ...subA, t: voiceAt, data: { ...subA.data, carried: true } });
    const joinedB: PartEvent = { t: B, name: "call.joined", data: { t: B, ...other } };
    const subResent: PartEvent = { t: B - 850, name: "meet.captions_sub", data: { ...subA.data, resent: 1 } };
    const events = [...next.seed, subResent, boris, subB, joinedB];
    expect([...earlyOfMeeting(events, B)]).toEqual([boris, subB]);
    expect(partEvents(events, { at: voiceAt, from: B, byJoin: true, newMeeting: true })).toEqual(expect.arrayContaining([carriedSub, subResent]));
  });

  test("its first voice reaching us before its join, after the first was finished: that voice was its own, and it is a meeting of its own", () => {
    // Found in review 2026-09-29: muted in the next meeting's lobby, its first voice reached us before its join (an
    // outage replayed the tab's audio before its events). Voice reopened the page as the first meeting going on, the
    // join it carried dated after the next meeting's own, so no change was seen: that meeting was published as the
    // first one's "(part 2)", with its people.
    const voiceAt = B + 4_000;
    const joinedB: PartEvent = { t: B, name: "call.joined", data: { t: B, ...other } };
    const rosterB: PartEvent = { t: B + 500, name: "roster", data: { names: ["Vadim", "Boris"] } };
    const reopened = continuation({ previousPart: 1, previousStatus: "published", previousEvents: first, lateEvents: [], startedAt: voiceAt, byJoin: false });
    expect(reopened.seed.filter((e) => e.t === voiceAt)).toEqual([carriedAt(voiceAt), { ...subA, t: voiceAt, data: { ...subA.data, carried: true } }]);
    const page = [...reopened.seed, boris, joinedB, rosterB];
    expect(meetingChange(page)).toBe(joinedB);
    // The part voice reopened ends at that join (pipeline.ts callEnd: nothing of it is before), and the rest is that
    // meeting alone: nothing voice carried (else it would be cut there again, and again).
    const after = (e: PartEvent): boolean => e.t >= B;
    const next = continuation({ previousPart: 2, previousStatus: "empty", previousEvents: page.filter((e) => !after(e)), lateEvents: page.filter(after), startedAt: B, byJoin: true });
    expect(next).toEqual({ part: 2, meetingPart: 1, newMeeting: true, seed: [boris, joinedB, rosterB] });
    expect(meetingChange(next.seed)).toBeNull();
  });

  test("a leave from the new part's start on is its own: it stays after the identity, where it ends that part", () => {
    // Found in review 2026-09-29: every leave standing at the end was moved first. After a night asleep Meet came back
    // by itself and the user left: that leave, the next part's own (after `from`), stood for nothing before the join
    // the part carries, and the part was taken for one nobody left (ten minutes of silence to wait, listed as recording).
    const wake = T0 + 16 * 3600_000;
    const identity = carriedAt(wake);
    const leftAfter = left(wake + 31_000);
    const woke = continuation({ previousPart: 1, previousStatus: "published", previousEvents: [joined, rosterA], lateEvents: [leftAfter], startedAt: wake, byJoin: false });
    expect(woke.seed).toEqual([identity, rosterA, leftAfter]);
    // Nor is a leave before the start moved when the part's own leave follows (the longest part cut, then another
    // meeting in the tab, then that one left): the first meeting's own leave stays too.
    const cut = T0 + 12 * 3600_000;
    const leftA = left(cut + 60_000);
    const joinedB: PartEvent = { t: cut + 120_000, name: "call.joined", data: { t: cut + 120_000, ...other } };
    const leftB = left(cut + 180_000);
    const longest = continuation({ previousPart: 1, previousStatus: "published", previousEvents: [joined, rosterA], lateEvents: [leftA, joinedB, leftB], startedAt: cut, byJoin: false });
    expect(longest.seed).toEqual([carriedAt(cut), rosterA, leftA, joinedB, leftB]);
    // Voice the tab delivered late, from before a leave kept aside since the finish: that leave ends the new part.
    const voiceAt = T0 + 300_000;
    const backlog = continuation({ previousPart: 1, previousStatus: "published", previousEvents: [joined, rosterA], lateEvents: [left(T0 + 700_000)], startedAt: voiceAt, byJoin: false });
    expect(backlog.seed).toEqual([carriedAt(voiceAt), rosterA, left(T0 + 700_000)]);
  });
});

test("meetingChange: the first join to another meeting code, later than the page's first join", () => {
  const join = (t: number, code?: string): PartEvent => ({ t, name: "call.joined", data: code === undefined ? {} : { code } });
  const b = join(T0 + 60_000, "xyz-abcd-efg");
  expect(meetingChange([join(T0, "abc-defg-hij"), join(T0 + 30_000, "abc-defg-hij"), b, join(T0 + 90_000, "abc-defg-hij")])).toBe(b);
  expect(meetingChange([join(T0, "abc-defg-hij"), join(T0 + 30_000, "abc-defg-hij")])).toBeNull();
  // A join that does not say its meeting never tells one apart, and a clock that went back is no change either.
  expect(meetingChange([join(T0), b])).toBeNull();
  expect(meetingChange([join(T0, "abc-defg-hij"), join(T0 + 60_000)])).toBeNull();
  expect(meetingChange([join(T0, "abc-defg-hij"), join(T0 - 1, "xyz-abcd-efg")])).toBeNull();
  // A join voice carried forward (parts.ts continuation) is dated at that voice, which can reach us before the other
  // meeting's join it was: a join to another meeting after it counts whatever its time. A page's own first join keeps
  // the guard, whatever follows it.
  const carried: PartEvent = { t: T0, name: "call.joined", data: { code: "abc-defg-hij", carried: true } };
  const before = join(T0 - 4_000, "xyz-abcd-efg");
  expect(meetingChange([carried, before])).toBe(before);
  expect(meetingChange([join(T0 - 60_000, "abc-defg-hij"), carried, join(T0 - 90_000, "xyz-abcd-efg")])).toBeNull();
});
