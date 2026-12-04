// A transcript reads as one block per person speaking on (as Fireflies shows it); the stored turns stay fine-grained.
import { expect, test } from "bun:test";
import { speakerBlocks } from "../../extension/src/shared";
import { toMarkdown } from "../../src/recorder/pipeline";

const turn = (speakerName: string, startTime: number, endTime: number, text: string) => ({ speakerName, startTime, endTime, text });
const turns = [
  turn("Anna Test", 0, 1, "Привет, Борис."), turn("Anna Test", 1.2, 2, "Да."), turn("Anna Test", 2.1, 4.8, "Начнём с отчёта."),
  turn("Boris Test", 5, 8.5, "Хорошо, я готов..."), turn("Boris Test", 9, 11, "слушаю внимательно."),
  turn("Vera Test", 12, 13, "Отлично."),
  turn("Boris Test", 18, 30, "Можно вопрос по цифрам?"), turn("Boris Test", 70, 80, "После долгой паузы."),
];

test("one person's consecutive turns become one block, a long pause or another speaker starts a new one", () => {
  expect(speakerBlocks(turns).map((b) => [b.speakerName, b.startTime, b.endTime, b.turns.length])).toEqual([
    ["Anna Test", 0, 4.8, 3], ["Boris Test", 5, 11, 2], ["Vera Test", 12, 13, 1], ["Boris Test", 18, 30, 1], ["Boris Test", 70, 80, 1],
  ]);
});

test("the markdown transcript joins a block into one line", () => {
  const md = toMarkdown({ schema: "google-meet-catcher/transcript@1", id: "x", title: "T", meetingDate: "2026-09-24T12:00:00.000Z", duration: 2,
    meetingLink: null, participants: [], speakers: [], gaps: [],
    turns: turns.map((t, index) => ({ ...t, index, speakerId: 0, sentiment: null, stream: "self", via: "self" })) } as never);
  expect(md.split("\n").filter((l) => l.startsWith("["))).toEqual([
    "[00:00] Anna Test: Привет, Борис. Да. Начнём с отчёта.",
    "[00:05] Boris Test: Хорошо, я готов... слушаю внимательно.",
    "[00:12] Vera Test: Отлично.",
    "[00:18] Boris Test: Можно вопрос по цифрам?",
    "[01:10] Boris Test: После долгой паузы.",
  ]);
});
