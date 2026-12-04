// repo-language: cyrillic-data (Meet's Russian UI labels that must never become speaker names).
// labels.ts — what counts as a person's name. DOM-free: the tile reader (meet-dom.ts) and the service (device names,
// roster remotes) share this one filter, so a Meet UI label is rejected the same way on both sides.

export const normName = (s: string | null | undefined): string =>
  (s ?? "").normalize("NFC").replace(/\s+/gu, " ").trim();

/** Meet's mark on the user's own tile or row: "Vadim Test (Вы)", "Vadim Test (You)". */
export const SELF_MARK = /\s*\((?:you|вы)\)\s*$/iu;
/** A leaf that is only that mark, or a caption label for the user: "Вы", "(Вы)", "You", "(You)". */
export const SELF_WORD = /^\(?\s*(?:you|вы)\s*\)?$/iu;
/** The caption label Meet gives the local user. */
export const SELF_LABEL = /^(?:you|вы)$/iu;

// Suffixes after a name, in any order: the self mark, and a presentation tile's "(показ)" (measured 2026-09-24).
const SUFFIXES = /(?:\s*\((?:you|вы|показ|презентация|presentation)\))+\s*$/iu;
// Material Symbols ligatures (mic_off, more_vert), also glued to text: "devicesmore_vertДополнительные действия".
const LIGATURE = /[a-z0-9]{2,}_[a-z0-9]{2,}/u;
// Sentences Meet shows about the user ("Вы показываете экран всем"); the wording is assumed, not measured.
const UI_SENTENCE = /^(?:вы\s|you['’]re\s|you\s+are\s)/iu;
// A presentation tile's caption instead of its owner's name ("Презентация пользователя Ruslan Test"); wording assumed.
const PRESENTING = /^презентация\s+пользователя\s|\sis\s+presenting$/iu;
// A name may end in an initial or an abbreviation ("Alena T.", "Иванов И.И.", "King Jr."): a capital, at most one
// small letter, a period. Sentences end in a longer word, a lower-case one or two capitals ("…видны всем.", "Нажмите ОК.").
const INITIAL_END = /(?:^|[\s.])(?:\p{Lu}\p{Ll}?\.)+$/u;

const fold = (s: string): string => normName(s).toLowerCase().replace(/ё/gu, "е");

/** Meet UI labels that land where a name should be (people panel, badges, tile controls), compared case-folded. */
export const UI_LABELS: ReadonlySet<string> = new Set([
  "дополнительные действия", "more actions", "посетитель", "visitor",  // measured 2026-09-23/24
  "полноэкранный режим", "full screen", "fullscreen",                  // measured 2026-09-24: a tile control's tooltip
  "организатор", "organizer", "host", "разрешить", "admit",
  "показ", "presentation", "презентация",
  // Badges and tile controls with the wording assumed, not measured.
  "соорганизатор", "co-host", "организатор встречи", "organizer of the meeting", "meeting host", "гость", "guest",
  "закреплено", "pinned", "закрепить", "pin", "открепить", "unpin", "поднятая рука", "hand raised",
  "ваша презентация", "your presentation",
].map(fold));

/** True when the text carries the self mark among its suffixes: "Vadim Test (Вы)", "Vadim Test (Вы) (показ)". */
export function isSelfMarked(raw: unknown): boolean {
  const suffixes = typeof raw === "string" ? SUFFIXES.exec(normName(raw))?.[0] : undefined;
  return suffixes !== undefined && /\((?:you|вы)\)/iu.test(suffixes);
}

/**
 * The person's name in a tile, row or roster string, or null when the text is not a person: a UI label, a tooltip
 * sentence, an icon ligature, the bare "Вы". The self mark and a presentation suffix are removed.
 */
export function participantName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const n = normName(normName(raw).replace(SUFFIXES, ""));
  if (!n || n.length > 80 || LIGATURE.test(n) || SELF_WORD.test(n) || UI_LABELS.has(fold(n))) return null;
  if (UI_SENTENCE.test(n) || PRESENTING.test(n)) return null;
  // Tooltips are sentences: "Этот пользователь не вошел в аккаунт Google. …", "Открепить презентацию пользователя …".
  if (n.split(" ").length > 5 || /[!?…]$/u.test(n) || (n.endsWith(".") && !INITIAL_END.test(n))) return null;
  return n;
}
