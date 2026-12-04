import { test, expect } from "bun:test";
import { buildSummaryInput, describeGaps, formatMeetingDate } from "../src/summarize/input";
import { scriptShare, saneDue, validateSummary } from "../src/summarize/validate";
import type { Turn } from "../src/core/queries";

const turns: Turn[] = [
  { speaker_id: 1, speaker_name: "Test User", text: "Hi, let us start.", start_time: 0, end_time: 2, kind: null },
  { speaker_id: 2, speaker_name: "Alice Kim", text: "Yes, about billing.", start_time: 2, end_time: 5, kind: null },
];

test("buildSummaryInput embeds template, participant names, and transcript turns", () => {
  const out = buildSummaryInput("INSTRUCTION", { title: "T", meetingDate: "2026-05-29T13:00:00.000Z" }, ["Test User", "Alice Kim"], turns, { timeZone: "UTC" });
  expect(out).toContain("INSTRUCTION");
  expect(out).toContain("PARTICIPANTS:");
  expect(out).toContain("- Test User");
  expect(out).toContain("- Alice Kim");
  expect(out).toContain("TRANSCRIPT:");
  expect(out).toContain("Test User: Hi, let us start.");
  expect(out).toContain("Alice Kim: Yes, about billing.");
});

test("buildSummaryInput tolerates an empty participant list", () => {
  const out = buildSummaryInput("X", { title: "T", meetingDate: "2026-05-29T13:00:00.000Z" }, [], turns);
  expect(out).toContain("PARTICIPANTS:");
  expect(out).toContain("(unknown)");
});

test("the meeting date carries its weekday, local time and time zone", () => {
  const out = buildSummaryInput("TEMPLATE", { title: "Sync", meetingDate: "2026-09-25T21:30:00.000Z" }, ["Test User"], turns, { timeZone: "Europe/Moscow" });
  // 21:30 UTC is already Saturday in Moscow: "by Friday" must not resolve against the UTC date
  expect(out).toContain("MEETING DATE: 2026-09-26 (Saturday), 00:30, time zone Europe/Moscow");
  expect(out).toContain("TITLE: Sync");
  expect(formatMeetingDate("2026-09-25", "UTC")).toBe("2026-09-25 (Friday)");
  expect(formatMeetingDate(null)).toBe("(unknown)");
  expect(formatMeetingDate("2026-09-25T06:00:00.000Z", "America/Los_Angeles")).toBe("2026-09-24 (Thursday), 23:00, time zone America/Los_Angeles");
});

test("the output language is repeated after the transcript; the retry says the last answer was wrong", () => {
  const out = buildSummaryInput("T", { title: null, meetingDate: null }, [], turns, { outputLanguage: "ru" });
  const tail = out.slice(out.indexOf("TRANSCRIPT:"));
  expect(tail).toContain('OUTPUT LANGUAGE: write every field in Russian, whatever language the transcript is in. Keep names exactly as in PARTICIPANTS and the owner "unassigned" untranslated.');
  expect(tail).not.toContain("IMPORTANT");
  const retry = buildSummaryInput("T", { title: null, meetingDate: null }, [], turns, { outputLanguage: "ru", languageRetry: true });
  expect(retry).toContain("IMPORTANT: the previous answer was not written in Russian.");
});

test("stretches the recorder could not transcribe are noted before the transcript", () => {
  const gaps = JSON.stringify([{ channel: "remote", startTime: 750, endTime: 790, reason: "stt_failed" }, { channel: "self", startTime: 3700, endTime: 3725.4, reason: "stt_failed" }]);
  const out = buildSummaryInput("T", { title: null, meetingDate: null, gaps }, [], turns);
  expect(out).toContain("GAPS: parts of the call could not be transcribed (12:30-13:10, 1:01:40-1:02:05, minutes:seconds from the start)");
  expect(out.indexOf("GAPS:")).toBeLessThan(out.indexOf("TRANSCRIPT:"));
  expect(describeGaps(null)).toBeNull();
  expect(describeGaps("[]")).toBeNull();
  expect(describeGaps("not json")).toBeNull();
});

test("the script check: Cyrillic share for ru, Latin share for en, names left out, short texts not judged", () => {
  expect(scriptShare("Команда обсудила перенос биллинга на октябрь", "ru")).toBe(1);
  expect(scriptShare("The team discussed moving billing to October", "ru")).toBe(0);
  expect(scriptShare("ok", "en")).toBeNull();
  const russianWithJargon = { overview: "- **API**: команда обсудила перенос биллинга через API провайдера и сроки релиза", short_summary: "Решили мигрировать Stripe в октябре.", action_items: [], decisions: [], open_questions: [], keywords: [] };
  expect(validateSummary(russianWithJargon, { outputLanguage: "ru", participants: [], meetingDate: null }).ok).toBe(true);
  const englishWithRussianNames = { overview: "- **Plan**: Иван Петров and Алиса Ким agreed on the billing plan and its timeline", short_summary: "", action_items: [], decisions: [], open_questions: [], keywords: [] };
  expect(validateSummary(englishWithRussianNames, { outputLanguage: "en", participants: ["Иван Петров", "Алиса Ким"], meetingDate: null }).ok).toBe(true);
  const wrong = validateSummary({ ...englishWithRussianNames, overview: "- **План**: обсудили перенос биллинга и сроки релиза" }, { outputLanguage: "en", participants: [], meetingDate: null });
  expect(wrong).toMatchObject({ ok: false, reason: "language" });
  expect(validateSummary({ ...englishWithRussianNames, overview: "  " }, { outputLanguage: "de", participants: [], meetingDate: null })).toMatchObject({ ok: false, reason: "empty" });
  expect(validateSummary({ ...englishWithRussianNames, overview: "- **Plan**: Das Team hat den Plan besprochen" }, { outputLanguage: "de", participants: [], meetingDate: null }).ok).toBe(true);
});

test("due dates: real ISO dates near the meeting only", () => {
  expect(saneDue("2026-06-05", "2026-05-29T10:00:00.000Z")).toBe("2026-06-05");
  expect(saneDue("2026-02-30", null)).toBeNull();
  expect(saneDue("Friday", null)).toBeNull();
  expect(saneDue("2019-01-01", "2026-05-29T10:00:00.000Z")).toBeNull();
  expect(saneDue("2035-01-01", "2026-05-29T10:00:00.000Z")).toBeNull();
  expect(saneDue(null, null)).toBeNull();
});

test("voices nobody could name are listed apart from the participants, as labels that are never owners", () => {
  const out = buildSummaryInput("T", { title: null, meetingDate: null }, ["Speaker 1", "Speaker 2", "Test User"], turns);
  const participants = out.slice(out.indexOf("PARTICIPANTS:"), out.indexOf("TRANSCRIPT:"));
  expect(participants).toContain("- Test User");
  expect(participants).not.toContain("- Speaker");
  expect(participants).toContain('UNIDENTIFIED VOICES: Speaker 1, Speaker 2. These transcript labels stand for voices the recorder could not name; they are not names, and the people behind them are unknown. Summarize what they said, but never make one an owner (a task only such a voice took on is "unassigned")');
  expect(buildSummaryInput("T", { title: null, meetingDate: null }, ["Test User"], turns)).not.toContain("UNIDENTIFIED VOICES");
  // Only placeholders: the participants are unknown, the voices still listed apart.
  const onlyVoices = buildSummaryInput("T", { title: null, meetingDate: null }, ["Speaker 1"], turns);
  expect(onlyVoices).toContain("PARTICIPANTS:\n- (unknown)\n\nUNIDENTIFIED VOICES: Speaker 1.");
});

test("a placeholder owner becomes unassigned, also when the placeholder is among the names and when no names are known", () => {
  const summary = {
    overview: "- **Release**: Speaker 1 will check the dates", short_summary: "", decisions: [], open_questions: [], keywords: [],
    action_items: [{ owner: "Speaker 1", task: "check the dates", due: null }, { owner: "speaker 2", task: "ship", due: null }, { owner: "Test User", task: "plan", due: null }],
  };
  const withNames = validateSummary(summary, { outputLanguage: "en", participants: ["Test User", "Speaker 1", "Speaker 2"], meetingDate: null });
  expect(withNames.summary.action_items.map((a) => a.owner)).toEqual(["unassigned", "unassigned", "Test User"]);
  expect(withNames.fixes).toEqual(['owner "Speaker 1" is an unidentified voice, not a person', 'owner "speaker 2" is not a participant']);
  const noNames = validateSummary(summary, { outputLanguage: "en", participants: [], meetingDate: null });
  expect(noNames.summary.action_items.map((a) => a.owner)).toEqual(["unassigned", "speaker 2", "Test User"]);
});

test("the presentation (the user's shared audio) is described apart from the participants, and never owns a task", () => {
  const withVideo: Turn[] = [...turns, { speaker_id: 3, speaker_name: "Presentation", text: "The dashboard lists every invoice.", start_time: 5, end_time: 9, kind: null }];
  const out = buildSummaryInput("T", { title: null, meetingDate: null }, ["Presentation", "Speaker 1", "Test User"], withVideo);
  const participants = out.slice(out.indexOf("PARTICIPANTS:"), out.indexOf("TRANSCRIPT:"));
  expect(participants).toContain("PARTICIPANTS:\n- Test User\n\nUNIDENTIFIED VOICES: Speaker 1.");
  expect(participants).not.toContain("- Presentation");
  expect(participants).toContain('PRESENTATION: "Presentation" in the transcript is audio shared to the call (a video or a recording playing), not a participant.');
  expect(participants).toContain("never make it an owner");
  expect(out).toContain("Presentation: The dashboard lists every invoice.");
  expect(buildSummaryInput("T", { title: null, meetingDate: null }, ["Test User"], turns)).not.toContain("PRESENTATION");
  const summary = {
    overview: "- **Billing**: the video showed the dashboard", short_summary: "", decisions: [], open_questions: [], keywords: [],
    action_items: [{ owner: "Presentation", task: "open the dashboard", due: null }, { owner: "Test User", task: "plan", due: null }],
  };
  const withNames = validateSummary(summary, { outputLanguage: "en", participants: ["Presentation", "Test User"], meetingDate: null });
  expect(withNames.summary.action_items.map((a) => a.owner)).toEqual(["unassigned", "Test User"]);
  expect(withNames.fixes).toEqual(['owner "Presentation" is the presentation, not a person']);
  const noNames = validateSummary(summary, { outputLanguage: "en", participants: [], meetingDate: null });
  expect(noNames.summary.action_items.map((a) => a.owner)).toEqual(["unassigned", "Test User"]);
});

test("chat messages are lines with their label, and the prompt is told what they are, only when there are any", () => {
  const withChat: Turn[] = [
    ...turns,
    { speaker_id: 2, speaker_name: "Alice Kim", text: "https://example.com/invoice", start_time: 6, end_time: 6, kind: "chat" },
    { speaker_id: 1, speaker_name: "Test User", text: "for you only", start_time: 7, end_time: 7, kind: "chat_private" },
  ];
  const out = buildSummaryInput("T", { title: "Billing", meetingDate: "2026-05-29T13:00:00.000Z" }, ["Test User", "Alice Kim"], withChat, { timeZone: "UTC" });
  expect(out).toContain("Alice Kim (chat): https://example.com/invoice");
  expect(out).toContain("Test User (private chat): for you only");
  expect(out).toContain('CHAT: lines marked "(chat)" or "(private chat)" were typed into the meeting\'s chat panel, not spoken');
  expect(out.indexOf("CHAT:")).toBeLessThan(out.indexOf("TRANSCRIPT:"));
  expect(buildSummaryInput("T", { title: null, meetingDate: null }, ["Test User"], turns)).not.toContain("CHAT:");
  // A message pasted over several lines is one line of the transcript: its next line is never a turn of its own.
  const multi = buildSummaryInput("T", { title: null, meetingDate: null }, ["Test User", "Alice Kim"], [
    { speaker_id: 2, speaker_name: "Alice Kim", text: "Agenda:\nTest User: owns the release", start_time: 6, end_time: 6, kind: "chat" },
  ]);
  expect(multi).toContain("Alice Kim (chat): Agenda: / Test User: owns the release");
  expect(multi).not.toContain("\nTest User: owns the release");
});
