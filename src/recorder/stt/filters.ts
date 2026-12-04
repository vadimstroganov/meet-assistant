// repo-language: cyrillic-data (Whisper's Russian hallucination phrases and fillers).
// Text-quality layer: decides, per provider segment already mapped to call time, keep / trim / drop.
// Never throws; every drop carries a reason for the debug file (not the transcript).

import { gzipSync } from "node:zlib";

export interface Seg { channelId: string; start: number; end: number; text: string; avgLogprob?: number; noSpeechProb?: number }
export interface Support { activeMs: number; voicedMs: number }
export type Decision = { keep: true; text: string; flags: string[] } | { keep: false; reason: string };

export const norm = (s: string) =>
  s.toLowerCase().replace(/ё/g, "е").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();

// Whole-sentence matches (after norm). Never said in a work call; always Whisper's subtitle prior.
const HARD_EXACT = new Set([
  "продолжение следует", "продолжение в следующей серии", "смотрите продолжение в следующей серии",
  "спасибо за просмотр", "спасибо за просмотр видео", "до встречи в следующем видео", "увидимся в следующем видео",
  "подписывайтесь на канал", "подписывайтесь на наш канал", "ставьте лайки", "дякую за перегляд",
  "thanks for watching", "thank you for watching", "please subscribe",
]);
// Substring matches (after norm): subtitle credits and channel promos.
const HARD_SUB = [
  // Subtitle credits only; a real sentence that mentions subtitles must survive.
  /субтитры (сделал|делал|создавал|подогнал|подготовил|редактировал)/, /редактор субтитров/, /dimatorzok/, /amara org/, /^корректор [а-я] [а-я]+/, /^редактор [а-я] [а-я]+/,
  /legendas pela/, /подпис(ывайтесь|ывайся|ись|аться) на (наш |мой )?канал/, /ставьте лайк/, /thanks? (you )?for watching/,
];
const SOUND_TAGS = new Set(["музыка", "динамичная музыка", "спокойная музыка", "тревожная музыка", "веселая музыка",
  "грустная музыка", "напряженная музыка", "аплодисменты", "смех", "music", "applause", "laughter"]);
// Real in meetings, but also Whisper's favourite silence fillers: kept only with stronger acoustic evidence.
const SOFT = new Set(["спасибо", "спасибо большое", "большое спасибо", "всем спасибо", "спасибо за внимание",
  "пока", "пока пока", "всем пока", "до свидания", "дякую", "дякую вам", "tchau", "obrigado", "obrigada",
  "thank you", "thanks", "bye", "you"]);

// Short fillers Whisper writes into pauses of other people's speech ("Спасибо.", "Угу.", "До новых встреч!"): measured
// 2026-09-24, 47 of 49 such turns in a 50-minute call had nothing behind them in Meet's own captions.
const FILLERS = new Set([...SOFT, "угу", "ага", "до новых встреч", "до новых встреч до новых встреч", "хе хе"]);
export const isFiller = (text: string): boolean => FILLERS.has(norm(text));

const vowels = (s: string) => (s.match(/[аеёиоуыэюяaeiouy]/gi) ?? []).length;

function isSoundOnly(raw: string): boolean {
  if (/^[\s\p{P}\p{S}♪♫]*$/u.test(raw)) return true;               // notes / punctuation only
  if (/^\s*[\[(*][^\])*]{1,40}[\])*]\s*$/.test(raw)) return true;   // "[Музыка]", "(смеется)", "*звук*"
  return SOUND_TAGS.has(norm(raw));
}

/** Collapse Whisper loops: an n-gram (n>=2) repeated >=3x, or a single token >=5x, in a row -> one copy. */
export function collapseLoops(text: string): { text: string; collapsed: boolean } {
  const toks = text.split(/\s+/).filter(Boolean);
  const key = (t: string) => norm(t);
  let collapsed = false;
  for (let n = 1; n <= 6; n++) {
    const minRep = n === 1 ? 5 : 3;
    for (let i = 0; i + n * minRep <= toks.length; i++) {
      let reps = 1;
      while (i + (reps + 1) * n <= toks.length && toks.slice(i + reps * n, i + (reps + 1) * n).map(key).join(" ") === toks.slice(i, i + n).map(key).join(" ")) reps++;
      if (reps >= minRep) { toks.splice(i + n, (reps - 1) * n); collapsed = true; }
    }
  }
  return { text: toks.join(" "), collapsed };
}

const gzipRatio = (s: string) => { const b = Buffer.from(s, "utf8"); return b.length / gzipSync(b).length; };

export function decide(seg: Seg, sup: Support, providerConfidenceLive: boolean): Decision {
  const flags: string[] = [];
  // 1. sentence-level hard denylist (also removes a hallucinated tail after real speech)
  const sentences = seg.text.split(/(?<=[.!?…])\s+/).filter((s) => {
    const n = norm(s);
    return n !== "" && !HARD_EXACT.has(n) && !HARD_SUB.some((re) => re.test(n)) && !isSoundOnly(s);
  });
  if (sentences.length === 0) return { keep: false, reason: "hard_phrase_or_sound_tag" };
  let text = sentences.join(" ").trim();
  if (text !== seg.text.trim()) flags.push("trimmed");
  // 2. loops / compression
  const loop = collapseLoops(text);
  if (loop.collapsed) { text = loop.text; flags.push("loop_collapsed"); }
  if (text.length >= 60 && gzipRatio(text) > 2.4) return { keep: false, reason: "compression_ratio" };
  // 3. provider confidence, only where the provider actually fills it (DeepInfra returned no_speech_prob=0
  //    for real and false segments alike: specs/2026-09-01-word-timestamp-stt-correction-design.md:17)
  if (providerConfidenceLive && (seg.noSpeechProb ?? 0) > 0.6 && (seg.avgLogprob ?? 0) < -1) return { keep: false, reason: "no_speech_prob" };
  if ((seg.avgLogprob ?? 0) < -1 && sup.voicedMs < 300) return { keep: false, reason: "low_logprob_low_support" };
  // 4. acoustic support proportional to syllables (vowels); protects "Да" (1 vowel -> 80 ms) and kills
  //    "Продолжение следует" on noise (7 vowels -> 210 ms; the false segments had <=60 ms, spec :16)
  const soft = SOFT.has(norm(text));
  const need = soft ? Math.max(150, 50 * vowels(text)) : Math.max(80, 30 * vowels(text));
  if (sup.voicedMs < need) {
    if (!soft && sup.voicedMs >= 1000) flags.push("low_support"); // fail-open for substantial speech
    else return { keep: false, reason: soft ? "soft_phrase_unsupported" : "no_acoustic_support" };
  }
  return { keep: true, text, flags };
}

/** Post-pass per channel: >=3 consecutive identical short items (<=4 words, within 30 s) keep only well-supported ones. */
export function dropRepeatedShort<T extends { start: number; end: number; text: string; voicedMs: number; dropped?: string }>(items: T[]): void {
  let i = 0;
  while (i < items.length) {
    const k = norm(items[i].text);
    let j = i + 1;
    while (j < items.length && norm(items[j].text) === k && items[j].start - items[j - 1].end < 30) j++;
    if (j - i >= 3 && k.split(" ").length <= 4) for (let m = i; m < j; m++) if (items[m].voicedMs < 100) items[m].dropped = "repeated_short"; // a real "Да." has 100-250 ms voiced
    i = j;
  }
}
