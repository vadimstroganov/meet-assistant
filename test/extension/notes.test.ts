// A call's AI notes as the meetings page writes them into the copied text and the downloaded markdown
// (extension/ui/notes.ts). The page itself is driven in meetings.test.ts.
import { expect, test } from "bun:test";
import {
  FAILED_POLL_MS, NOTES_POLL_MS, NOTES_WINDOW_MS, dueLabel, hasNotes, hasNotesSection, notesMarkdown, notesRefreshDue, notesText, overviewItems,
  ownerLabel, shownNotes, withNotes, type NotesPoll,
} from "../../extension/ui/notes";
import { EMPTY_NOTES, type CallNotes, type ServiceStatus } from "../../extension/src/shared";

const NOW = new Date(2026, 8, 26, 12, 0).getTime();
const notes: CallNotes = {
  overview: "- **Продажи**: выручка выросла на 12%.\n- **Бюджет**: больше денег на рекламу\n  в октябре.\n* Регионы отстают",
  short_summary: "Выручка выросла, бюджет на октябрь увеличили.",
  action_items: [
    { owner: "Олег Смирнов", task: "Обновить отчёт", due: "2026-09-30" },
    { owner: "unassigned", task: "Созвониться с регионами", due: null },
    { owner: "Анна", task: "Подготовить план", due: "2027-01-15" },
  ],
  decisions: ["Увеличить бюджет."],
  open_questions: ["Почему отстаёт Портленд?"],
  keywords: ["продажи"],
};

test("the overview's bullets keep their bold topics; a wrapped bullet stays one; prose is one item", () => {
  expect(overviewItems(notes.overview)).toEqual([
    { topic: "Продажи", text: "выручка выросла на 12%." },
    { topic: "Бюджет", text: "больше денег на рекламу в октябре." },
    { topic: null, text: "Регионы отстают" },
  ]);
  expect(overviewItems("1. **A** - one\n2) **B**. two")).toEqual([{ topic: "A", text: "one" }, { topic: "B", text: "two" }]);
  expect(overviewItems("Just a paragraph.")).toEqual([{ topic: null, text: "Just a paragraph." }]);
  expect(overviewItems("")).toEqual([]);
});

test("owners and due dates read as the page writes them", () => {
  expect(ownerLabel("unassigned")).toBe("Unassigned");
  expect(ownerLabel(" ")).toBe("Unassigned");
  expect(ownerLabel("Олег Смирнов")).toBe("Олег Смирнов");
  expect(dueLabel("2026-09-30", NOW)).toBe("September 30");
  expect(dueLabel("2027-01-15", NOW)).toBe("January 15, 2027");
  expect(dueLabel(null, NOW)).toBeNull();
  expect(dueLabel("next Friday", NOW)).toBe("next Friday"); // not a date: as the summary wrote it
});

test("which notes there are to show", () => {
  expect(hasNotes(notes)).toBe(true);
  expect(hasNotes(EMPTY_NOTES)).toBe(false);
  expect(hasNotes(null)).toBe(false);
  expect(shownNotes("ready", notes)).toEqual(notes);
  expect(shownNotes("updating", notes)).toEqual(notes); // the previous notes while new ones are written
  for (const state of ["pending", "off", "failed", undefined] as const) expect(shownNotes(state, notes)).toBeNull();
  expect(shownNotes("ready", EMPTY_NOTES)).toBeNull();
  // The service's JSON is read in its own shape: what is malformed is left out, nothing throws.
  const odd = { overview: 7, short_summary: "Итог.", action_items: [{ task: "Сделать", owner: null, due: 5 }, { owner: "Анна" }, "x"], decisions: ["Да.", 3, " "], open_questions: null, keywords: "k" };
  expect(shownNotes("ready", odd as unknown as CallNotes)).toEqual({
    overview: "", short_summary: "Итог.", action_items: [{ owner: "", task: "Сделать", due: null }], decisions: ["Да."], open_questions: [], keywords: [],
  });
  expect(shownNotes("ready", { decisions: [3, " "] } as unknown as CallNotes)).toBeNull(); // nothing left to show
});

test("copied text: the summary, the topics, who does what by when, decisions and open questions", () => {
  expect(notesText(notes, NOW)).toBe([
    "Summary", "Выручка выросла, бюджет на октябрь увеличили.", "",
    "Overview", "- Продажи: выручка выросла на 12%.", "- Бюджет: больше денег на рекламу в октябре.", "- Регионы отстают", "",
    "Action items", "- Олег Смирнов: Обновить отчёт (due September 30)", "- Unassigned: Созвониться с регионами", "- Анна: Подготовить план (due January 15, 2027)", "",
    "Decisions", "- Увеличить бюджет.", "",
    "Open questions", "- Почему отстаёт Портленд?", "",
  ].join("\n"));
  // Empty sections are left out.
  expect(notesText({ ...EMPTY_NOTES, decisions: ["Ship it."] }, NOW)).toBe("Decisions\n- Ship it.\n");
});

test("markdown: sections with ISO due dates, placed between the header and the transcript of an older service", () => {
  const md = notesMarkdown(notes);
  expect(md).toContain("## Summary\n\nВыручка выросла, бюджет на октябрь увеличили.\n");
  expect(md).toContain("## Overview\n\n- **Продажи**: выручка выросла на 12%.\n");
  expect(md).toContain("## Action items\n\n- [ ] **Олег Смирнов**: Обновить отчёт (due 2026-09-30)\n- [ ] **Unassigned**: Созвониться с регионами\n");
  expect(md).toContain("## Open questions\n\n- Почему отстаёт Портленд?\n");
  const transcript = "# Планёрка\n\n- Date: 2026-09-26T09:00:00.000Z\n- Participants: Олег Смирнов\n\n[00:03] Олег Смирнов: Начнём.\n";
  const merged = withNotes(transcript, notes);
  expect(merged.startsWith("# Планёрка\n\n- Date: 2026-09-26T09:00:00.000Z\n- Participants: Олег Смирнов\n\n## Summary\n")).toBe(true);
  expect(merged.endsWith("## Transcript\n\n[00:03] Олег Смирнов: Начнём.\n")).toBe(true);
  // A service that already writes the notes, no notes at all, or a file without transcript lines.
  expect(withNotes(merged, notes)).toBe(merged);
  expect(withNotes(transcript, null)).toBe(transcript);
  expect(withNotes(transcript, EMPTY_NOTES)).toBe(transcript);
  expect(withNotes("# Title\n", notes)).toBe(`# Title\n\n${md}`);
});

test("markdown: whether the service already wrote the notes is read off its headings, never off what was said", () => {
  // The service's own format: the transcript, then "## Notes" with its parts, in its own wording and escaping.
  const service = "# Планёрка\n\n[00:03] Олег Смирнов: Начнём.\n\n## Notes\n\nВыручка \\*выросла\\*.\n\n### Action items\n\n- **Олег Смирнов**: Обновить отчёт (due 2026-09-30)\n";
  expect(hasNotesSection(service)).toBe(true);
  expect(withNotes(service, notes)).toBe(service);
  // An action item's words said aloud in the call, with no summary to go by: the notes still go in.
  const said = "# Планёрка\n\n[00:03] Олег Смирнов: Созвониться с регионами\n";
  const noSummary: CallNotes = { ...notes, short_summary: "", overview: "" };
  expect(hasNotesSection(said)).toBe(false);
  expect(withNotes(said, noSummary)).toContain("## Action items\n\n- [ ] **Олег Смирнов**: Обновить отчёт");
  // A heading needs its own line: the words in a sentence or a title are not one.
  expect(hasNotesSection("# Notes\n\n[00:01] A: my notes\n## Summary of the plan\n")).toBe(false);
});

test("when the open call is asked for again: notes being written, a call not stored yet, failed notes", () => {
  const service: ServiceStatus = { disk: null, apiKey: true, finishing: { current: null, queued: 0 }, store: { state: "ok" }, ai: { provider: "claude", state: "ok" } };
  const ended = NOW - 60_000;
  const poll = (extra: Partial<NotesPoll>): NotesPoll => ({ notesState: undefined, call: { status: "ready", endedAt: ended }, fetchedAt: NOW, service, ...extra });
  const due = (extra: Partial<NotesPoll>, after: number) => notesRefreshDue(poll(extra), NOW + after);
  expect([NOTES_POLL_MS, FAILED_POLL_MS, NOTES_WINDOW_MS]).toEqual([15_000, 60_000, 1_800_000]);
  for (const notesState of ["pending", "updating"] as const) {
    expect(due({ notesState }, NOTES_POLL_MS - 1)).toBe(false);
    expect(due({ notesState }, NOTES_POLL_MS)).toBe(true);
  }
  expect(due({ notesState: "failed" }, NOTES_POLL_MS)).toBe(false);
  expect(due({ notesState: "failed" }, FAILED_POLL_MS)).toBe(true);
  expect(due({ notesState: "unwritten" }, NOTES_POLL_MS)).toBe(false);
  expect(due({ notesState: "unwritten" }, FAILED_POLL_MS)).toBe(true);
  for (const notesState of ["ready", "off"] as const) expect(due({ notesState }, 3_600_000)).toBe(false);
  // Not stored yet: asked again while the call is fresh, from a service that stores calls and writes notes.
  expect(due({}, NOTES_POLL_MS)).toBe(true);
  expect(due({}, NOTES_POLL_MS - 1)).toBe(false);
  expect(due({ fetchedAt: ended + NOTES_WINDOW_MS - 5_000 }, NOTES_WINDOW_MS)).toBe(false); // half an hour after it ended
  expect(due({ call: { status: "ready", endedAt: NOW - 3 * 3_600_000 }, readyAt: NOW }, NOTES_POLL_MS)).toBe(true); // ready just now, after retries
  expect(due({ call: { status: "ready", endedAt: NOW - 3 * 3_600_000 } }, NOTES_POLL_MS)).toBe(false);
  expect(due({ call: { status: "processing", endedAt: ended } }, NOTES_POLL_MS)).toBe(false); // the list's change reloads it
  expect(due({ service: null }, NOTES_POLL_MS)).toBe(false);
  expect(due({ service: { disk: null, apiKey: true, finishing: { current: null, queued: 0 } } }, NOTES_POLL_MS)).toBe(false); // no store, no AI
  expect(due({ service: { ...service, ai: { provider: "none", state: "off" } } }, NOTES_POLL_MS)).toBe(false);
  expect(due({ service: { ...service, ai: undefined } }, NOTES_POLL_MS)).toBe(true); // a store alone is enough
});
