// The language check on realistic mixed ru/en notes of technical calls: the calibration of SCRIPT_SHARE_MIN, and the
// promise that jargon-heavy Russian notes cost no second model run while notes in the wrong language still get one.

import { expect, test } from "bun:test";
import { migrate, openDb } from "../src/db";
import { upsertTranscript } from "../src/db/repository";
import { summarize } from "../src/summarize";
import type { SummaryFields, SummaryRequest } from "../src/summarize/schema";
import { languageShare, SCRIPT_SHARE_MIN, scriptShare, validateSummary } from "../src/summarize/validate";
import { transcript, turn } from "./helpers";

const PARTICIPANTS = ["Павел Смирнов", "Елена Ким"];
const TITLE = "Wallet release sync";

/** A Russian call: jargon, product names, codes and a Jira key in Latin, as Whisper writes them. */
const RU_CALL = [
  "Так, по Acme у нас релиз кошелька в четверг. Wallet API уже на staging, но KYC через Sumsub ещё не прокинули.",
  "Задача PAY-2743 висит на Паше, он говорит, что там webhook от Sumsub приходит без applicantId.",
  "Давайте PSP роутинг через Rule Engine проверим до пятницы, там по Paysafe и Skrill лимиты разные.",
  "И в Jira надо завести баг на deposit flow, там пятисотки от PayGate на callback.",
  "Rollback план тоже нужен, если на проде что-то пойдёт не так, откатываем через helm rollback.",
  "По Grafana видно, что p95 на /v2/deposit вырос до двух секунд после деплоя в понедельник.",
  "Ок, тогда Паша берёт PAY-2743, Лена пишет rollback план, а я заведу баг в Jira по deposit flow.",
];

/** The same call where Whisper spelled the jargon in Cyrillic: the notes' Latin terms are not in it verbatim. */
const RU_CALL_TRANSLIT = [
  "Короче, по акме релиз кошелька в четверг, апишка уже на стейджинге, но кейвайси через самсаб ещё не прокинули.",
  "Паша говорит, вебхук от самсаба приходит без айдишника аппликанта, тикет висит на нём.",
  "Давайте роутинг пээспи через рул энжин проверим до пятницы, лимиты разные.",
  "Нужен роллбэк план, если на проде всё упадёт, откатываем хелмом.",
  "По графане пэ девяносто пять на депозите вырос до двух секунд после деплоя в понедельник.",
];

/** The same call held in English. */
const EN_CALL = [
  "Okay, for Acme the wallet release is on Thursday. The Wallet API is already on staging, but KYC through Sumsub is not wired yet.",
  "Ticket PAY-2743 is with Pavel, he says the Sumsub webhook arrives without the applicantId.",
  "Let's check PSP routing through the Rule Engine before Friday, Paysafe and Skrill have different limits there.",
  "And we need a bug in Jira for the deposit flow, PayGate returns five hundreds on the callback.",
  "We also need a rollback plan in case production goes wrong, we roll back with helm rollback.",
  "Grafana shows p95 on /v2/deposit went up to two seconds after the Monday deploy.",
  "Fine, Pavel takes PAY-2743, Lena writes the rollback plan, and I file the Jira bug for the deposit flow.",
];

type Notes = Pick<SummaryFields, "overview" | "short_summary" | "keywords">;

const RU_NOTES: Notes = {
  overview: [
    "- **Acme Wallet API**: релиз в четверг, Wallet API уже на staging",
    "- **KYC / Sumsub**: интеграция не подключена, webhook приходит без applicantId (PAY-2743)",
    "- **PSP routing**: проверить через Rule Engine до пятницы, лимиты Paysafe и Skrill разные",
    "- **Deposit flow**: 500 от PayGate на callback, p95 на /v2/deposit вырос до 2 с в Grafana",
    "- **Rollback**: нужен rollback план через helm rollback",
  ].join("\n"),
  short_summary: "Обсудили релиз Acme Wallet API в четверг: KYC через Sumsub не готов, PSP routing проверят до пятницы, по deposit flow заведут баг в Jira.",
  keywords: ["Acme", "Wallet API", "KYC", "Sumsub", "PSP", "deposit flow"],
};

/** As jargon-heavy as Russian notes get: the overview is mostly Latin. */
const RU_NOTES_HEAVY: Notes = {
  overview: [
    "- **Acme Wallet API v2**: go-live в четверг, staging OK",
    "- **KYC (Sumsub)**: webhook без applicantId, fix в PAY-2743",
    "- **PSP routing / Rule Engine**: проверить Paysafe и Skrill limits до пятницы",
    "- **Deposit flow**: HTTP 500 от PayGate на callback, p95 /v2/deposit 2 s (Grafana)",
    "- **Rollback**: helm rollback plan",
  ].join("\n"),
  short_summary: "Релиз Wallet API в четверг; KYC и PSP routing не готовы, по deposit flow заводят баг.",
  keywords: ["Wallet API", "KYC", "PSP"],
};

const EN_NOTES: Notes = {
  overview: [
    "- **Acme Wallet API**: the release is on Thursday, the Wallet API is already on staging",
    "- **KYC / Sumsub**: the integration is not wired, the webhook arrives without applicantId (PAY-2743)",
    "- **PSP routing**: check through the Rule Engine before Friday, Paysafe and Skrill limits differ",
    "- **Deposit flow**: 500s from PayGate on the callback, p95 on /v2/deposit rose to 2 s in Grafana",
    "- **Rollback**: a rollback plan through helm rollback is needed",
  ].join("\n"),
  short_summary: "The team discussed the Acme Wallet API release on Thursday: KYC through Sumsub is not ready, PSP routing is checked before Friday, and a Jira bug is filed for the deposit flow.",
  keywords: ["Acme", "Wallet API", "KYC", "Sumsub", "PSP", "deposit flow"],
};

const CALLS = { ru: RU_CALL.join("\n"), translit: RU_CALL_TRANSLIT.join("\n"), en: EN_CALL.join("\n"), none: "" };

const RIGHT: [string, Notes, keyof typeof CALLS, "ru" | "en"][] = [
  ["Russian notes of a Russian call", RU_NOTES, "ru", "ru"],
  ["jargon-heavy Russian notes of a Russian call", RU_NOTES_HEAVY, "ru", "ru"],
  ["jargon-heavy Russian notes, jargon spelled in Cyrillic in the transcript", RU_NOTES_HEAVY, "translit", "ru"],
  ["jargon-heavy Russian notes without any source", RU_NOTES_HEAVY, "none", "ru"],
  ["Russian notes of an English call", RU_NOTES, "en", "ru"],
  ["jargon-heavy Russian notes of an English call", RU_NOTES_HEAVY, "en", "ru"],
  ["English notes of a Russian call", EN_NOTES, "ru", "en"],
  ["English notes of an English call", EN_NOTES, "en", "en"],
];

const WRONG: [string, Notes, keyof typeof CALLS, "ru" | "en"][] = [
  ["English notes of a Russian call, ru asked", EN_NOTES, "ru", "ru"],
  ["English notes of a transliterated Russian call, ru asked", EN_NOTES, "translit", "ru"],
  ["English notes of an English call, ru asked (the call's language won)", EN_NOTES, "en", "ru"],
  ["Russian notes of a Russian call, en asked (the call's language won)", RU_NOTES, "ru", "en"],
  ["jargon-heavy Russian notes of a Russian call, en asked", RU_NOTES_HEAVY, "ru", "en"],
  ["Russian notes of an English call, en asked", RU_NOTES, "en", "en"],
  ["jargon-heavy Russian notes of an English call, en asked", RU_NOTES_HEAVY, "en", "en"],
];

const opts = (call: keyof typeof CALLS, language: "ru" | "en") =>
  ({ outputLanguage: language, participants: PARTICIPANTS, meetingDate: null, source: { transcript: CALLS[call], title: TITLE } });

const full = (notes: Notes): SummaryFields => ({ ...notes, action_items: [], decisions: [], open_questions: [] });

test("the fixtures reproduce the old false alarm: by raw script share jargon-heavy Russian notes look foreign", () => {
  const raw = (notes: Notes) => scriptShare(`${notes.overview}\n${notes.short_summary}`, "ru")!;
  expect(raw(RU_NOTES)).toBeLessThan(0.6);       // the old threshold: a second model run for correct notes
  expect(raw(RU_NOTES_HEAVY)).toBeLessThan(0.3);
});

test("calibration: notes in the right language pass with a margin, notes in the wrong language fail with one", () => {
  for (const [label, notes, call, language] of RIGHT) {
    const share = languageShare(notes, opts(call, language))!;
    expect({ label, ok: validateSummary(full(notes), opts(call, language)).ok }).toEqual({ label, ok: true });
    expect({ label, above: share.short! >= SCRIPT_SHARE_MIN + 0.1 }).toEqual({ label, above: true });
  }
  for (const [label, notes, call, language] of WRONG) {
    const share = languageShare(notes, opts(call, language))!;
    expect({ label, result: validateSummary(full(notes), opts(call, language)) }).toMatchObject({ label, result: { ok: false, reason: "language" } });
    expect({ label, below: share.short! <= SCRIPT_SHARE_MIN - 0.1 }).toEqual({ label, below: true });
  }
});

test("the short summary decides; the whole text only when the short summary is empty", () => {
  // an English overview beside a Russian short summary is not caught: the short summary is the judge (a jargon-heavy
  // Russian overview measures lower than some foreign ones, so the overview cannot be)
  expect(validateSummary(full({ ...EN_NOTES, short_summary: RU_NOTES.short_summary }), opts("ru", "ru")).ok).toBe(true);
  expect(validateSummary(full({ ...RU_NOTES, short_summary: "" }), opts("ru", "ru")).ok).toBe(true);
  expect(validateSummary(full({ ...EN_NOTES, short_summary: "" }), opts("ru", "ru"))).toMatchObject({ ok: false, reason: "language" });
});

test("names of either script and codes that are not in the source still count: an English call does not excuse English notes", () => {
  // a Russian call's jargon is left out by any spelling; an English call's plain words never are
  const share = languageShare(EN_NOTES, opts("en", "ru"))!;
  expect(share.short).toBe(0);
  // a compound code written apart in the transcript is still a code from the source
  const coded: Notes = { overview: "- **Задача**: исправить PAY-2743 до релиза", short_summary: "Нужно закрыть PAY-2743 и проверить мерж в релизную ветку до четверга.", keywords: [] };
  expect(languageShare(coded, { outputLanguage: "ru", participants: [], source: { transcript: "тикет PAY 2743 ещё открыт", title: null } })!.short).toBe(1);
});

test("jargon-heavy Russian notes cost one model run; English notes for ru get the one retry", async () => {
  const db = openDb(":memory:");
  migrate(db);
  upsertTranscript(db, transcript({
    id: "R1", title: TITLE, meetingDate: "2026-09-25T09:00:00.000Z", duration: 20,
    speakers: [{ id: 1, name: "Павел Смирнов" }, { id: 2, name: "Елена Ким" }],
    turns: RU_CALL.map((text, i) => turn(i, text, { speakerName: PARTICIPANTS[i % 2]!, speakerId: (i % 2) + 1, startTime: i * 10, endTime: i * 10 + 9 })),
  }), "2026-09-25T10:00:00.000Z");
  const runs: SummaryRequest[] = [];
  let answer: Notes = RU_NOTES_HEAVY;
  const deps = {
    summarizer: { run: async (req: SummaryRequest) => { runs.push(req); return { ok: true as const, summary: full(answer), model: "m" }; } },
    now: () => new Date("2026-09-26T10:00:00.000Z"), loadPrompt: () => "TEMPLATE", outputLanguage: "ru", timeZone: "UTC",
  };
  expect(await summarize(db, {}, deps)).toMatchObject({ ok: 1, failed: 0 });
  expect(runs).toHaveLength(1);
  const usage = JSON.parse((db.query("SELECT summary_usage FROM calls WHERE id = 'R1'").get() as { summary_usage: string }).summary_usage);
  expect(usage.warning).toBeUndefined();

  answer = EN_NOTES;
  runs.length = 0;
  expect(await summarize(db, { callId: "R1", force: true }, deps)).toMatchObject({ ok: 1 });
  expect(runs).toHaveLength(2); // asked once more, in Russian
  const retried = JSON.parse((db.query("SELECT summary_usage FROM calls WHERE id = 'R1'").get() as { summary_usage: string }).summary_usage);
  expect(retried.warning).toBe("language");
});
